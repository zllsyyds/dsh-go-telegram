// SPDX-FileCopyrightText: 2026 zllsyyds
// SPDX-License-Identifier: GPL-3.0-only
// Local Telegram Web login helper for DSH Go.
// Serves a small localhost page; drives the official Telegram Web client in
// headless Chromium. No user api_id/api_hash is required.

import https from 'node:https'
import fs from 'node:fs'
import path from 'node:path'
import { timingSafeEqual } from 'node:crypto'
import { BASE, loadChromium } from './runtime.mjs'
import { mutateMap, activeAccountOf, isTempAccount, normalizeAccount, uniqueName } from '../lib/accounts.mjs'
import { loginPage } from './web-page.mjs'

const chromium = loadChromium()
const PORT = Number(process.env.TG_WEB_LOGIN_PORT)
const ACCOUNT = normalizeAccount(process.env.TG_WEB_ACCOUNT)
const INSTANCE = process.env.TG_LOGIN_INSTANCE
if (!INSTANCE) throw new Error('登录实例未初始化')
const ACCOUNTS_DIR = path.join(BASE,'tg-web-accounts')
const PROFILE_DIR = path.join(ACCOUNTS_DIR, ACCOUNT)
const CERT_FILE = path.join(BASE,'tg-web-cert.pem')
const KEY_FILE = path.join(BASE,'tg-web-key.pem')
const HOME_URL = 'https://web.telegram.org/a/'
const LOCAL_URL = `https://127.0.0.1:${PORT}`
let stopped = false
let safeToDiscard = false
let verified = false
let lastActivity = Date.now()
let completed = 0
async function stop() {
  if (stopped) return
  stopped = true
  server.close()
  setTimeout(() => process.exit(0), 3000).unref()
  const tempProfile = ACCOUNT===`login-web-${INSTANCE.slice(0,12)}`
  if (!verified && tempProfile) {
    // A temporary profile that never reached a login form (or never opened a
    // page) holds nothing worth keeping; a finished login has already moved it.
    try {
      safeToDiscard = !page || page.isClosed() || await page.locator('#auth-phone-number-form:visible, #auth-code-form:visible, #auth-password-form:visible, .qr-container:visible').count() > 0 && !(await isLoggedIn())
    } catch { safeToDiscard = false }
  }
  await closeBrowserAfterLogin()
  if (safeToDiscard && !verified) {
    try { fs.rmSync(PROFILE_DIR,{recursive:true,force:true}) } catch {}
  }
  process.exit(0)
}
async function finishLogin(profileName) {
  return mutateMap((map, rollback) => {
    const old = map.accounts[ACCOUNT]
    if (stopped || map.enabled === false || map.pendingLogin !== ACCOUNT || old?.instance !== INSTANCE) throw Error('登录已取消')
    const current = activeAccountOf(map)
    let name = ACCOUNT
    const checkedAt = new Date().toISOString()
    if (isTempAccount(ACCOUNT)) {
      name = uniqueName(map, profileName, n => fs.existsSync(path.join(ACCOUNTS_DIR,n)))
      const dest = path.join(ACCOUNTS_DIR,name)
      fs.renameSync(PROFILE_DIR,dest)
      rollback(() => fs.renameSync(dest,PROFILE_DIR))
      delete map.accounts[ACCOUNT]
      map.accounts[name] = {backend:'web', logged_in:true, profile_name:profileName || name, checked_at:checkedAt}
    } else {
      // Explicit re-login keeps the account's policy, guard, default chat, note and user_id.
      const info = {...old, backend:'web', logged_in:true, profile_name:profileName || old.profile_name || name, checked_at:checkedAt}
      for (const k of ['instance','port','pid','pidStart','url','ready','temp','logging_in']) delete info[k]
      map.accounts[name] = info
    }
    map.pendingLogin = null
    map.activeAccount = current || name
    map.lastAccount = name
    return name
  })
}
fs.mkdirSync(PROFILE_DIR,{recursive:true,mode:0o700})

let context = null
let page = null
let pageReady = false
let qrCache = null
let state = {
  instance: INSTANCE,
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
    if (await page.locator('#telegram-search-input').first().isVisible()) return true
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
  if (state.status === 'error' && !page) return state
  if (!page || page.isClosed()) {
    state.status = 'starting'
    state.mode = 'loading'
    return state
  }
  // While Telegram Web is still navigating, reading the login UI would race
  // with the page load. Wait for the navigation to finish first.
  if (!pageReady) {
    state.status = 'starting'
    state.mode = 'loading'
    return state
  }
  try {
    if (await isLoggedIn()) {
      verified = true
      let profileName = ''
      try {
        const nameLoc = page.locator('.account-menu-item').first()
        await nameLoc.waitFor({ state: 'attached', timeout: 10000 }).catch(() => {})
        if (await nameLoc.count()) profileName = (await nameLoc.innerText({ timeout: 1500 })).trim()
      } catch {
        profileName = ''
      }
      await closeBrowserAfterLogin()
      const finalAccount = await finishLogin(profileName)
      completed = Date.now()
      state = { ...state, status: 'logged_in', mode: 'logged_in', error: '', qr: null, account: finalAccount }
      return state
    }

    if (await page.locator('#auth-password-form').first().isVisible()) {
      state.status = 'need_2fa'
      state.mode = '2fa'
      state.error = await pageText('#auth-password-form .error')
      state.hint = await pageText('#auth-password-form .note')
      state.qr = null
      return state
    }
    if (await page.locator('#auth-code-form').first().isVisible()) {
      state.status = 'need_code'
      state.mode = 'code'
      state.error = await pageText('#auth-code-form .error')
      state.qr = null
      return state
    }
    if (await page.locator('#auth-phone-number-form').first().isVisible()) {
      state.status = 'need_phone'
      state.mode = 'phone'
      state.error = await pageText('#auth-phone-number-form .error')
      state.qr = null
      return state
    }

    // QR login page (cache screenshot to avoid flicker / CPU every poll)
    const qr = page.locator('.qr-container').first()
    if (await qr.isVisible()) {
      const now = Date.now()
      const token = await qr.getAttribute('data-token').catch(() => null)
      const key = `${page.url()}|${token || ''}`
      if (!qrCache || qrCache.key !== key || now - qrCache.at > 20000) {
        try {
          const buf = await qr.screenshot({ type: 'png', timeout: 5000 })
          qrCache = { key, at: now, data: `data:image/png;base64,${buf.toString('base64')}` }
        } catch {
          if (!qrCache) qrCache = { key, at: now, data: null }
        }
      }
      state.qr = qrCache.data
      state.status = 'need_qr'
      state.mode = 'qr'
      state.error = ''
      state.hint = ''
      return state
    }
    qrCache = null

    state.status = 'loading'
    state.mode = 'loading'
    state.error = ''
    state.qr = null
    state.hint = ''
  } catch (error) {
    state.status = 'error'
    state.mode = 'error'
    state.error = '读取登录状态失败，请返回面板重试'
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
  // Navigate in the background. Blocking here would stall the refresh queue and
  // make /api/state?refresh=1 hang while the page loads.
  page.goto(HOME_URL, { waitUntil: 'domcontentloaded', timeout: 60000 })
    .then(() => page.locator('#auth-phone-number-form:visible, #auth-code-form:visible, #auth-password-form:visible, .qr-container:visible, #telegram-search-input:visible')
      .first().waitFor({ state: 'visible', timeout: 18000 }).catch(() => {}))
    .then(() => {
      pageReady = true
      void serial(refresh)
    })
    .catch(() => {
      if (state.status === 'starting') {
        state.status = 'error'
        state.mode = 'error'
        state.error = '网页启动失败，请检查网络和运行环境后重试'
      }
    })
}

async function ensureLoginPage() {
  if (!context) throw Error('请重新打开登录页')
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
  if (!(await page.locator('#sign-in-phone-number').first().isVisible())) {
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
  qrCache = null
  await page.reload({ waitUntil: 'domcontentloaded', timeout: 60000 })
  await sleep(3500)
  return refresh()
}

let queue = Promise.resolve()
function serial(fn) {
  const result = queue.then(fn)
  queue = result.catch(() => {})
  return result
}
let submitting = false
async function handleAction(data) {
  if (stopped || completed) return state
  if (data.action === 'phone' && ['qr','phone'].includes(state.mode)) return actionPhone(data.phone)
  if (data.action === 'code' && state.mode === 'code') return actionCode(data.code)
  if (data.action === '2fa' && state.mode === '2fa') return actionPassword(data.password)
  if (data.action === 'qr_refresh' && state.mode === 'qr') return actionQrRefresh()
  return { ...state, error:'登录步骤已变化，请检查当前页面' }
}
// Constant-time comparison of the instance token from a header or the page URL.
function sameInstance(value) {
  if (typeof value !== 'string') return false
  const given = Buffer.from(value), expected = Buffer.from(INSTANCE)
  return given.length === expected.length && timingSafeEqual(given, expected)
}
const handler = async (req,res) => {
  res.setHeader('Cache-Control','no-store')
  res.setHeader('Content-Security-Policy',"default-src 'none'; img-src data:; connect-src 'self'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; base-uri 'none'; frame-ancestors 'none'; form-action 'none'")
  res.setHeader('X-Frame-Options','DENY')
  res.setHeader('Referrer-Policy','no-referrer')
  res.setHeader('Content-Type','application/json; charset=utf-8')
  const send = (code,obj) => { res.statusCode = code; res.end(JSON.stringify(obj)) }
  try {
    if (req.headers.host !== `127.0.0.1:${PORT}` || (req.headers.origin && req.headers.origin !== LOCAL_URL)) return send(403,{error:'无效来源'})
    const url = new URL(req.url, LOCAL_URL)
    if (req.method === 'POST' && url.pathname === '/api/shutdown') {
      if (!sameInstance(req.headers['x-tg-instance'])) return send(403,{error:'实例不匹配'})
      send(200,{ok:true}); return void stop()
    }
    // The page itself needs the token in the URL: it embeds it for later API calls.
    if (req.method === 'GET' && url.pathname === '/') {
      if (!sameInstance(url.searchParams.get('token'))) return send(403,{error:'无效来源'})
      lastActivity = Date.now()
      res.setHeader('Content-Type','text/html; charset=utf-8')
      return res.end(loginPage(INSTANCE))
    }
    if (req.method === 'GET' && url.pathname === '/api/state') {
      if (!sameInstance(req.headers['x-tg-instance'])) return send(403,{error:'实例不匹配'})
      lastActivity = Date.now()
      if (url.searchParams.get('refresh') === '1') await serial(refresh)
      return send(200,state)
    }
    if (req.method === 'POST' && url.pathname === '/api/action') {
      if (!sameInstance(req.headers['x-tg-instance'])) return send(403,{error:'实例不匹配'})
      if (!req.headers['content-type']?.startsWith('application/json')) return send(415,{error:'需要 JSON'})
      if (submitting) return send(409,{...state,error:'正在提交，请稍候'})
      let body = ''
      req.setEncoding('utf8')
      for await (const chunk of req) {
        body += chunk
        if (body.length > 8192) return send(413,{error:'输入过长'})
      }
      const data = JSON.parse(body)
      if (submitting) return send(409,{...state,error:'正在提交，请稍候'})
      submitting = true
      lastActivity = Date.now()
      try { return send(200,await serial(() => handleAction(data))) }
      finally { submitting = false }
    }
    send(404,{error:'找不到页面'})
  } catch { send(500,{error:'操作未完成，请检查页面状态后重试'}) }
}
const server = https.createServer({key:fs.readFileSync(KEY_FILE),cert:fs.readFileSync(CERT_FILE)},handler)
server.listen(PORT,'127.0.0.1',() => {
  startBrowser().catch(async () => {
    await closeBrowserAfterLogin()
    state = {...state,status:'error',mode:'error',error:'网页启动失败，请检查网络和运行环境后重试'}
  })
})
setInterval(() => {
  if (Date.now()-(completed || lastActivity) > (completed ? 30000 : 600000)) void stop()
},3000).unref()
process.on('SIGTERM',stop)
