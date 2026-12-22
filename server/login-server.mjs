// Local Telegram Web login helper for DSH Go.
// Serves a small localhost page; drives the official Telegram Web client in
// headless Chromium. No user api_id/api_hash is required.

import http from 'node:http'
import https from 'node:https'
import fs from 'node:fs'
import path from 'node:path'
import { createRequire } from 'node:module'

let chromium
try {
  ({ chromium } = createRequire('/root/.config/ksu-adb-control/tg-web-browser/package.json')('playwright'))
} catch {
  ({ chromium } = createRequire(import.meta.url)('playwright'))
}

const PORT = Number(process.env.TG_WEB_LOGIN_PORT || 3099)
const ACCOUNT = String(process.env.TG_WEB_ACCOUNT || 'main').trim() || 'main'
const IS_TEMP_ACCOUNT = ACCOUNT === 'login' || ACCOUNT.startsWith('login-')
const ACCOUNTS_DIR = '/root/.config/ksu-adb-control/tg-web-accounts'
const PROFILE_DIR = path.join(ACCOUNTS_DIR, ACCOUNT)
const LEGACY_PROFILE_DIR = '/root/.config/ksu-adb-control/tg-web-profile'
const PORT_MAP = '/root/.config/ksu-adb-control/tg-web-accounts.json'
const CERT_FILE = '/root/.config/ksu-adb-control/tg-web-cert.pem'
const KEY_FILE = '/root/.config/ksu-adb-control/tg-web-key.pem'
const HOME_URL = 'https://web.telegram.org/a/'
const USE_HTTPS = fs.existsSync(CERT_FILE) && fs.existsSync(KEY_FILE)
const SCHEME = USE_HTTPS ? 'https' : 'http'
const LOCAL_URL = `${SCHEME}://127.0.0.1:${PORT}`

function readAccountMap() {
  try {
    const parsed = JSON.parse(fs.readFileSync(PORT_MAP, 'utf8'))
    if (parsed && typeof parsed === 'object' && parsed.accounts) return parsed
  } catch {
    // missing or malformed map
  }
  return { accounts: {} }
}

function writeAccountMap(map) {
  const tmp = `${PORT_MAP}.${process.pid}.${Date.now()}.tmp`
  try {
    fs.writeFileSync(tmp, JSON.stringify(map, null, 2))
    fs.chmodSync(tmp, 0o600)
    fs.renameSync(tmp, PORT_MAP)
  } catch {
    try { fs.rmSync(tmp, { force: true }) } catch { /* ignore */ }
  }
}

function updateAccountMap(patch) {
  const map = readAccountMap()
  map.accounts[ACCOUNT] = { ...(map.accounts[ACCOUNT] || {}), ...patch }
  map.lastAccount = ACCOUNT
  writeAccountMap(map)
}

function safeAccountName(value) {
  return String(value || '').trim().replace(/\s+/g, '_').replace(/[^\p{L}\p{N}_-]/gu, '').slice(0, 40)
}

function finalizeTempAccount(profileName) {
  const map = readAccountMap()
  let finalName = IS_TEMP_ACCOUNT ? safeAccountName(profileName) : ACCOUNT
  if (!finalName) finalName = ACCOUNT
  if (finalName !== ACCOUNT) {
    let index = 2
    const base = finalName
    while (finalName !== ACCOUNT && (map.accounts[finalName] || fs.existsSync(path.join(ACCOUNTS_DIR, finalName)))) {
      finalName = `${base}-${index}`
      index += 1
    }
    const target = path.join(ACCOUNTS_DIR, finalName)
    try {
      if (!fs.existsSync(target)) fs.renameSync(PROFILE_DIR, target)
    } catch {
      finalName = ACCOUNT
    }
  }
  const old = map.accounts[ACCOUNT] || {}
  delete map.accounts[ACCOUNT]
  map.accounts[finalName] = {
    ...old,
    logged_in: true,
    port: PORT,
    url: LOCAL_URL,
    profile_name: profileName,
    checked_at: new Date().toISOString(),
  }
  map.lastAccount = finalName
  writeAccountMap(map)
  return finalName
}

fs.mkdirSync(ACCOUNTS_DIR, { recursive: true })
if (ACCOUNT === 'main' && !fs.existsSync(PROFILE_DIR) && fs.existsSync(LEGACY_PROFILE_DIR)) {
  fs.cpSync(LEGACY_PROFILE_DIR, PROFILE_DIR, { recursive: true })
}
fs.mkdirSync(PROFILE_DIR, { recursive: true })

let context = null
let page = null
let state = {
  status: 'starting',
  mode: 'loading',
  error: '',
  qr: null,
  hint: '',
  account: ACCOUNT,
  url: LOCAL_URL,
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

async function pageText(selector) {
  try {
    const loc = page.locator(selector).first()
    if ((await loc.count()) === 0) return ''
    return (await loc.innerText({ timeout: 1500 })).trim()
  } catch {
    return ''
  }
}

async function isLoggedIn() {
  if (!page || page.isClosed()) return state.status === 'logged_in'
  try {
    if ((await page.locator('#telegram-search-input').count()) > 0) return true
    const auth = await page.locator('#auth-phone-number-form, #auth-code-form, #auth-password-form, .auth-form.qr').count()
    if (auth === 0 && (await page.locator('#telegram-search-input').count()) > 0) return true
  } catch {
    return false
  }
  return false
}

async function closeBrowserAfterLogin() {
  try {
    if (context) await context.close()
  } catch {
    // ignore
  }
  context = null
  page = null
}

async function refresh() {
  if (state.status === 'logged_in') return state
  if (!page || page.isClosed()) {
    state.status = 'starting'
    state.mode = 'loading'
    return state
  }
  try {
    if (await isLoggedIn()) {
      state = { ...state, status: 'logged_in', mode: 'logged_in', error: '', qr: null }
      let profileName = ''
      try {
        const nameLoc = page.locator('.account-menu-item .fullName, .account-menu-item .title').first()
            await nameLoc.waitFor({ state: 'attached', timeout: 5000 }).catch(() => {})
            profileName = (await nameLoc.innerText({ timeout: 1500 })).trim()
      } catch {
        profileName = ''
      }
      await closeBrowserAfterLogin()
      let finalAccount = ACCOUNT
      if (IS_TEMP_ACCOUNT) {
        finalAccount = finalizeTempAccount(profileName)
      } else {
        updateAccountMap({
          logged_in: true,
          port: PORT,
          url: LOCAL_URL,
          profile_name: profileName,
          checked_at: new Date().toISOString(),
        })
      }
      state = { ...state, account: finalAccount }
      return state
    }

    if ((await page.locator('#auth-password-form').count()) > 0) {
      state.status = 'need_2fa'
      state.mode = '2fa'
      state.error = await pageText('#auth-password-form .error')
      state.hint = await pageText('#auth-password-form .note')
      state.qr = null
      return state
    }
    if ((await page.locator('#auth-code-form').count()) > 0) {
      state.status = 'need_code'
      state.mode = 'code'
      state.error = await pageText('#auth-code-form .error')
      state.qr = null
      return state
    }
    if ((await page.locator('#auth-phone-number-form').count()) > 0) {
      state.status = 'need_phone'
      state.mode = 'phone'
      state.error = await pageText('#auth-phone-number-form .error')
      state.qr = null
      return state
    }

    // QR login page
    const qr = page.locator('.qr-container').first()
    if ((await qr.count()) > 0) {
      try {
        const buf = await qr.screenshot({ type: 'png', timeout: 5000 })
        state.qr = `data:image/png;base64,${buf.toString('base64')}`
      } catch {
        state.qr = null
      }
      state.status = 'need_qr'
      state.mode = 'qr'
      state.error = ''
      state.hint = await pageText('body')
      return state
    }

    state.status = 'loading'
    state.mode = 'loading'
    state.error = ''
    state.qr = null
    state.hint = await pageText('body')
  } catch (error) {
    state.status = 'error'
    state.mode = 'error'
    state.error = String(error?.message || error)
  }
  return state
}

async function startBrowser() {
  if (context) return
  context = await chromium.launchPersistentContext(PROFILE_DIR, {
    headless: true,
    args: ['--no-sandbox', '--disable-dev-shm-usage'],
    viewport: { width: 1280, height: 900 },
    locale: 'en-US',
  })
  page = context.pages()[0] || await context.newPage()
  await page.goto(HOME_URL, { waitUntil: 'domcontentloaded', timeout: 60000 })
  await sleep(3500)
  await refresh()
}

async function ensureLoginPage() {
  if (!context) await startBrowser()
  if (!page || page.isClosed()) {
    page = context.pages()[0] || await context.newPage()
    await page.goto(HOME_URL, { waitUntil: 'domcontentloaded', timeout: 60000 })
    await sleep(2500)
  }
}

async function actionPhone(phone) {
  await ensureLoginPage()
  const phoneValue = String(phone || '').trim()
  if (!/^\+\d[\d\s-]{5,}$/.test(phoneValue)) {
    return { ...state, error: '手机号需要包含国家区号，例如 +8613800000000' }
  }
  if ((await page.locator('#sign-in-phone-number').count()) === 0) {
    const phoneLink = page.getByText(/LOG IN BY PHONE NUMBER/i).first()
    if ((await phoneLink.count()) > 0) {
      await phoneLink.click()
      await sleep(1500)
    }
  }
  const input = page.locator('#sign-in-phone-number')
  if ((await input.count()) === 0) {
    return { ...state, error: '没有找到手机号输入框' }
  }
  await input.fill(phoneValue)
  await sleep(300)
  const next = page.locator('#auth-phone-number-form button[type=submit]').first()
  if ((await next.count()) > 0) await next.click()
  else await input.press('Enter')
  await sleep(3500)
  return refresh()
}

async function actionCode(code) {
  await ensureLoginPage()
  const value = String(code || '').replace(/\D/g, '')
  const input = page.locator('#sign-in-code').first()
  if ((await input.count()) === 0) return { ...state, error: '当前不在验证码输入页面' }
  await input.fill(value)
  await sleep(3500)
  return refresh()
}

async function actionPassword(password) {
  await ensureLoginPage()
  const input = page.locator('#auth-password-form input[type=password]').first()
  if ((await input.count()) === 0) return { ...state, error: '当前不在两步验证密码页面' }
  await input.fill(String(password || ''))
  await sleep(300)
  await input.press('Enter')
  await sleep(3500)
  return refresh()
}

async function actionQrRefresh() {
  await ensureLoginPage()
  await page.reload({ waitUntil: 'domcontentloaded', timeout: 60000 })
  await sleep(3500)
  return refresh()
}

function htmlPage() {
  return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>Telegram Web 登录</title>
<style>
  body{font-family:system-ui,-apple-system,Segoe UI,Roboto,sans-serif;margin:0;padding:18px;background:#f5f7fb;color:#111}
  .card{max-width:460px;margin:0 auto;background:#fff;border-radius:16px;padding:20px;box-shadow:0 6px 28px #0001}
  h1{font-size:20px;margin:0 0 8px} p{line-height:1.55;color:#555;font-size:14px}
  label{display:block;margin:12px 0 6px;font-size:13px;color:#555}
  input{width:100%;box-sizing:border-box;padding:12px;border:1px solid #d7dce3;border-radius:10px;font-size:16px}
  button{width:100%;margin-top:12px;padding:12px;border:0;border-radius:10px;background:#3390ec;color:#fff;font-size:16px}
  button.secondary{background:#eef3fb;color:#1f5f9e}
  .qr{width:240px;height:240px;display:block;margin:12px auto;image-rendering:pixelated}
  .error{color:#c62828;background:#fff1f1;border-radius:8px;padding:10px;margin-top:10px;font-size:14px;white-space:pre-wrap}
  .ok{color:#1b7f3a;background:#effbf1;border-radius:8px;padding:12px;margin-top:10px}
  .muted{color:#777;font-size:13px;margin-top:12px}
</style>
</head>
<body>
<div class="card">
  <h1>Telegram Web 登录</h1>
  <p id="status">正在启动...</p>
  <div id="error" class="error" style="display:none"></div>
  <div id="qrWrap" style="display:none">
    <img id="qr" class="qr" alt="Telegram QR">
    <p>用手机 Telegram 扫上面的二维码。若当前就在手机上，请用另一台设备打开本页显示二维码；或使用手机号登录。</p>
    <button class="secondary" onclick="act('qr_refresh')">刷新二维码</button>
  </div>
  <div id="phoneWrap" style="display:none">
    <label>手机号（含国家区号）</label>
    <input id="phone" inputmode="tel" placeholder="+8613800000000" autocomplete="off">
    <button onclick="sendPhone()">发送验证码</button>
  </div>
  <div id="codeWrap" style="display:none">
    <label>Telegram 验证码</label>
    <input id="code" inputmode="numeric" placeholder="输入验证码" autocomplete="off">
    <button onclick="sendCode()">提交验证码</button>
  </div>
  <div id="twofaWrap" style="display:none">
    <label>两步验证密码</label>
    <input id="password" type="password" autocomplete="current-password">
    <p id="hint" class="muted"></p>
    <button onclick="sendPassword()">提交密码</button>
  </div>
  <div id="doneWrap" style="display:none" class="ok">已登录 Telegram，可以关闭此页面。</div>
  <p class="muted">本页面只监听本机 127.0.0.1，登录凭据保存在本机浏览器 profile，不会发送到聊天。</p>
</div>
<script>
let state = null;
function show(id, on){ document.getElementById(id).style.display = on ? 'block' : 'none'; }
function render(s){
  state = s;
  const err = document.getElementById('error');
  if (s.error) { err.style.display='block'; err.textContent=s.error; } else { err.style.display='none'; }
  const status = document.getElementById('status');
  const labels = {
    starting:'正在启动 Telegram Web...', loading:'正在加载...', need_qr:'请扫码登录', need_phone:'请输入手机号',
    need_code:'请输入验证码', need_2fa:'请输入两步验证密码', logged_in:'已登录', error:'登录服务出错'
  };
  status.textContent = labels[s.status] || s.status;
  show('qrWrap', s.mode === 'qr');
  show('phoneWrap', s.mode === 'phone');
  show('codeWrap', s.mode === 'code');
  show('twofaWrap', s.mode === '2fa');
  show('doneWrap', s.status === 'logged_in');
  if (s.qr) document.getElementById('qr').src = s.qr;
  if (s.hint) document.getElementById('hint').textContent = s.hint;
}
async function poll(){ try { const r = await fetch('/api/state'); render(await r.json()); } catch(e) {} }
async function act(action, data){
  const r = await fetch('/api/action', {method:'POST', headers:{'content-type':'application/json'}, body:JSON.stringify({action, ...data})});
  render(await r.json());
}
function sendPhone(){ act('phone', {phone: document.getElementById('phone').value}); }
function sendCode(){ act('code', {code: document.getElementById('code').value}); }
function sendPassword(){ act('2fa', {password: document.getElementById('password').value}); }
setInterval(poll, 2000); poll();
</script>
</body>
</html>`
}

const handler = async (req, res) => {
  try {
    if (req.method === 'POST' && req.url === '/api/shutdown') {
      res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' })
      res.end(JSON.stringify({ ok: true }))
      setTimeout(() => process.exit(0), 200)
      return
    }
    if (req.method === 'GET' && req.url === '/') {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' })
      res.end(htmlPage())
      return
    }
    if (req.method === 'GET' && req.url === '/api/state') {
      await refresh()
      res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
      res.end(JSON.stringify(state))
      return
    }
    if (req.method === 'POST' && req.url === '/api/action') {
      let body = ''
      for await (const chunk of req) body += chunk
      const data = JSON.parse(body || '{}')
      let next
      if (data.action === 'phone') next = await actionPhone(data.phone)
      else if (data.action === 'code') next = await actionCode(data.code)
      else if (data.action === '2fa') next = await actionPassword(data.password)
      else if (data.action === 'qr_refresh') next = await actionQrRefresh()
      else next = { ...state, error: `未知操作 ${data.action}` }
      res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
      res.end(JSON.stringify(next))
      return
    }
    res.writeHead(404)
    res.end('not found')
  } catch (error) {
    state = { ...state, status: 'error', mode: 'error', error: String(error?.message || error) }
    res.writeHead(500, { 'content-type': 'application/json; charset=utf-8' })
    res.end(JSON.stringify(state))
  }
}

const server = USE_HTTPS
  ? https.createServer({ key: fs.readFileSync(KEY_FILE), cert: fs.readFileSync(CERT_FILE) }, handler)
  : http.createServer(handler)

server.listen(PORT, '127.0.0.1', () => {
  console.log(`Telegram Web 登录页：${LOCAL_URL}`)
})

startBrowser().catch((error) => {
  state = { ...state, status: 'error', mode: 'error', error: String(error?.message || error) }
  console.error('start failed:', error)
})
