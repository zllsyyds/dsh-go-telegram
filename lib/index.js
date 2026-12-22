// ksuadb-telegram-web: Telegram Web + Telegram API account plugin for DSH Go.
// Web accounts use Playwright; API accounts use Telethon.

import { spawn, spawnSync } from 'node:child_process'
import fs from 'node:fs'
import net from 'node:net'
import http from 'node:http'
import https from 'node:https'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

export const name = 'dsh-go-telegram'

const NODE = process.execPath
const PLUGIN_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const PYTHON = process.env.DSH_TG_PYTHON || (fs.existsSync('/root/.config/ksu-adb-control/tg-venv/bin/python') ? '/root/.config/ksu-adb-control/tg-venv/bin/python' : 'python3')
const CLI = path.join(PLUGIN_DIR, 'server', 'cli.mjs')
const LOGIN_SERVER = path.join(PLUGIN_DIR, 'server', 'login-server.mjs')
const API_SCRIPT = path.join(PLUGIN_DIR, 'server', 'telegram_api.py')
const API_LOGIN_SERVER = path.join(PLUGIN_DIR, 'server', 'telegram_api_login.py')
const BOT_SCRIPT = path.join(PLUGIN_DIR, 'server', 'telegram_bot.py')
const ACCOUNTS_DIR = '/root/.config/ksu-adb-control/tg-web-accounts'
const API_SESSIONS_DIR = '/root/.config/ksu-adb-control/tg-api-accounts'
const BOT_ACCOUNTS_DIR = '/root/.config/ksu-adb-control/tg-bot-accounts'
const PORT_MAP = '/root/.config/ksu-adb-control/tg-web-accounts.json'
const CERT_FILE = '/root/.config/ksu-adb-control/tg-web-cert.pem'
const KEY_FILE = '/root/.config/ksu-adb-control/tg-web-key.pem'
const API_TEMP = 'api-login'

function normalizeAccount(value) {
  const account = String(value || 'main').trim() || 'main'
  if (!/^[\p{L}\p{N}_-]{1,40}$/u.test(account)) throw new Error('账号名只能使用文字、数字、下划线和短横线，最长 40 个字符')
  return account
}

function readPortMap() {
  try {
    const data = JSON.parse(fs.readFileSync(PORT_MAP, 'utf8'))
    if (data && typeof data === 'object' && data.accounts && typeof data.accounts === 'object') {
      if (data.enabled === undefined) data.enabled = true
      return data
    }
  } catch {
    // missing or malformed map
  }
  return { accounts: {}, enabled: true }
}

function writePortMap(data) {
  const tmp = `${PORT_MAP}.${process.pid}.${Date.now()}.tmp`
  try {
    fs.writeFileSync(tmp, JSON.stringify(data, null, 2))
    fs.chmodSync(tmp, 0o600)
    fs.renameSync(tmp, PORT_MAP)
  } catch {
    try { fs.rmSync(tmp, { force: true }) } catch { /* ignore */ }
  }
}

function isTempAccount(name) {
  return String(name) === API_TEMP || String(name) === 'login' || String(name).startsWith('login-')
}

function accountBackend(info) {
  if (info?.backend === 'bot') return 'bot'
  return info?.backend === 'api' ? 'api' : 'web'
}

function activeAccountOf(map) {
  const accounts = map.accounts || {}
  const candidates = [map.activeAccount, map.lastAccount].filter((name) => name && !isTempAccount(name) && accounts[name])
  return candidates[0] || Object.keys(accounts).find((name) => !isTempAccount(name)) || 'main'
}

function ensureCertificate() {
  if (fs.existsSync(CERT_FILE) && fs.existsSync(KEY_FILE)) return
  try {
    fs.mkdirSync('/root/.config/ksu-adb-control', { recursive: true })
    const result = spawnSync('openssl', [
      'req', '-x509', '-newkey', 'rsa:2048', '-nodes',
      '-keyout', KEY_FILE, '-out', CERT_FILE,
      '-days', '3650', '-subj', '/CN=localhost',
      '-addext', 'subjectAltName=DNS:localhost,IP:127.0.0.1',
    ], { stdio: 'ignore' })
    if (result.status === 0) {
      fs.chmodSync(KEY_FILE, 0o600)
      fs.chmodSync(CERT_FILE, 0o600)
    }
  } catch {
    // HTTPS is optional; HTTP login still works locally
  }
}

function portFree(port) {
  return new Promise((resolve) => {
    const socket = net.connect(port, '127.0.0.1')
    let done = false
    const finish = (value) => {
      if (done) return
      done = true
      socket.destroy()
      resolve(value)
    }
    socket.once('connect', () => finish(false))
    socket.once('error', () => finish(true))
    setTimeout(() => finish(false), 500)
  })
}

async function pickPort(account, map) {
  if (map.accounts[account]?.port) return map.accounts[account].port
  if (account === 'main' && await portFree(3099)) return 3099
  let port = 3100
  while (port < 3999) {
    if (!Object.values(map.accounts || {}).some((item) => item?.port === port) && await portFree(port)) return port
    port += 1
  }
  throw new Error('没有可用的本地登录端口')
}

function runNode(script, args, exec) {
  return new Promise((resolve, reject) => {
    const child = spawn(NODE, [script], {
      stdio: ['pipe', 'pipe', 'pipe'],
      env: { ...process.env, PYTHONIOENCODING: 'utf-8' },
    })
    let stdout = ''
    let stderr = ''
    let settled = false
    const finish = (fn, value) => {
      if (settled) return
      settled = true
      fn(value)
    }
    const timer = setTimeout(() => {
      child.kill('SIGTERM')
      finish(reject, new Error('Telegram 操作超时'))
    }, 180_000)
    const onAbort = () => {
      child.kill('SIGTERM')
      finish(reject, new Error('Telegram 操作已取消'))
    }
    if (exec?.signal) {
      if (exec.signal.aborted) onAbort()
      else exec.signal.addEventListener('abort', onAbort, { once: true })
    }
    child.stdout.setEncoding('utf8')
    child.stderr.setEncoding('utf8')
    child.stdout.on('data', (chunk) => { stdout += chunk })
    child.stderr.on('data', (chunk) => { stderr += chunk })
    child.on('error', (error) => {
      clearTimeout(timer)
      if (exec?.signal) exec.signal.removeEventListener('abort', onAbort)
      finish(reject, new Error(`无法启动 Telegram 浏览器：${error.message}`))
    })
    child.on('close', (code) => {
      clearTimeout(timer)
      if (exec?.signal) exec.signal.removeEventListener('abort', onAbort)
      if (settled) return
      const text = stdout.trim()
      if (text === '') {
        finish(reject, new Error(stderr.trim() || `Telegram 浏览器退出码 ${code}`))
        return
      }
      let data
      try {
        data = JSON.parse(text.split('\n').filter(Boolean).pop())
      } catch {
        finish(reject, new Error(`Telegram 浏览器返回无效 JSON：${text.slice(0, 300)}`))
        return
      }
      if (data?.ok === false) {
        finish(reject, new Error(data.error || 'Telegram 操作失败'))
        return
      }
      finish(resolve, data)
    })
    child.stdin.end(JSON.stringify(args))
  })
}

function runPython(args, exec) {
  return new Promise((resolve, reject) => {
    const child = spawn(PYTHON, [API_SCRIPT, 'json'], {
      stdio: ['pipe', 'pipe', 'pipe'],
      env: { ...process.env, PYTHONIOENCODING: 'utf-8' },
    })
    let stdout = ''
    let stderr = ''
    let settled = false
    const finish = (fn, value) => {
      if (settled) return
      settled = true
      fn(value)
    }
    const timer = setTimeout(() => {
      child.kill('SIGTERM')
      finish(reject, new Error('Telegram API 操作超时'))
    }, 180_000)
    const onAbort = () => {
      child.kill('SIGTERM')
      finish(reject, new Error('Telegram API 操作已取消'))
    }
    if (exec?.signal) {
      if (exec.signal.aborted) onAbort()
      else exec.signal.addEventListener('abort', onAbort, { once: true })
    }
    child.stdout.setEncoding('utf8')
    child.stderr.setEncoding('utf8')
    child.stdout.on('data', (chunk) => { stdout += chunk })
    child.stderr.on('data', (chunk) => { stderr += chunk })
    child.on('error', (error) => {
      clearTimeout(timer)
      if (exec?.signal) exec.signal.removeEventListener('abort', onAbort)
      finish(reject, new Error(`无法启动 Telegram API 脚本：${error.message}`))
    })
    child.on('close', (code) => {
      clearTimeout(timer)
      if (exec?.signal) exec.signal.removeEventListener('abort', onAbort)
      if (settled) return
      const text = stdout.trim()
      if (text === '') {
        finish(reject, new Error(stderr.trim() || `Telegram API 脚本退出码 ${code}`))
        return
      }
      let data
      try {
        data = JSON.parse(text.split('\n').filter(Boolean).pop())
      } catch {
        finish(reject, new Error(`Telegram API 脚本返回无效 JSON：${text.slice(0, 300)}`))
        return
      }
      if (data?.ok === false) {
        finish(reject, new Error(data.error || 'Telegram API 操作失败'))
        return
      }
      finish(resolve, data)
    })
    child.stdin.end(JSON.stringify(args))
  })
}

function runBot(args, exec) {
  return new Promise((resolve, reject) => {
    const child = spawn(PYTHON, [BOT_SCRIPT, 'json'], {
      stdio: ['pipe', 'pipe', 'pipe'],
      env: { ...process.env, PYTHONIOENCODING: 'utf-8' },
    })
    let stdout = ''
    let stderr = ''
    let settled = false
    const finish = (fn, value) => {
      if (settled) return
      settled = true
      fn(value)
    }
    const timer = setTimeout(() => {
      child.kill('SIGTERM')
      finish(reject, new Error('Telegram Bot 操作超时'))
    }, 120_000)
    const onAbort = () => {
      child.kill('SIGTERM')
      finish(reject, new Error('Telegram Bot 操作已取消'))
    }
    if (exec?.signal) {
      if (exec.signal.aborted) onAbort()
      else exec.signal.addEventListener('abort', onAbort, { once: true })
    }
    child.stdout.setEncoding('utf8')
    child.stderr.setEncoding('utf8')
    child.stdout.on('data', (chunk) => { stdout += chunk })
    child.stderr.on('data', (chunk) => { stderr += chunk })
    child.on('error', (error) => {
      clearTimeout(timer)
      if (exec?.signal) exec.signal.removeEventListener('abort', onAbort)
      finish(reject, new Error(`无法启动 Telegram Bot 脚本：${error.message}`))
    })
    child.on('close', (code) => {
      clearTimeout(timer)
      if (exec?.signal) exec.signal.removeEventListener('abort', onAbort)
      if (settled) return
      const text = stdout.trim()
      if (text === '') {
        finish(reject, new Error(stderr.trim() || `Telegram Bot 脚本退出码 ${code}`))
        return
      }
      let data
      try {
        data = JSON.parse(text.split('\n').filter(Boolean).pop())
      } catch {
        finish(reject, new Error(`Telegram Bot 脚本返回无效 JSON：${text.slice(0, 300)}`))
        return
      }
      if (data?.ok === false) {
        finish(reject, new Error(data.error || 'Telegram Bot 操作失败'))
        return
      }
      finish(resolve, data)
    })
    child.stdin.end(JSON.stringify(args))
  })
}

function requestJson(url, timeoutMs = 3000) {
  return new Promise((resolve, reject) => {
    const lib = url.startsWith('https://') ? https : http
    const request = lib.get(url, { rejectUnauthorized: false }, (response) => {
      let body = ''
      response.setEncoding('utf8')
      response.on('data', (chunk) => { body += chunk })
      response.on('end', () => {
        if (response.statusCode < 200 || response.statusCode >= 300) {
          reject(new Error(`HTTP ${response.statusCode}`))
          return
        }
        try { resolve(JSON.parse(body)) } catch (error) { reject(error) }
      })
    })
    request.setTimeout(timeoutMs, () => request.destroy(new Error('timeout')))
    request.on('error', reject)
  })
}

async function loginState(port = 3099, timeoutMs = 3000) {
  for (const scheme of ['https', 'http']) {
    try {
      return await requestJson(`${scheme}://127.0.0.1:${port}/api/state`, timeoutMs)
    } catch {
      // try next scheme
    }
  }
  return null
}

async function cleanupTempAccounts() {
  const map = readPortMap()
  let changed = false
  for (const [account, info] of Object.entries(map.accounts || {})) {
    if (!isTempAccount(account)) continue
    if (info?.port) {
      const state = await loginState(info.port, 800)
      if (state) continue
    }
    delete map.accounts[account]
    changed = true
    try {
      if (accountBackend(info) === 'api' || account === API_TEMP) {
        fs.rmSync(`${API_SESSIONS_DIR}/${account}.session`, { force: true })
        fs.rmSync(`${API_SESSIONS_DIR}/${account}.session-journal`, { force: true })
        fs.rmSync(`${BOT_ACCOUNTS_DIR}/${account}.json`, { force: true })
      } else {
        fs.rmSync(`${ACCOUNTS_DIR}/${account}`, { recursive: true, force: true })
      }
    } catch {
      // ignore cleanup failure
    }
  }
  if (changed) writePortMap(map)
}

async function startLoginServer(accountValue) {
  ensureCertificate()
  const account = normalizeAccount(accountValue)
  const map = readPortMap()
  let port = map.accounts[account]?.port
  if (!port && account === 'main') {
    const existing = await loginState(3099)
    if (existing) {
      map.accounts.main = { ...(map.accounts.main || {}), backend: 'web', port: 3099 }
      writePortMap(map)
      return { ok: true, account, url: existing.url || 'https://127.0.0.1:3099', state: existing }
    }
  }
  if (port) {
    const existing = await loginState(port)
    if (existing) return { ok: true, account, url: existing.url || `https://127.0.0.1:${port}`, state: existing }
  }
  port = await pickPort(account, map)
  map.accounts[account] = { ...(map.accounts[account] || {}), backend: 'web', port, url: `https://127.0.0.1:${port}` }
  map.lastAccount = account
  map.pendingLogout = null
  writePortMap(map)
  let logFd = null
  try {
    logFd = fs.openSync(`/root/.config/ksu-adb-control/tg-web-login-${account}.log`, 'a')
  } catch {
    logFd = null
  }
  const child = spawn(NODE, [LOGIN_SERVER], {
    detached: true,
    stdio: logFd === null ? 'ignore' : ['ignore', logFd, logFd],
    env: { ...process.env, TG_WEB_ACCOUNT: account, TG_WEB_LOGIN_PORT: String(port) },
  })
  if (logFd !== null) {
    try { fs.closeSync(logFd) } catch { /* ignore */ }
  }
  child.on('error', () => {})
  child.unref()
  map.accounts[account].pid = child.pid
  writePortMap(map)
  await new Promise((resolve) => setTimeout(resolve, 2500))
  const state = await loginState(port)
  const url = state?.url || `https://127.0.0.1:${port}`
  return { ok: true, account, url, state }
}

async function startApiLoginServer() {
  ensureCertificate()
  const map = readPortMap()
  const temp = API_TEMP
  const existingInfo = map.accounts?.[temp]
  if (existingInfo?.port) {
    const existing = await loginState(existingInfo.port)
    if (existing) return { ok: true, account: temp, url: existing.url || existingInfo.url, state: existing }
  }
  await cleanupTempAccounts()
  const fresh = readPortMap()
  const port = await pickPort(temp, fresh)
  fresh.accounts[temp] = { backend: 'api', temp: true, port, url: `https://127.0.0.1:${port}` }
  fresh.lastAccount = temp
  fresh.pendingLogout = null
  writePortMap(fresh)
  let logFd = null
  try {
    logFd = fs.openSync(`/root/.config/ksu-adb-control/tg-api-login-${temp}.log`, 'a')
  } catch {
    logFd = null
  }
  const child = spawn(PYTHON, [API_LOGIN_SERVER], {
    detached: true,
    stdio: logFd === null ? 'ignore' : ['ignore', logFd, logFd],
    env: { ...process.env, TG_API_ACCOUNT: temp, TG_API_LOGIN_PORT: String(port) },
  })
  if (logFd !== null) {
    try { fs.closeSync(logFd) } catch { /* ignore */ }
  }
  child.on('error', () => {})
  child.unref()
  fresh.accounts[temp].pid = child.pid
  writePortMap(fresh)
  await new Promise((resolve) => setTimeout(resolve, 2500))
  const state = await loginState(port)
  const url = state?.url || `https://127.0.0.1:${port}`
  return { ok: true, account: temp, url, state }
}

function shutdownLoginServer(port) {
  return new Promise((resolve) => {
    const lib = fs.existsSync(CERT_FILE) ? https : http
    const request = lib.request({
      host: '127.0.0.1',
      port,
      path: '/api/shutdown',
      method: 'POST',
      rejectUnauthorized: false,
    }, (response) => { response.resume(); resolve() })
    request.setTimeout(1500, () => { request.destroy(); resolve() })
    request.on('error', () => resolve())
    request.end()
  })
}

async function logoutAccount(account) {
  const map = readPortMap()
  const info = map.accounts?.[account]
  if (!info) throw new Error(`账号 ${account} 不存在`)
  if (info.pid) {
    try { process.kill(info.pid, 'SIGTERM') } catch { /* already gone */ }
  }
  if (info.port) await shutdownLoginServer(info.port)
  if (accountBackend(info) === 'api') {
    try {
      await runPython({ action: 'logout', account }, undefined)
    } catch {
      // still remove the local session
    }
    fs.rmSync(`${API_SESSIONS_DIR}/${account}.session`, { force: true })
    fs.rmSync(`${API_SESSIONS_DIR}/${account}.session-journal`, { force: true })
  } else if (accountBackend(info) === 'bot') {
    fs.rmSync(`${BOT_ACCOUNTS_DIR}/${account}.json`, { force: true })
  } else {
    fs.rmSync(`${ACCOUNTS_DIR}/${account}`, { recursive: true, force: true })
  }
  delete map.accounts[account]
  map.pendingLogout = null
  if (map.activeAccount === account) {
    map.activeAccount = Object.keys(map.accounts).find((name) => !isTempAccount(name)) || 'main'
  }
  if (map.lastAccount === account) map.lastAccount = map.activeAccount
  writePortMap(map)
}

function buildPanelData(mode) {
  const map = readPortMap()
  let dirs = []
  try {
    dirs = fs.readdirSync(ACCOUNTS_DIR, { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name)
  } catch {
    dirs = []
  }
  const names = Array.from(new Set([...dirs, ...Object.keys(map.accounts || {})]))
    .filter((account) => !isTempAccount(account))
  const activeAccount = activeAccountOf(map)
  const nameOf = (account) => map.accounts?.[account]?.profile_name || account
  const nameCounts = new Map()
  for (const account of names) {
    const name = nameOf(account)
    nameCounts.set(name, (nameCounts.get(name) || 0) + 1)
  }
  const accountItems = names.map((account) => {
    const info = map.accounts?.[account] || {}
    const status = info.logged_in ? '已登录' : '未登录'
    const displayName = nameOf(account)
    const backend = accountBackend(info) === 'bot' ? '机器人' : accountBackend(info) === 'api' ? 'API' : '网页'
    const username = info.username ? ` · @${info.username}` : ''
    const current = account === activeAccount ? ' · 当前' : ''
    const duplicate = (nameCounts.get(displayName) || 0) > 1 ? ` · ${account}` : ''
    return {
      title: displayName,
      subtitle: `${status} · ${backend}${username}${current}${duplicate}`,
      icon: accountBackend(info) === 'api' || accountBackend(info) === 'bot' ? 'bot' : 'telegram',
      action: { id: 'switch', args: { account } },
    }
  })
  const activeInfo = map.accounts?.[activeAccount] || {}
  const activeName = activeInfo.profile_name || (names.length ? activeAccount : '—')
  const activeStatus = names.length ? (activeInfo.logged_in ? '已登录' : '未登录') : '没有账号'
  const loginAccount = map.lastAccount || activeAccount
  const loginInfo = map.accounts?.[loginAccount] || {}
  const loginUrl = loginInfo.url || (loginAccount === 'main' ? 'https://127.0.0.1:3099' : '')
  const enabled = map.enabled !== false
  let notice = loginUrl ? `登录页：${loginUrl}` : '登录页：启动后显示'
  let tone = 'info'
  if (!enabled) {
    notice = '插件已停用：登录、切换和工具调用已暂停。'
    tone = 'warn'
  } else if (map.pendingLogout) {
    notice = `再次点击「退出当前账号」确认退出：${nameOf(map.pendingLogout)}`
    tone = 'warn'
  }
  let actionItems
  if (!enabled) {
    actionItems = [{ label: '启用插件', action: 'enable', icon: 'power' }]
  } else if (mode === 'manage') {
    actionItems = [
      { label: '添加网页账号', action: 'add', icon: 'telegram' },
      { label: 'API / 机器人登录', action: 'apiLogin', icon: 'bot' },
      { label: map.pendingLogout ? '确认退出' : '退出当前账号', action: 'logout', icon: 'remove' },
      { label: '停用插件', action: 'disable', icon: 'power' },
    ]
  } else {
    actionItems = [
      { label: '添加账号', action: 'add', icon: 'telegram' },
      { label: '账号管理', action: 'openManage', icon: 'settings' },
      { label: '打开登录页', action: 'openLogin', icon: 'link' },
      { label: '刷新状态', action: 'refresh', icon: 'refresh' },
    ]
  }
  return {
    activeAccount: activeName,
    activeProfile: activeStatus,
    accountItems,
    notice,
    tone,
    actionItems,
  }
}

function panelView(title) {
  return {
    v: 2,
    type: 'stack',
    title,
    children: [
      {
        type: 'metric',
        label: '当前账号',
        value: { $: 'data.activeAccount' },
        caption: { $: 'data.activeProfile' },
      },
      { type: 'list', items: { $: 'data.accountItems' } },
      { type: 'callout', tone: { $: 'data.tone' }, text: { $: 'data.notice' } },
      { type: 'actions', items: { $: 'data.actionItems' } },
    ],
  }
}

function registerPanel(ctx, id, mode, title) {
  ctx.dshGo.panel(id, {
    view: () => panelView(title),
    data: (_scope, emit) => {
      let last = ''
      const build = () => {
        const payload = buildPanelData(mode)
        const json = JSON.stringify(payload)
        if (json === last) return
        last = json
        emit(payload)
      }
      try { build() } catch { /* ignore */ }
      const timer = setInterval(() => {
        try { build() } catch { /* ignore */ }
      }, 2000)
      timer.unref?.()
      return () => clearInterval(timer)
    },
    actions: {
      switch: async (_scope, event) => {
        const map = readPortMap()
        if (map.enabled === false) return { toast: '插件已停用，先启用插件' }
        const raw = event?.value?.account ?? event?.value?.values?.account
        if (!raw) return { toast: '没有选择账号' }
        try {
          const account = normalizeAccount(raw)
          if (!map.accounts?.[account]) return { toast: '账号不存在' }
          map.activeAccount = account
          map.lastAccount = account
          map.pendingLogout = null
          writePortMap(map)
          return { toast: `已切换到 ${account}`, refresh: true }
        } catch (error) {
          return { toast: String(error?.message || error).slice(0, 40) }
        }
      },
      openManage: () => ({ open: 'panel:telegram-accounts' }),
      refresh: () => ({ refresh: true }),
      add: async () => {
        const map = readPortMap()
        if (map.enabled === false) return { toast: '插件已停用，先启用插件' }
        try {
          await cleanupTempAccounts()
          const result = await startLoginServer('login')
          if (String(result.url).startsWith('https://')) return { link: result.url, toast: '正在打开登录页' }
          return { toast: '登录页已启动，请打开面板地址', refresh: true }
        } catch (error) {
          return { toast: String(error?.message || error).slice(0, 40) }
        }
      },
      apiLogin: async () => {
        const map = readPortMap()
        if (map.enabled === false) return { toast: '插件已停用，先启用插件' }
        try {
          await cleanupTempAccounts()
          const result = await startApiLoginServer()
          if (String(result.url).startsWith('https://')) return { link: result.url, toast: '正在打开 API 登录页' }
          return { toast: 'API 登录页已启动', refresh: true }
        } catch (error) {
          return { toast: String(error?.message || error).slice(0, 40) }
        }
      },
      openLogin: async () => {
        const map = readPortMap()
        if (map.enabled === false) return { toast: '插件已停用，先启用插件' }
        const account = map.lastAccount || activeAccountOf(map)
        const info = map.accounts?.[account] || {}
        if (accountBackend(info) === 'api') return { toast: 'API 账号请在账号管理中使用 API 登录' }
        if (!info.url) return { toast: '请先点击添加账号' }
        return { link: info.url, toast: '正在打开登录页' }
      },
      logout: async () => {
        const map = readPortMap()
        if (map.enabled === false) return { toast: '插件已停用，先启用插件' }
        const account = activeAccountOf(map)
        if (!map.accounts?.[account]) return { toast: '当前没有可退出的账号' }
        if (map.pendingLogout !== account) {
          map.pendingLogout = account
          writePortMap(map)
          return { toast: '再点一次确认退出当前账号', refresh: true }
        }
        try {
          await logoutAccount(account)
          return { toast: '已退出当前账号', refresh: true }
        } catch (error) {
          return { toast: String(error?.message || error).slice(0, 40) }
        }
      },
      disable: () => {
        const map = readPortMap()
        map.enabled = false
        map.pendingLogout = null
        writePortMap(map)
        return { toast: '插件已停用', refresh: true }
      },
      enable: () => {
        const map = readPortMap()
        map.enabled = true
        map.pendingLogout = null
        writePortMap(map)
        return { toast: '插件已启用', refresh: true }
      },
    },
  })
}

function registerTools(ctx) {
  ctx.tools.register({
    name: 'telegram_web',
    description:
      '使用本机 Chromium 操作 Telegram 网页版，也支持路由 API 账号的 status/read/send。'
      + '账号默认使用面板当前账号；action=login_start 启动网页登录，action=api_login_start 启动 API 登录。'
      + '支持 status、read、goto、send、click、type、press、screenshot；API 账号仅支持 status、read、send。'
      + '凭据和验证码只保存在本机，不要在聊天里向用户索要。',
    parameters: {
      type: 'object',
      additionalProperties: false,
      required: ['action'],
      properties: {
        action: {
          type: 'string',
          enum: ['login_start', 'api_login_start', 'login_status', 'status', 'read', 'goto', 'send', 'click', 'type', 'press', 'screenshot'],
          description: '要执行的 Telegram 操作。',
        },
        account: { type: 'string', description: '账号标识，默认当前账号。' },
        chat: { type: 'string', description: '聊天/频道用户名或数字 ID。' },
        text: { type: 'string', description: '要发送或输入的文字。' },
        url: { type: 'string', description: '要打开的 web.telegram.org/a/ 页面地址。' },
        selector: { type: 'string', description: 'Click/type 使用的 CSS 选择器。' },
        placeholder: { type: 'string', description: 'Type 时按 placeholder 查找输入框。' },
        exact: { type: 'boolean', description: 'Click 按文字查找时是否精确匹配。' },
        replace: { type: 'boolean', description: 'Type 时是否覆盖输入框原内容。' },
        submit: { type: 'boolean', description: 'Type 后是否按 Enter。' },
        key: { type: 'string', description: 'Press 的按键，例如 Enter、Escape。' },
        path: { type: 'string', description: 'Screenshot 的保存路径。' },
        limit: { type: 'integer', description: 'Read 返回的最大数量或字符数。' },
      },
    },
    output: {
      schema: { type: 'object', additionalProperties: true },
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value, null, 2).slice(0, 14000) }],
    },
    async execute(args, exec) {
      const map = readPortMap()
      if (map.enabled === false) throw new Error('插件已停用：先在面板启用插件')
      const defaultAccount = activeAccountOf(map)
      if (args.action === 'login_start') {
        return startLoginServer(args.account ? normalizeAccount(args.account) : 'login')
      }
      if (args.action === 'api_login_start') return startApiLoginServer()
      if (args.action === 'login_status') {
        const account = normalizeAccount(args.account || defaultAccount)
        let port = map.accounts[account]?.port
        if (!port && account === 'main') port = 3099
        if (!port) throw new Error(`账号 ${account} 还没有启动登录页`)
        const state = await loginState(port)
        if (!state) throw new Error(`账号 ${account} 的登录页尚未启动`)
        return state
      }
      const account = normalizeAccount(args.account || defaultAccount)
      const info = map.accounts?.[account] || {}
      if (accountBackend(info) === 'bot') {
        if (!['status', 'send'].includes(args.action)) {
          throw new Error('机器人账号的完整操作请使用 telegram_bot 工具')
        }
        return runBot({ ...args, account }, exec)
      }
      if (accountBackend(info) === 'api') {
        if (!['status', 'read', 'send'].includes(args.action)) {
          throw new Error('API 账号只支持 status、read、send；点击和截图操作需要网页账号')
        }
        return runPython({ ...args, account }, exec)
      }
      return runNode(CLI, { ...args, account }, exec)
    },
  })

  ctx.tools.register({
    name: 'telegram_api',
    description:
      '使用 Telethon API 操作已登录的 Telegram API 账号，支持状态、会话、读取、发送、编辑、删除、置顶、转发、成员和群管理。'
      + '账号默认使用面板当前账号；api_id/api_hash、验证码和两步验证密码由用户在本地 API 登录页输入，不要在聊天里索要。',
    parameters: {
      type: 'object',
      additionalProperties: false,
      required: ['action'],
      properties: {
        action: {
          type: 'string',
          enum: ['status', 'whoami', 'chats', 'read', 'send', 'edit', 'delete', 'pin', 'unpin', 'forward', 'members', 'chat_info', 'my_rights', 'promote', 'demote', 'mute', 'ban', 'unban', 'kick'],
          description: '要执行的 Telegram API 操作。',
        },
        account: { type: 'string', description: 'API 账号标识，默认当前账号。' },
        chat: { type: 'string', description: '聊天/频道，例如 @ksuadb 或 -1005868633449。' },
        limit: { type: 'integer', description: '列表或读取数量；默认 20，最大 100。' },
        message_id: { type: 'integer', description: '单条消息 ID。' },
        message_ids: { type: 'array', items: { type: 'integer' }, description: '多条消息 ID。' },
        text: { type: 'string', description: '要发送或编辑的文本。' },
        file: { type: 'string', description: '要发送的本地文件绝对路径。' },
        reply_to: { type: 'integer', description: '回复的消息 ID。' },
        to: { type: 'string', description: 'forward 的目标聊天。' },
        user: { type: 'string', description: '目标用户的 ID 或 username。' },
        seconds: { type: 'integer', description: 'mute 的临时禁言秒数；不填为长期。' },
        change_info: { type: 'boolean' },
        post_messages: { type: 'boolean' },
        edit_messages: { type: 'boolean' },
        delete_messages: { type: 'boolean' },
        ban_users: { type: 'boolean' },
        invite_users: { type: 'boolean' },
        pin_messages: { type: 'boolean' },
        add_admins: { type: 'boolean' },
        manage_call: { type: 'boolean' },
        anonymous: { type: 'boolean' },
      },
    },
    output: {
      schema: { type: 'object', additionalProperties: true },
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value, null, 2).slice(0, 14000) }],
    },
    async execute(args, exec) {
      const map = readPortMap()
      if (map.enabled === false) throw new Error('插件已停用：先在面板启用插件')
      const account = normalizeAccount(args.account || activeAccountOf(map))
      const info = map.accounts?.[account] || {}
      if (accountBackend(info) === 'bot') {
        if (!['status', 'send'].includes(args.action)) {
          throw new Error('机器人账号请使用 telegram_bot 工具执行该操作')
        }
        return runBot({ ...args, account }, exec)
      }
      return runPython({ ...args, account }, exec)
    },
  })
  ctx.tools.register({
    name: 'telegram_bot',
    description:
      '使用 Telegram Bot API 操作已登录的机器人账号，支持状态、发送消息、读取更新、读取会话、读取/封禁/解封成员。'
      + '账号默认使用面板当前账号；机器人 Token 只保存在本机，不要在聊天里索要。',
    parameters: {
      type: 'object',
      additionalProperties: false,
      required: ['action'],
      properties: {
        action: {
          type: 'string',
          enum: ['status', 'send', 'get_updates', 'get_chat', 'get_chat_member', 'ban_chat_member', 'unban_chat_member'],
          description: '要执行的 Telegram Bot 操作。',
        },
        account: { type: 'string', description: '机器人账号标识，默认当前账号。' },
        chat: { type: 'string', description: '聊天/频道 ID 或 @username。' },
        text: { type: 'string', description: '要发送的文本。' },
        limit: { type: 'integer', description: 'get_updates 的最大条数。' },
        offset: { type: 'integer', description: 'get_updates 的 offset。' },
        user_id: { type: 'integer', description: '目标用户 ID。' },
        parse_mode: { type: 'string', description: '文本解析模式，如 HTML 或 Markdown。' },
        disable_notification: { type: 'boolean', description: '是否静默发送。' },
        reply_to: { type: 'integer', description: '回复的消息 ID。' },
      },
    },
    output: {
      schema: { type: 'object', additionalProperties: true },
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value, null, 2).slice(0, 14000) }],
    },
    async execute(args, exec) {
      const map = readPortMap()
      if (map.enabled === false) throw new Error('插件已停用：先在面板启用插件')
      const account = normalizeAccount(args.account || activeAccountOf(map))
      const info = map.accounts?.[account] || {}
      if (accountBackend(info) !== 'bot') throw new Error('当前账号不是机器人账号')
      return runBot({ ...args, account }, exec)
    },
  })
}

function registerNative(ctx) {

  registerPanel(ctx, 'telegram-web', 'main', 'Telegram 多账号')
  registerPanel(ctx, 'telegram-accounts', 'manage', 'Telegram 账号管理')
}

export function apply(ctx) {
  ctx.inject(['tools'], (ctx) => registerTools(ctx))
  ctx.inject(['dshGo'], (ctx) => registerNative(ctx))
}
