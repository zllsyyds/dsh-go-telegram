// SPDX-FileCopyrightText: 2026 zllsyyds
// SPDX-License-Identifier: GPL-3.0-only
import fs from 'node:fs'
const css = fs.readFileSync(new URL('login.css',import.meta.url),'utf8')
// The page is only served when the request carries the instance token, and the
// same token is embedded here so every API call from the page proves it.
export function loginPage(instance) {
  const token = JSON.stringify(String(instance ?? '')).replace(/</g,'\\u003c')
  return `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>Telegram 网页登录</title><style>${css}</style></head><body><main class="box">
<h1>Telegram 网页登录</h1>
<p id="status" role="status">正在打开登录页…</p>
<nav class="tabs" hidden id="tabs" aria-label="登录方式"><button id="scan">扫码登录</button><button id="number">手机号登录</button></nav>
<section id="qr" hidden><img id="image" class="qr" alt="登录二维码">
<p class="muted">用另一台已登录 Telegram 的设备扫码。只有这台手机？请用手机号登录。</p>
<button class="secondary" id="update">刷新二维码</button></section>
<form hidden id="phone"><label for="tel">手机号（含国家区号）</label><input id="tel" type="tel" autocomplete="tel" placeholder="+ 国家区号和手机号" required><button>发送验证码</button></form>
<form hidden id="code"><label for="otp">Telegram 验证码</label><input id="otp" inputmode="numeric" autocomplete="one-time-code" required><button>提交验证码</button></form>
<form hidden id="twofa"><label for="password">两步验证密码</label><input id="password" type="password" autocomplete="current-password" required><button>验证并登录</button></form>
<p hidden id="error" role="alert" class="error"></p>
<p class="muted">这是本机登录页。不要把验证码、密码或二维码发到聊天里。</p></main>
<script>
const el = id => document.getElementById(id)
const TOKEN = ${token}
const expired = Error('登录页已失效，请返回面板重新打开。')
let busy = false, timer, step = '', byPhone = false, serial = 0, state, done = false
function error(text) { el('error').textContent=text||''; el('error').hidden=!text }
function render(s,submitted=false) {
  if(done) return
  state=s
  done = s.status==='logged_in'
  const mode = s.mode === 'qr' && byPhone ? 'phone' : s.mode
  el('tabs').hidden = s.mode !== 'qr'
  el('number').setAttribute('aria-selected',String(byPhone)); el('scan').setAttribute('aria-selected',String(!byPhone))
  for(const id of ['qr','phone','code','twofa']) el(id).hidden = (id==='twofa'?'2fa':id)!==mode
  if(mode==='qr' && s.qr) el('image').src=s.qr
  else el('image').removeAttribute('src')
  el('image').hidden=!s.qr
  el('status').textContent=({qr:'用 Telegram 扫码',phone:'用手机接收登录验证码',code:'查看 Telegram 发来的验证码', '2fa':'此账号已开启两步验证',logged_in:'已登录，可以返回账号面板。',error:'请返回面板重新打开登录页'})[mode]||'正在打开登录页…'
  if(done){el('status').className='ok';clearTimeout(timer)}
  if(mode!==step || submitted || s.error) error(s.error)
  if(mode!==step) {el('password').value='';el('otp').value=''}
  step=mode
}
async function request(action,data={}) {
  if(busy || done) return
  clearTimeout(timer)
  const n=++serial
  if(action){busy=true;error('');document.querySelectorAll('button').forEach(b=>b.disabled=true)}
  try {
    // Every call carries the instance token; polling asks the server to re-read the page.
    const response=await fetch(action?'/api/action':'/api/state?refresh=1',action
      ?{method:'POST',headers:{'Content-Type':'application/json','x-tg-instance':TOKEN},body:JSON.stringify({action,...data})}
      :{cache:'no-store',headers:{'x-tg-instance':TOKEN}})
    if(response.status===403) throw expired
    const reply=await response.json().catch(()=>null)
    if(n!==serial) return
    if(!response.ok || !reply?.status) throw Error()
    render(reply,!!action)
  } catch(e) {if(n===serial) error(e===expired?expired.message:'登录页连接中断，请返回面板检查状态。')}
  finally {
    if(n===serial){
      busy=false;document.querySelectorAll('button').forEach(b=>b.disabled=false)
      if(!done) timer=setTimeout(()=>request(),1000)
    }
  }
}
el('scan').onclick=()=>{byPhone=false;render(state)}
el('number').onclick=()=>{byPhone=true;render(state)}
el('update').onclick=()=>request('qr_refresh')
for(const [id,field,key,action] of [['phone','tel','phone','phone'],['code','otp','code','code'],['twofa','password','password','2fa']]) {
  el(id).onsubmit=e=>{e.preventDefault();request(action,{[key]:el(field).value})}
  el(field).oninput=()=>error('')
}
request()
</script></body></html>`
}
