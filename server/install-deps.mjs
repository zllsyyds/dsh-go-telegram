// SPDX-FileCopyrightText: 2026 zllsyyds
// SPDX-License-Identifier: GPL-3.0-only
// Scoped, user-confirmed dependency jobs. Never modify legacy or shared runtimes.
import fs from 'node:fs'
import path from 'node:path'
import { spawn } from 'node:child_process'
import { DEPS_DIR, managedDir, owned, probeRuntime, checkWeb, checkPython, effectiveDepsMirrors } from './runtime.mjs'

process.umask(0o077)
const [target='all',operation='install']=process.argv.slice(2)
if (!['web','api','all'].includes(target) || !['install','repair','remove'].includes(operation) || (target==='all' && operation!=='install')) throw Error('无效的依赖操作')
const lock=path.join(DEPS_DIR,'install.lock')
const file=path.join(DEPS_DIR,'install-status.json')
function procStart(pid) {
  try {
    const stat=fs.readFileSync(`/proc/${pid}/stat`,'utf8')
    return stat.slice(stat.lastIndexOf(')')+2).split(' ')[19]||''
  } catch { return '' }
}
let status={state:'running',target,operation,pid:process.pid,pidStart:procStart(process.pid),startedAt:new Date().toISOString(),progress:0}
let child, cancelled=false, paused=false, timeout, killTimer
function report(change) {
  status={...status,...change,paused}
  const tmp=`${file}.${process.pid}.tmp`
  try {
    fs.writeFileSync(tmp,JSON.stringify(status),{mode:0o600})
    fs.renameSync(tmp,file)
  } catch { /* status must not strand a live child */ }
}
function signal(sig) {
  if (!child?.pid || child.exitCode!==null || child.signalCode!==null) return false
  try {process.kill(-child.pid,sig);return true} catch {return false}
}
function control(command) {
  if (command==='cancel' && operation!=='remove') {
    cancelled=true
    clearTimeout(timeout)
    if (paused) signal('SIGCONT')
    paused=false
    if (!killTimer && signal('SIGTERM')) killTimer=setTimeout(()=>signal('SIGKILL'),2500)
    report({message:'正在取消…'})
  } else if (!cancelled && status.step==='browser') {
    if (command==='pause' && !paused && signal('SIGSTOP')) {
      paused=true
      timeout=setTimeout(()=>control('cancel'),10*60_000)
      report({speed:0})
    } else if (command==='resume' && paused && signal('SIGCONT')) {
      paused=false
      clearTimeout(timeout)
      report({speed:0})
    }
  }
}
process.on('message',control)
const parentPid=process.ppid
const orphanTimer=setInterval(()=>{
  if(status.state==='running' && !cancelled && process.ppid!==parentPid) control('cancel')
},5000)
orphanTimer.unref?.()
process.on('disconnect',()=>{if(status.state==='running' && !cancelled) control('cancel')})
process.on('SIGTERM',()=>control('cancel'))
function check() {if(cancelled) throw Error('已取消')}
function run(cmd,args,cwd,env={},download=false) {
  check()
  return new Promise((resolve,reject)=>{
    const task=spawn(cmd,args,{cwd,detached:true,env:{...process.env,...env},stdio:download?['ignore','pipe','pipe']:'ignore'})
    child=task
    let sample, lastBytes=0, lastTime=Date.now(), buffer='', pct=0
    if(download) {
      const update=chunk=>{
        buffer=(buffer+chunk.toString()).slice(-4096)
        const matches=buffer.match(/\d+(?:\.\d+)?\s*%/g)
        if(matches){pct=Math.min(100,parseFloat(matches.at(-1)));buffer=buffer.slice(buffer.lastIndexOf('%')+1)}
      }
      task.stdout.on('data',update);task.stderr.on('data',update)
      sample=setInterval(()=>{
        if(paused || cancelled) {lastTime=Date.now();return}
        let bytes=0
        // Playwright writes its archive under the browsers directory, while some
        // versions/emulators use TMPDIR. Scan both.
        for(const root of [env.TMPDIR, env.PLAYWRIGHT_BROWSERS_PATH].filter(Boolean)) {
          try {
            for(const name of fs.readdirSync(root,{recursive:true})) {
              if(!name.endsWith('.zip')) continue
              const st=fs.lstatSync(path.join(root,name))
              if(st.isFile()) bytes+=st.size
            }
          } catch { /* the downloader can remove an archive between samples */ }
        }
        const now=Date.now()
        const speed=Math.max(0,bytes-lastBytes)*1000/Math.max(1,now-lastTime)
        lastTime=now;lastBytes=bytes
        report({message:`下载 Chromium · ${Math.round(pct)}%`,progress:25+Math.round(.65*pct),bytes,speed})
      },1000)
    }
    task.once('error',reject)
    task.once('close',code=>{
      clearInterval(sample);clearTimeout(timeout);clearTimeout(killTimer)
      child=null;paused=false
      if(code===0 && !cancelled) resolve()
      else reject(Error('安装步骤未完成'))
    })
  })
}
async function build(kind,dir) {
  const mirrors=effectiveDepsMirrors()
  if(kind==='web') {
    report({step:'npm',message:'安装 Playwright',progress:8})
    fs.writeFileSync(path.join(dir,'package.json'),JSON.stringify({private:true,dependencies:{playwright:'1.66.1'}}))
    const npmArgs=['install','--no-audit','--no-fund','--ignore-scripts']
    if(mirrors.npmRegistry) npmArgs.push('--registry='+mirrors.npmRegistry)
    await run('npm',npmArgs,dir)
    report({step:'browser',message:'准备下载 Chromium',progress:25})
    const temp=path.join(dir,'tmp')
    fs.mkdirSync(temp)
    const pwEnv={PLAYWRIGHT_BROWSERS_PATH:path.join(dir,'browsers'),TMPDIR:temp}
    if(mirrors.playwrightHost) pwEnv.PLAYWRIGHT_DOWNLOAD_HOST=mirrors.playwrightHost
    await run(process.execPath,[path.join(dir,'node_modules/playwright/cli.js'),'install','chromium','--only-shell'],dir,
      pwEnv,true)
    fs.rmSync(temp,{recursive:true,force:true})
    report({step:'verify',message:'验证浏览器',progress:94,bytes:0,speed:0})
    if(!(await checkWeb(dir)).web) throw Error('浏览器不可用')
  } else {
    // Only new installations and repairs need the Python version required by qrcode 8.3.1.
    report({step:'python-version',message:'检查 Python 版本',progress:8})
    await run('python3',['-B','-c','import sys; sys.exit(0 if sys.version_info >= (3, 10) else 1)'],dir)
    check()
    report({step:'python',message:'创建 Python 独立环境',progress:12})
    const venv=path.join(dir,'venv'), python=path.join(venv,'bin/python')
    await run('python3',['-m','venv',venv],dir)
    report({message:'安装 Telethon 和 qrcode',progress:38})
    const pipArgs=['-m','pip','install','--disable-pip-version-check']
    if(mirrors.pipIndexUrl) pipArgs.push('-i',mirrors.pipIndexUrl)
    pipArgs.push('-r',path.join(import.meta.dirname,'requirements.txt'))
    await run(python,pipArgs,dir)
    report({step:'verify',message:'验证 API 环境',progress:94})
    if(!(await checkPython(python)).python) throw Error('API 环境不可用')
  }
}
async function manage(kind) {
  check()
  const dest=managedDir(kind)
  const prior=owned(kind)
  if(!prior && fs.existsSync(dest)) throw Error('已有非托管目录')
  if(operation==='remove') {
    if (!prior) throw Error('非托管环境')
    report({step:'remove',message:'移除插件专用依赖',progress:30})
    await fs.promises.rm(dest,{recursive:true})
    return
  }
  const stage=fs.mkdtempSync(`${dest}.stage-`)
  const old=`${stage}.old`
  try {
    await build(kind,stage)
    check()
    fs.writeFileSync(path.join(stage,'.telegram-runtime'),`dsh-go-telegram/${kind}/1`)
    if(prior){
      if(!owned(kind)) throw Error('目录变化')
      fs.renameSync(dest,old)
    }
    try {fs.renameSync(stage,dest)} catch(e){if(prior) fs.renameSync(old,dest);throw e}
    if(prior) await fs.promises.rm(old,{recursive:true})
  } finally {await fs.promises.rm(stage,{recursive:true,force:true})}
}
async function main() {
  report({step:'prepare',message:'检查运行环境',progress:3})
  const before=await probeRuntime()
  const kinds=target==='all'?['web','api']:[target]
  for(const kind of kinds) {
    check()
    if(operation!=='install' || !before[kind==='web'?'web':'python']) await manage(kind)
  }
  report({state:'done',step:'done',message:operation==='remove'?'已移除专用依赖':'安装完成',progress:100,finishedAt:new Date().toISOString()})
}
fs.mkdirSync(DEPS_DIR,{recursive:true,mode:0o700})
try {fs.writeFileSync(lock,String(process.pid),{flag:'wx',mode:0o600})}
catch(e) {if(e.code==='EEXIST')process.exit(2);throw e}
try {await main()}
catch {
  const error=cancelled?'已取消下载':status.step==='python-version'?'无法使用 Python 3.10 或更高版本，请检查 python3 后重试':
    operation==='remove'?'移除未完成，请重新检查':`${status.message}失败，请检查网络、空间或运行环境`
  report({state:cancelled?'cancelled':'error',step:'end',message:error,error,finishedAt:new Date().toISOString()})
  process.exitCode=1
} finally {
  clearInterval(orphanTimer)
  try { fs.unlinkSync(lock) } catch {}
  process.off('message',control)
  if(process.connected)process.disconnect()
}
