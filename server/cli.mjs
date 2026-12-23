// JSON CLI for the Telegram Web browser plugin.
// Reads one JSON object from stdin and writes one JSON object to stdout.

import fs from 'node:fs'
import path from 'node:path'
import { loadChromium, BASE } from './runtime.mjs'
import { HOME_URL, parseChat, performChat } from './chat.mjs'

const ACCOUNTS_DIR = path.join(BASE, 'tg-web-accounts')
const LEGACY_PROFILE_DIR = path.join(BASE, 'tg-web-profile')
const SCREENSHOT_DIR = '/sdcard/Download/DSH-Go'

function normalizeAccount(value) {
  const account = String(value ?? '').trim()
  if (!/^[\p{L}\p{N}_-]{1,40}$/u.test(account)) throw new Error('账号名只能使用文字、数字、下划线和短横线，最长 40 个字符')
  return account
}

function profileDirFor(account) {
  fs.mkdirSync(ACCOUNTS_DIR, { recursive: true, mode: 0o700 })
  const dir = path.join(ACCOUNTS_DIR, account)
  if (account === 'main' && !fs.existsSync(dir) && fs.existsSync(LEGACY_PROFILE_DIR)) {
    fs.cpSync(LEGACY_PROFILE_DIR, dir, { recursive: true })
  }
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 })
  return dir
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

export async function withPage(chromium, profileDir, initialHash, operate) {
  const context = await chromium.launchPersistentContext(profileDir, {
    headless: true,
    args: ['--no-sandbox', '--disable-dev-shm-usage'],
    viewport: { width: 1280, height: 900 },
    locale: 'en-US',
  })
  try {
    const page = context.pages()[0] || await context.newPage()
    await page.goto(`${HOME_URL}${initialHash}`, { waitUntil: 'domcontentloaded', timeout: 60000 })
    await waitForAppReady(page)
    if (!page.url().startsWith(HOME_URL)) throw new Error('当前页面不是 Telegram Web')
    return await operate(page)
  } finally {
    await context.close().catch(() => {})
  }
}

async function waitForAppReady(page, timeout = 8000) {
  try {
    await page.waitForSelector('#telegram-search-input, #auth-phone-number-form, .qr-container, #auth-code-form, #auth-password-form', { timeout, state: 'attached' })
  } catch { /* fall through; caller checks state */ }
  await sleep(250)
}

async function loggedIn(page) {
  try {
    return (await page.locator('#telegram-search-input').count()) > 0
  } catch {
    return false
  }
}

async function requireLoggedIn(page) {
  if (!(await loggedIn(page))) {
    throw new Error('Telegram Web 还没有登录：请先在 DSH 里打开 Telegram Web 登录页完成扫码或手机号登录')
  }
}

async function guardComposer(target) {
  if (await target.count() !== 1) throw new Error('请指定唯一的操作目标')
  const composing = await target.evaluate(el => !!el.closest('.Composer, #message-compose, #editable-message-text, button.send.main-button, button[aria-label="Send Message"]'))
  if (composing) throw new Error('请使用 send 并指定 chat，避免误发消息')
}

async function run(action) {
  const account = normalizeAccount(action.account)
  const initialHash = ['send', 'read'].includes(action.action) ? parseChat(action.chat).hash : ''
  const chromium = loadChromium()
  return withPage(chromium, profileDirFor(account), initialHash, async page => {
    switch (action.action) {
      case 'status': {
        const ok = await loggedIn(page)
        let profileName = ''
        if (ok) {
          try {
            const nameLoc = page.locator('.account-menu-item').first()
            await nameLoc.waitFor({ state: 'attached', timeout: 10000 }).catch(() => {})
            if (await nameLoc.count()) profileName = (await nameLoc.innerText({ timeout: 1500 })).trim()
          } catch {
            profileName = ''
          }
        }
        return {
          ok: true,
          logged_in: ok,
          account,
          profile_name: profileName,
        }
      }
      case 'read':
      case 'send': {
        await requireLoggedIn(page)
        return performChat(page, action)
      }
      case 'goto': {
        await requireLoggedIn(page)
        const url = String(action.url || '')
        if (!url.startsWith(HOME_URL) || !new URL(url).href.startsWith(HOME_URL)) throw new Error('只允许打开 https://web.telegram.org/a/ 下的地址')
        await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 60000 })
        await waitForAppReady(page)
        return { ok: true, action: 'goto' }
      }
      case 'click': {
        await requireLoggedIn(page)
        let target = null
        if (action.selector) target = page.locator(String(action.selector))
        else if (action.text) target = page.getByText(String(action.text), { exact: action.exact === true })
        else throw new Error('click 需要 selector 或 text')
        await guardComposer(target)
        await target.click({ timeout: 10000 })
        await sleep(400)
        return { ok: true, action: 'click' }
      }
      case 'type': {
        await requireLoggedIn(page)
        let target = null
        if (action.selector) target = page.locator(String(action.selector))
        else if (action.placeholder) target = page.getByPlaceholder(String(action.placeholder))
        else throw new Error('type 需要 selector 或 placeholder')
        await guardComposer(target)
        const text = String(action.text || '')
        if (action.replace === true) await target.fill(text)
        else await target.pressSequentially(text)
        if (action.submit === true) await target.press('Enter')
        await sleep(300)
        return { ok: true, action: 'type' }
      }
      case 'press': {
        await requireLoggedIn(page)
        await guardComposer(page.locator(':focus'))
        await page.keyboard.press(String(action.key || 'Enter'))
        await sleep(300)
        return { ok: true, action: 'press' }
      }
      case 'screenshot': {
        await requireLoggedIn(page)
        const file = String(action.path || 'tg-web-screenshot.png')
        const full = path.resolve(file.startsWith('/') ? file : `${SCREENSHOT_DIR}/${file}`)
        const allowedRoot = path.resolve(SCREENSHOT_DIR)
        if (full !== allowedRoot && !full.startsWith(`${allowedRoot}${path.sep}`)) {
          throw new Error(`截图只能保存到 ${SCREENSHOT_DIR} 目录内`)
        }
        fs.mkdirSync(path.dirname(full), { recursive: true })
        await page.screenshot({ path: full, fullPage: false })
        return { ok: true, action: 'screenshot', path: full }
      }
      default:
        return { ok: false, error: `未知 action：${action.action}` }
    }
  })
}

if (import.meta.main) {
  process.stdin.setEncoding('utf8')
  let input = ''
  for await (const chunk of process.stdin) input += chunk
  try {
    console.log(JSON.stringify(await run(JSON.parse(input || '{}'))))
  } catch (error) {
    // Playwright call logs and JSON errors can include page snippets or inputs.
    const message = String(error?.message || '')
    const safe = /^[\p{Script=Han}]/u.test(message) || message.startsWith('Telegram Web ')
    console.log(JSON.stringify({ ok: false, error: safe ? message.split('\n')[0].slice(0, 180) : 'Telegram 网页操作失败，请检查登录状态和运行依赖' }))
  }
}
