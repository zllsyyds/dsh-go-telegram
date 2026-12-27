// SPDX-FileCopyrightText: 2026 zllsyyds
// SPDX-License-Identifier: GPL-3.0-only
// JSON CLI for the Telegram Web browser plugin.
// Reads one JSON object from stdin and writes one JSON object to stdout.

import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { loadChromium, BASE } from './runtime.mjs'
import { HOME_URL, parseChat, performChat } from './chat.mjs'

const ACCOUNTS_DIR = path.join(BASE, 'tg-web-accounts')
const LEGACY_PROFILE_DIR = path.join(BASE, 'tg-web-profile')
const SCREENSHOT_DIR = '/sdcard/Download/DSH-Go'

function normalizeAccount(value) {
  const account = String(value ?? '').trim()
  // Same rule as lib/accounts.mjs: no object prototype keys such as __proto__ or constructor.
  if (!/^[\p{L}\p{N}_-]{1,40}$/u.test(account) || Object.hasOwn(Object.prototype, account)) throw new Error('账号名只能使用文字、数字、下划线和短横线，最长 40 个字符')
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

async function guardComposer(target, allowComposer = false) {
  if (await target.count() !== 1) throw new Error('请指定唯一的操作目标')
  const composing = await target.evaluate(el => !!el.closest('.Composer, #message-compose, #editable-message-text, button.send.main-button, button[aria-label="Send Message"]'))
  if (composing && !allowComposer) throw new Error('请使用 send 并指定 chat，避免误发消息')
}

export function manualSendDetected(before, after) {
  if (!before || !after || !before.chatId || !after.chatId || before.chatId !== after.chatId) return false
  if (after.lastId && after.lastId !== before.lastId) return true
  return !before.lastId && after.count > before.count
}

async function ownMessageFingerprint(page) {
  return page.evaluate(() => {
    const middle = document.querySelector('#MiddleColumn')
    const list = middle?.querySelector('.MessageList')
    if (!middle || !list) return null
    const own = Array.from(list.querySelectorAll('.Message.message-list-item.own'))
    const last = own[own.length - 1]
    const lastId = last?.getAttribute('data-message-id') || last?.id?.match(/^message(-?\d+)$/)?.[1] || ''
    const chatId = middle.getAttribute('data-chat-id')
      || middle.getAttribute('data-peer-id')
      || list.getAttribute('data-chat-id')
      || location.hash
      || ''
    return { chatId, lastId, count: own.length }
  }).catch(() => null)
}

async function waitForManualSend(page, before, timeout = 800) {
  if (!before) return false
  const deadline = Date.now() + timeout
  while (Date.now() < deadline) {
    await sleep(120)
    if (manualSendDetected(before, await ownMessageFingerprint(page))) return true
  }
  return false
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
        const allowComposer = action.allowComposer === true
        let target = null
        if (action.selector) target = page.locator(String(action.selector))
        else if (action.text) target = page.getByText(String(action.text), { exact: action.exact === true })
        else throw new Error('click 需要 selector 或 text')
        await guardComposer(target, allowComposer)
        const before = await ownMessageFingerprint(page)
        await target.click({ timeout: 10000 })
        await sleep(400)
        const sent = await waitForManualSend(page, before)
        return { ok: true, action: 'click', ...(sent ? { sent: true } : {}) }
      }
      case 'type': {
        await requireLoggedIn(page)
        const allowComposer = action.allowComposer === true
        let target = null
        if (action.selector) target = page.locator(String(action.selector))
        else if (action.placeholder) target = page.getByPlaceholder(String(action.placeholder))
        else throw new Error('type 需要 selector 或 placeholder')
        await guardComposer(target, allowComposer)
        const before = action.submit === true ? await ownMessageFingerprint(page) : null
        const text = String(action.text || '')
        if (action.replace === true) await target.fill(text)
        else await target.pressSequentially(text)
        if (action.submit === true) await target.press('Enter')
        await sleep(300)
        const sent = before ? await waitForManualSend(page, before) : false
        return { ok: true, action: 'type', ...(sent ? { sent: true } : {}) }
      }
      case 'press': {
        await requireLoggedIn(page)
        await guardComposer(page.locator(':focus'), action.allowComposer === true)
        const before = await ownMessageFingerprint(page)
        await page.keyboard.press(String(action.key || 'Enter'))
        await sleep(300)
        const sent = await waitForManualSend(page, before)
        return { ok: true, action: 'press', ...(sent ? { sent: true } : {}) }
      }
      case 'screenshot': {
        await requireLoggedIn(page)
        const file = String(action.path || 'tg-web-screenshot.png')
        const allowedRoot = path.resolve(SCREENSHOT_DIR)
        // `..` is resolved lexically first: the target must sit strictly inside the screenshot directory.
        const full = path.resolve(file.startsWith('/') ? file : `${SCREENSHOT_DIR}/${file}`)
        if (full === allowedRoot || !full.startsWith(`${allowedRoot}${path.sep}`)) {
          throw new Error(`截图只能保存到 ${SCREENSHOT_DIR} 目录内`)
        }
        fs.mkdirSync(SCREENSHOT_DIR, { recursive: true })
        const root = fs.realpathSync(SCREENSHOT_DIR)
        const parentDir = path.dirname(full)
        // Resolve the nearest existing ancestor before creating anything: a symlinked
        // parent inside the allowed root must not let mkdir create directories outside.
        let probe = parentDir
        while (!fs.existsSync(probe) && path.dirname(probe) !== probe) probe = path.dirname(probe)
        let probeReal
        try { probeReal = fs.realpathSync(probe) } catch { throw new Error(`截图只能保存到 ${SCREENSHOT_DIR} 目录内`) }
        if (probeReal !== root && !probeReal.startsWith(`${root}${path.sep}`)) {
          throw new Error(`截图只能保存到 ${SCREENSHOT_DIR} 目录内`)
        }
        try { fs.mkdirSync(parentDir, { recursive: true }) }
        catch { throw new Error(`截图无法写入 ${SCREENSHOT_DIR} 内的指定路径`) }
        const parent = fs.realpathSync(parentDir)
        if (parent !== root && !parent.startsWith(`${root}${path.sep}`)) {
          throw new Error(`截图只能保存到 ${SCREENSHOT_DIR} 目录内`)
        }
        // Capture into memory, then create the file ourselves with O_NOFOLLOW so the
        // final path component cannot be a symbolic link replaced between checks.
        const image = await page.screenshot({ type: 'png', fullPage: false })
        const flags = fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_TRUNC | (fs.constants.O_NOFOLLOW || 0)
        let fd
        try { fd = fs.openSync(full, flags, 0o600) }
        catch { throw new Error(`截图无法写入 ${SCREENSHOT_DIR} 内的指定路径`) }
        try { fs.writeFileSync(fd, image) } finally { fs.closeSync(fd) }
        return { ok: true, action: 'screenshot', path: full }
      }
      default:
        return { ok: false, error: `未知 action：${action.action}` }
    }
  })
}

// `import.meta.main` requires Node >= 24.2 and is undefined on older versions, which made the CLI exit silently.
const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)
if (isMain) {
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
