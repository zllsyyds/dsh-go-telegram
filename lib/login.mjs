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

const cert = path.join(BASE,'tg-web-cert.pem')
const key = path.join(BASE,'tg-web-key.pem')
const url = port => `https://127.0.0.1:${port}`
const waiting = new Map()
let start, lastError = ''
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
async function request(info,stop=false) {
  if (!info?.instance || !Number.isInteger(info.port)) return null
  try {
    return await new Promise((resolve,reject) => {
      const req = https.request({host:'127.0.0.1',port:info.port,method:stop?'POST':'GET',
        path:stop?'/api/shutdown':'/api/state',ca:fs.readFileSync(cert),agent:false,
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
      req.setTimeout(1200,()=>req.destroy(Error()))
      req.end()
    })
  } catch {return null}
}
async function forget(n,instance) {
  await mutateMap(m=>{
    if (m.accounts[n]?.instance !== instance) return
    if (m.pendingLogin === n) m.pendingLogin = null
    if ((isTempAccount(n) || m.accounts[n].temp) && !m.accounts[n].logged_in) delete m.accounts[n]
    else for(const k of ['instance','port','pid','url','ready','temp']) delete m.accounts[n][k]
  })
}
export async function cancelLogin(expected) {
  const m=readPortMap(), n=m.pendingLogin, info=m.accounts[n]
  if (!info?.instance || expected && info.instance!==expected) return
  await forget(n,info.instance)
  await request(info,true)
}
export function loginUi(m) {
  const n=m.pendingLogin, info=m.accounts[n]
  if (info?.instance && (pidAlive(info.pid) || start)) return {active:true, ready:!!info.ready, account:n, instance:info.instance}
  return {active:!!start,error:lastError}
}
export async function loginStatus(account) {
  const map=readPortMap()
  const n=account || map.pendingLogin
  const info=map.accounts[n]
  if (info?.logged_in && !info.instance) return {account:n,status:'logged_in'}
  const state=await request(info)
  if (!state || state.account!==n) throw Error('登录页已关闭，请返回面板重新打开')
  return {account:n,status:state.status,mode:state.mode,url:url(info.port)}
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
    map.accounts[n]={...old,backend:kind,port,instance,ready:false,temp:!old}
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
    })
    const end=Date.now()+20000
    while(!ended && Date.now()<end && readSafe(n,instance)) {
      const state=await request({port,instance})
      if(state?.account===n) {
        await mutateMap(map=>{
          if(map.accounts[n]?.instance!==instance || map.enabled===false) throw Error('登录已取消')
          map.accounts[n].ready=true
        })
        const result={account:n,url:url(port),status:state.status,mode:state.mode}
        return {ok:true,...result,state:result}
      }
      await delay(250)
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
  const promise=launch(kind,account).catch(e=>{
    lastError=e.code?'登录服务不可用，请检查运行环境':e.message
    throw Error(lastError)
  }).finally(()=>{start=null; notifyPanel()})
  start={kind,account,promise}
  notifyPanel()
  return promise
}
