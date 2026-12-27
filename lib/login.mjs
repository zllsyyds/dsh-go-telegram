// SPDX-FileCopyrightText: 2026 zllsyyds
// SPDX-License-Identifier: GPL-3.0-only
import { spawn, execFile } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import https from 'node:https'
import net from 'node:net'
import { promisify } from 'node:util'
import { setTimeout as delay } from 'node:timers/promises'
import { BASE } from '../server/runtime.mjs'
import { readPortMap, mutateMap, normalizeAccount, isTempAccount, accountBackend } from './accounts.mjs'
import { requireDeps, pidAlive, notifyPanel } from './environment.mjs'
import { appendDetailedLog } from './safety.mjs'

const cert = path.join(BASE,'tg-web-cert.pem')
const key = path.join(BASE,'tg-web-key.pem')
const url = port => `https://127.0.0.1:${port}`
// Address a browser opens. Both login helpers serve their page only with the instance token.
const pageUrl = (kind,port,instance) => `${url(port)}/?token=${encodeURIComponent(instance)}`
const waiting = new Map()
let start, lastError = ''
function procStart(pid) {
  try {
    const stat=fs.readFileSync(`/proc/${pid}/stat`,'utf8')
    return stat.slice(stat.lastIndexOf(')')+2).split(' ')[19]||''
  } catch { return '' }
}
function isLoginProcess(info) {
  try {
    if (info.pidStart) return procStart(info.pid)===info.pidStart
    const cmd=fs.readFileSync(`/proc/${info.pid}/cmdline`,'utf8')
    return cmd.includes(accountBackend(info)==='api'?'telegram_api_login.py':'login-server.mjs')
  } catch { return false }
}
async function certificate() {
  if (fs.existsSync(cert) && fs.existsSync(key)) return
  if (fs.existsSync(cert) || fs.existsSync(key)) throw Error('本机登录证书不完整，未覆盖已有文件')
  fs.mkdirSync(BASE,{recursive:true,mode:0o700})
  const tmp = fs.mkdtempSync(path.join(BASE,'.tls-'))
  try {
    await promisify(execFile)('openssl',['req','-x509','-newkey','rsa:2048','-nodes','-keyout',tmp+'/key','-out',tmp+'/cert','-days','3650','-subj','/CN=localhost','-addext','subjectAltName=DNS:localhost,IP:127.0.0.1'],{timeout:15000})
    fs.chmodSync(tmp+'/key',0o600)
    fs.copyFileSync(tmp+'/key',key,fs.constants.COPYFILE_EXCL)
    try { fs.copyFileSync(tmp+'/cert',cert,fs.constants.COPYFILE_EXCL) }
    catch (e) { fs.unlinkSync(key); throw e }
  } catch { throw Error('无法生成本机 HTTPS 证书，请检查 OpenSSL') }
  finally { fs.rmSync(tmp,{recursive:true,force:true}) }
}
function pickPort() {
  return new Promise((resolve,reject) => {
    const s = net.createServer()
    s.on('error',reject)
    s.listen(0,'127.0.0.1',()=>{const {port}=s.address();s.close(()=>resolve(port))})
  })
}
async function request(info,stop=false,refresh=false,timeout=1200) {
  if (!info?.instance || !Number.isInteger(info.port)) return null
  try {
    return await new Promise((resolve,reject) => {
      const req = https.request({host:'127.0.0.1',port:info.port,method:stop?'POST':'GET',
        path:stop?'/api/shutdown':refresh?'/api/state?refresh=1':'/api/state',ca:fs.readFileSync(cert),agent:false,
        headers:{'x-tg-instance':info.instance}},res=>{
        let body=''
        res.on('data',chunk=>{body+=chunk;if(body.length>512000) req.destroy(Error())})
        res.on('error',reject)
        res.on('end',()=>{
          try {
            const v=JSON.parse(body)
            resolve(res.statusCode===200 && (stop || v.instance===info.instance && v.url===url(info.port)) ? v : null)
          } catch {resolve(null)}
        })
      })
      req.on('error',reject)
      req.setTimeout(timeout,()=>req.destroy(Error()))
      req.end()
    })
  } catch {return null}
}
async function forget(n,instance) {
  await mutateMap(m=>{
    if (m.accounts[n]?.instance !== instance) return
    if (m.pendingLogin === n) m.pendingLogin = null
    if ((isTempAccount(n) || m.accounts[n].temp) && !m.accounts[n].logged_in) delete m.accounts[n]
    else for(const k of ['instance','port','pid','pidStart','url','ready','temp','logging_in']) delete m.accounts[n][k]
  })
}
export async function cancelLogin(expected) {
  const m=readPortMap(), n=m.pendingLogin, info=m.accounts[n]
  if (!info?.instance || expected && info.instance!==expected) return
  const cleanupProfile = accountBackend(info)==='web' && info.temp===true && !info.logged_in
  // Stop the service first so it cannot finish the login after the entry is cleared.
  if (!await request(info,true) && pidAlive(info.pid) && info.pid!==process.pid && readSafe(n,info.instance) && isLoginProcess(info)) {
    try { process.kill(info.pid,'SIGTERM') } catch {}
  }
  await forget(n,info.instance)
  appendDetailedLog({type:'login',event:'cancelled',backend:accountBackend(info),account:n,ok:true})
  if (cleanupProfile) {
    // Wait for the login helper to exit before removing the profile it created.
    const end=Date.now()+4000
    while (info.pid && pidAlive(info.pid) && Date.now()<end) await delay(100)
    if (!info.pid || !pidAlive(info.pid)) {
      try {
        const rest=readPortMap().accounts?.[n]
        // A completed login or a newer login for the same name must keep the profile.
        if ((!rest || (!rest.logged_in && !rest.instance)) && normalizeAccount(n)===n) {
          fs.rmSync(path.join(BASE,'tg-web-accounts',n),{recursive:true,force:true})
        }
      } catch {}
    }
  }
}
export function loginUi(m) {
  const n=m.pendingLogin, info=m.accounts[n]
  if (info?.instance && (pidAlive(info.pid) || start)) return {active:true, ready:!!info.ready, account:n, instance:info.instance}
  if (info?.instance) return {active:false, stale:true, account:n, instance:info.instance, error:lastError}
  return {active:!!start,error:lastError}
}
export async function loginStatus(account) {
  const map=readPortMap()
  const n=account || map.pendingLogin
  const info=map.accounts[n]
  if (info?.logged_in && !info.instance) return {account:n,status:'logged_in'}
  const state=await request(info)
  if (!state || state.account!==n) throw Error('登录页已关闭，请返回面板重新打开')
  return {account:n,status:state.status,mode:state.mode,url:pageUrl(accountBackend(info),info.port,info.instance)}
}
export async function loginQr(instance) {
  const map=readPortMap(), n=map.pendingLogin, info=map.accounts[n]
  if (!info?.instance || instance && info.instance!==instance) throw Error('登录任务已变化')
  // Re-read the page so the QR reflects Telegram's latest token.
  const state=await request(info,false,true,12000)
  if (!state || state.account!==n) throw Error('登录页已关闭，请返回面板重新打开')
  if (state.mode!=='qr') throw Error(state.mode==='phone'||state.mode==='code'||state.mode==='2fa'?'当前不是扫码登录，请打开登录页切换登录方式':'二维码暂未生成，请稍后再试')
  if (!state.qr || typeof state.qr!=='string' || !state.qr.startsWith('data:image/')) throw Error('二维码暂未生成，请稍后再试')
  return {qr:state.qr,status:state.status,mode:state.mode}
}
async function launch(kind,explicit) {
  const web=kind==='web'
  const executable=await requireDeps(web?'web':'bot')
  const m=readPortMap(), previous=m.accounts[m.pendingLogin]
  if(m.enabled===false) throw Error('插件已停用')
  if(previous?.instance && pidAlive(previous.pid)) {
    if(accountBackend(previous)!==kind || explicit && explicit!==m.pendingLogin) throw Error('请先完成或取消正在进行的登录')
    const state=await loginStatus(m.pendingLogin)
    return {ok:true,...state,state}
  }
  if(previous?.instance) await forget(m.pendingLogin,previous.instance)
  await certificate()
  const instance=randomBytes(16).toString('hex')
  const n=explicit && !isTempAccount(explicit) ? normalizeAccount(explicit) : `login-${kind}-${instance.slice(0,12)}`
  const port=await pickPort()
  await mutateMap(map=>{
    if (map.enabled===false || map.accounts[map.pendingLogin]?.instance) throw Error('登录状态已变化，请刷新')
    const old=map.accounts[n]
    if(old && (accountBackend(old)!==kind || isTempAccount(n))) throw Error('账号标识已被占用')
    if(!old && explicit && !isTempAccount(n) && fs.existsSync(path.join(BASE,'tg-web-accounts',n))) throw Error('此标识已有本机资料，请换一个账号名')
    // logging_in marks an account whose login is in progress; logged_in is kept so a failed re-login restores the old state.
    map.accounts[n]={...old,backend:kind,port,instance,ready:false,temp:!old,logging_in:true}
    map.pendingLogin=n
  })
  const script=path.resolve(import.meta.dirname,'../server',web?'login-server.mjs':'telegram_api_login.py')
  const prefix=web?'TG_WEB':'TG_API'
  let child
  try {
    child=spawn(web?process.execPath:executable,[script],{detached:true,stdio:'ignore',env:{...process.env,
      PYTHONDONTWRITEBYTECODE:'1',TG_LOGIN_INSTANCE:instance,[prefix+'_ACCOUNT']:n,[prefix+'_LOGIN_PORT']:String(port)}})
    let ended=false
    child.once('error',()=>{ended=true})
    child.once('close',()=>{
      ended=true
      waiting.delete(instance)
      if(readSafe(n,instance)) forget(n,instance).catch(()=>{lastError='登录状态清理失败，请检查账号列表'})
    })
    waiting.set(instance,child)
    child.unref()
    await mutateMap(map=>{
      if(map.accounts[n]?.instance!==instance || map.enabled===false) throw Error('登录已取消')
      map.accounts[n].pid=child.pid
      map.accounts[n].pidStart=procStart(child.pid)
    })
    // Wait until the login page has actually loaded (status is no longer
    // starting/loading) before handing the link to the panel. The web helper
    // is asked to refresh on each poll, so this cannot hang forever.
    const end=Date.now()+25000
    let accepted=null
    while(!ended && Date.now()<end && readSafe(n,instance)) {
      const state=await request({port,instance},false,web,5000)
      if(state?.account===n) {
        accepted=state
        // Only return once the page is loaded; an unloaded page would otherwise
        // show a link that still appears "正在启动" in the panel.
        if(!['starting','loading'].includes(state.status)) break
      }
      await delay(250)
    }
    if(accepted) {
      await mutateMap(map=>{
        if(map.accounts[n]?.instance!==instance || map.enabled===false) throw Error('登录已取消')
        map.accounts[n].ready=true
      })
      const result={account:n,url:pageUrl(kind,port,instance),status:accepted.status,mode:accepted.mode}
      return {ok:true,...result,state:result}
    }
    throw Error('登录页启动失败，请检查本机证书和运行环境')
  } catch(e) {
    if(child?.pid && waiting.has(instance)) child.kill('SIGTERM')
    await forget(n,instance)
    throw e
  }
}
function readSafe(n,id) {
  try { return readPortMap().accounts[n]?.instance===id } catch { return false }
}
export function beginLogin(kind,account) {
  if(start) {
    if(start.kind===kind && start.account===account) return start.promise
    return Promise.reject(Error('请先完成当前登录'))
  }
  lastError=''
  const started=Date.now()
  const logAccount=account||'new'
  appendDetailedLog({type:'login',event:'start',backend:kind,account:logAccount})
  const promise=launch(kind,account).then(result=>{
    appendDetailedLog({type:'login',event:'end',backend:kind,account:result?.account||logAccount,ok:true,durationMs:Date.now()-started})
    return result
  }).catch(e=>{
    lastError=e.code?'登录服务不可用，请检查运行环境':e.message
    appendDetailedLog({type:'login',event:'error',backend:kind,account:logAccount,ok:false,error:lastError,durationMs:Date.now()-started})
    throw Error(lastError)
  }).finally(()=>{start=null; notifyPanel()})
  start={kind,account,promise}
  notifyPanel()
  return promise
}
