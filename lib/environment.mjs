import fs from 'node:fs'
import path from 'node:path'
import { spawn, execFile } from 'node:child_process'
import { EventEmitter } from 'node:events'
import { DEPS_DIR, probeRuntime, managedDir, owned } from '../server/runtime.mjs'
import { promisify } from 'node:util'

export const panelEvents = new EventEmitter()
export function notifyPanel() { queueMicrotask(() => panelEvents.emit('change')) }

const lock = path.join(DEPS_DIR,'install.lock')
const file = path.join(DEPS_DIR,'install-status.json')
let cached, checking, deadline = 0, installer, failure, lastKey
let storage, measuring, generation=0
export function measureStorage() {
  if(measuring || installer) return
  const revision=generation
  const size=async paths=>{
    const dirs=paths.filter(p=>{try{return fs.lstatSync(p).isDirectory()}catch{return false}})
    if(!dirs.length) return '0 MB'
    const {stdout}=await promisify(execFile)('du',['-sk','--',...dirs],{timeout:15000})
    const kb=stdout.trim().split('\n').reduce((sum,line)=>sum+parseInt(line,10),0)
    return `${(kb/1024).toFixed(1)} MB`
  }
  storage=undefined
  measuring=Promise.all([
    size([managedDir('web'),path.join(DEPS_DIR,'node_modules'),path.join(DEPS_DIR,'browsers'),path.join(DEPS_DIR,'libs')]),
    size([managedDir('api'),path.join(DEPS_DIR,'venv')])
  ]).then(([web,api])=>{if(revision===generation)storage={web,api}},()=>{storage={web:'不可用',api:'不可用'}})
    .finally(()=>{measuring=null;notifyPanel()})
}
export function controlInstall(action,job) {
  if(!installer?.connected || !job || job!==installer.pid || !['pause','resume','cancel'].includes(action)) throw Error('安装任务已变化，请重新检查')
  installer.send(action,err=>{if(err)notifyPanel()})
}
export function pidAlive(pid) {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false
  try { process.kill(pid,0); return true } catch { return false }
}
function status() {
  let item = {}
  try { item = JSON.parse(fs.readFileSync(file,'utf8')) || {} } catch {}
  if (failure) return {state:'error',error:failure}
  if (installer && item.pid !== installer.pid) return {state:'running',message:'正在准备操作',operation:installer.operation,target:installer.target}
  if (item.state === 'running' && !pidAlive(item.pid)) return {state:'error',error:'上次安装已中断'}
  return item
}
export function getDepsState({ passive = false } = {}) {
  const step = status()
  const key = [step.state,step.startedAt,step.finishedAt].join('|')
  if (!checking && step.state !== 'running' && (key !== lastKey || !cached || (!passive && Date.now() > deadline))) {
    lastKey = key
    checking = probeRuntime().then(result => { cached = result }, () => {
      cached = { warning:'检查失败，请重试' }
    }).finally(() => {
      deadline = Date.now() + 60000
      checking = null
      notifyPanel()
    })
  }
  return { ...cached, checking: !!checking, running:step.state === 'running', status:step,
    job:installer?.connected?installer.pid:null,storage,measuring:!!measuring,
    managed:step.state==='running'?{}:{web:owned('web'),api:owned('api')} }
}
export async function requireDeps(kind) {
  const deps=getDepsState()
  if(deps.running && (!deps.status.target || deps.status.target==='all' || deps.status.target===(kind==='web'?'web':'api'))) throw Error('运行环境正在更新，请稍后再试')
  await checking
  if (!cached?.[kind]) throw new Error('所需运行环境不可用，请打开 Telegram 多账号面板检查')
  return cached.executable
}
export function refreshDeps() { deadline=0; getDepsState(); notifyPanel() }
export function pythonExecutable() { return cached?.executable || 'python3' }
export function startInstallDeps(target,operation='install') {
  if(!['web','api'].includes(target) || !['install','repair','remove'].includes(operation)) throw Error('请选择依赖类型')
  const deps=getDepsState({passive:true})
  if (installer || deps.running || deps.checking) throw new Error('正在处理，请勿重复启动')
  if(operation==='remove' && !owned(target)) throw Error('不能移除已有或共享运行环境')
  if(operation==='install' && deps[target==='web'?'web':'python']) throw Error('依赖已就绪')
  if (fs.existsSync(lock)) {
    const pid = Number(fs.readFileSync(lock,'utf8'))
    if (!pid || pidAlive(pid)) throw new Error('安装目录忙，请稍后再试')
    fs.unlinkSync(lock)
  }
  const script = path.resolve(import.meta.dirname,'../server/install-deps.mjs')
  fs.accessSync(script,fs.constants.R_OK)
  failure = null
  generation++;storage=undefined
  installer = spawn(process.execPath,[script,target,operation],{detached:true,stdio:['ignore','ignore','ignore','ipc'],env:{...process.env,DSH_TG_DEPS:DEPS_DIR}})
  installer.operation=operation
  installer.target=target
  installer.once('error',() => { failure = '安装进程启动失败'; notifyPanel() })
  installer.once('close',code => {
    installer = null
    deadline = 0
    lastKey = undefined
    if (code !== 0 && code !== 2 && !['error','cancelled'].includes(status().state)) failure = '安装中断，请重试'
    notifyPanel()
  })
  installer.unref()
}
