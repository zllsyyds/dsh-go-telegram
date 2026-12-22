// JSON CLI for the Telegram Web browser plugin.
// Reads one JSON object from stdin and writes one JSON object to stdout.

import fs from 'node:fs'
import { createRequire } from 'node:module'

let chromium
try {
  ({ chromium } = createRequire('/root/.config/ksu-adb-control/tg-web-browser/package.json')('playwright'))
} catch {
  ({ chromium } = createRequire(import.meta.url)('playwright'))
}

const ACCOUNTS_DIR = '/root/.config/ksu-adb-control/tg-web-accounts'
const LEGACY_PROFILE_DIR = '/root/.config/ksu-adb-control/tg-web-profile'
const HOME_URL = 'https://web.telegram.org/a/'
const SCREENSHOT_DIR = '/sdcard/Download/DSH-Go'

function normalizeAccount(value) {
  const account = String(value || 'main').trim() || 'main'
  if (!/^[\p{L}\p{N}_-]{1,40}$/u.test(account)) throw new Error('账号名只能使用文字、数字、下划线和短横线，最长 40 个字符')
  return account
}

function activeAccountFromMap() {
  try {
    const data = JSON.parse(fs.readFileSync('/root/.config/ksu-adb-control/tg-web-accounts.json', 'utf8'))
    return data.activeAccount || data.lastAccount || 'main'
  } catch {
    return 'main'
  }
}

function profileDirFor(account) {
  fs.mkdirSync(ACCOUNTS_DIR, { recursive: true })
  const dir = `${ACCOUNTS_DIR}/${account}`
  if (account === 'main' && !fs.existsSync(dir) && fs.existsSync(LEGACY_PROFILE_DIR)) {
    fs.cpSync(LEGACY_PROFILE_DIR, dir, { recursive: true })
  }
  fs.mkdirSync(dir, { recursive: true })
  return dir
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

async function openContext(account) {
  const profileDir = profileDirFor(account)
  fs.mkdirSync(SCREENSHOT_DIR, { recursive: true })
  const context = await chromium.launchPersistentContext(profileDir, {
    headless: true,
    args: ['--no-sandbox', '--disable-dev-shm-usage'],
    viewport: { width: 1280, height: 900 },
    locale: 'en-US',
  })
  const page = context.pages()[0] || await context.newPage()
  await page.goto(HOME_URL, { waitUntil: 'domcontentloaded', timeout: 60000 })
  await sleep(3000)
  return { context, page }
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

async function bodyText(page, limit = 12000) {
  return (await page.locator('body').innerText()).slice(0, limit)
}

async function navigateChat(page, chat) {
  const value = String(chat || '').trim()
  if (value === '') throw new Error('chat 不能为空')
  let hash
  if (value.startsWith('@')) hash = `#@${value.slice(1)}`
  else if (/^-?\d+$/.test(value)) hash = `#${value}`
  else if (value.startsWith('https://web.telegram.org/a/')) {
    await page.goto(value, { waitUntil: 'domcontentloaded', timeout: 60000 })
    await sleep(2500)
    return
  } else hash = `#@${value}`
  await page.goto(`${HOME_URL}${hash}`, { waitUntil: 'domcontentloaded', timeout: 60000 })
  await sleep(3000)

  // If direct hash did not open a chat, fall back to search.
  const composer = page.locator('#editable-message-text, div[contenteditable="true"]').last()
  if ((await composer.count()) === 0) {
    const search = page.locator('#telegram-search-input').first()
    if ((await search.count()) > 0) {
      await search.click()
      await search.fill(value.replace(/^@/, ''))
      await sleep(2000)
      const result = page.getByText(value.replace(/^@/, ''), { exact: false }).first()
      if ((await result.count()) > 0) {
        await result.click()
        await sleep(2000)
      }
    }
  }
}

async function run(action) {
  const account = normalizeAccount(action.account || activeAccountFromMap())
  const { context, page } = await openContext(account)
  try {
    switch (action.action) {
      case 'status': {
        const ok = await loggedIn(page)
        let profileName = ''
        if (ok) {
          try {
            const nameLoc = page.locator('.account-menu-item .fullName, .account-menu-item .title').first()
            await nameLoc.waitFor({ state: 'attached', timeout: 5000 }).catch(() => {})
            profileName = (await nameLoc.innerText({ timeout: 1500 })).trim()
          } catch {
            profileName = ''
          }
        }
        return {
          ok: true,
          logged_in: ok,
          account,
          profile_name: profileName,
          url: page.url(),
          title: await page.title(),
          text: (await bodyText(page, 1200)),
        }
      }
      case 'read': {
        await requireLoggedIn(page)
        if (action.chat) await navigateChat(page, action.chat)
        return { ok: true, action: 'read', url: page.url(), text: await bodyText(page, Number(action.limit) || 12000) }
      }
      case 'goto': {
        await requireLoggedIn(page)
        const url = String(action.url || '')
        if (!url.startsWith('https://web.telegram.org/a/')) throw new Error('只允许打开 https://web.telegram.org/a/ 下的地址')
        await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 60000 })
        await sleep(2500)
        return { ok: true, action: 'goto', url: page.url(), text: await bodyText(page) }
      }
      case 'send': {
        await requireLoggedIn(page)
        const text = String(action.text || '')
        if (text === '') throw new Error('text 不能为空')
        await navigateChat(page, action.chat)
        const composer = page.locator('#editable-message-text, div[contenteditable="true"]').last()
        if ((await composer.count()) === 0) throw new Error('没有找到消息输入框，可能没有打开聊天')
        await composer.click()
        await page.keyboard.insertText(text)
        await sleep(300)
        await page.keyboard.press('Enter')
        await sleep(1500)
        return { ok: true, action: 'send', chat: action.chat, text: await bodyText(page, 3000) }
      }
      case 'click': {
        await requireLoggedIn(page)
        let target = null
        if (action.selector) target = page.locator(String(action.selector)).first()
        else if (action.text) target = page.getByText(String(action.text), { exact: action.exact === true }).first()
        else throw new Error('click 需要 selector 或 text')
        if ((await target.count()) === 0) throw new Error('没有找到要点击的元素')
        await target.click({ timeout: 10000 })
        await sleep(1500)
        return { ok: true, action: 'click', url: page.url(), text: await bodyText(page) }
      }
      case 'type': {
        await requireLoggedIn(page)
        let target = null
        if (action.selector) target = page.locator(String(action.selector)).first()
        else if (action.placeholder) target = page.getByPlaceholder(String(action.placeholder)).first()
        else throw new Error('type 需要 selector 或 placeholder')
        if ((await target.count()) === 0) throw new Error('没有找到输入框')
        const text = String(action.text || '')
        if (action.replace === true) await target.fill(text)
        else await target.type(text)
        if (action.submit === true) await page.keyboard.press('Enter')
        await sleep(1200)
        return { ok: true, action: 'type', url: page.url(), text: await bodyText(page) }
      }
      case 'press': {
        await requireLoggedIn(page)
        await page.keyboard.press(String(action.key || 'Enter'))
        await sleep(1000)
        return { ok: true, action: 'press', text: await bodyText(page) }
      }
      case 'screenshot': {
        await requireLoggedIn(page)
        const file = String(action.path || `${SCREENSHOT_DIR}/tg-web-screenshot.png`)
        const full = file.startsWith('/') ? file : `${SCREENSHOT_DIR}/${file}`
        await page.screenshot({ path: full, fullPage: false })
        return { ok: true, action: 'screenshot', path: full }
      }
      default:
        return { ok: false, error: `未知 action：${action.action}` }
    }
  } finally {
    await context.close().catch(() => {})
  }
}

let input = ''
for await (const chunk of process.stdin) input += chunk
let parsed
try {
  parsed = JSON.parse(input || '{}')
} catch (error) {
  console.log(JSON.stringify({ ok: false, error: `JSON 解析失败：${error.message}` }))
  process.exit(0)
}

try {
  const result = await run(parsed)
  console.log(JSON.stringify(result))
} catch (error) {
  console.log(JSON.stringify({ ok: false, error: String(error?.message || error) }))
}
