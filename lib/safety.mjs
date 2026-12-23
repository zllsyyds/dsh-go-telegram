// Local safety state for the Telegram plugin. No credentials or message bodies
// are written to the audit log; pending confirmations are short-lived and 0600.
import fs from 'node:fs'
import path from 'node:path'
import { createHash, randomUUID } from 'node:crypto'
import { setTimeout as delay } from 'node:timers/promises'
import { BASE } from '../server/runtime.mjs'
import { mutateMap, getAccount } from './accounts.mjs'

const pendingFile = path.join(BASE, 'tg-pending-confirm.json')
const auditFile = path.join(BASE, 'tg-audit.jsonl')
const ledgerFile = path.join(BASE, 'tg-send-ledger.json')
const PENDING_TTL = 180000
const LEDGER_TTL = 24 * 60 * 60 * 1000
const AUDIT_MAX = 2 * 1024 * 1024

function ensureDir() {
  fs.mkdirSync(BASE, { recursive: true, mode: 0o700 })
}
function readJson(file, fallback) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')) || fallback } catch { return fallback }
}
function readStateJson(file) {
  try {
    const value = JSON.parse(fs.readFileSync(file, 'utf8'))
    if (!value || typeof value !== 'object') throw new Error('invalid')
    return value
  } catch (e) {
    if (e && e.code === 'ENOENT') return null
    throw new Error('本地安全状态文件损坏，请检查后重试')
  }
}
function writeJson(file, value) {
  ensureDir()
  const tmp = `${file}.${process.pid}.${randomUUID()}.tmp`
  try {
    fs.writeFileSync(tmp, JSON.stringify(value), { mode: 0o600 })
    fs.renameSync(tmp, file)
  } finally {
    try { fs.unlinkSync(tmp) } catch {}
  }
}
function cleanText(value, max = 160) {
  const chars = Array.from(String(value ?? '').replace(/[\x00-\x1f\u202a-\u202e\u2066-\u2069]/gu, ' ').trim())
  return chars.length > max ? chars.slice(0, max - 1).join('') + '…' : chars.join('')
}
function pidAlive(pid) {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false
  try { process.kill(pid, 0); return true } catch { return false }
}
function sleepSync(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms)
}
function clearStaleLock(lock) {
  try {
    const stat = fs.statSync(lock)
    const pid = Number(fs.readFileSync(path.join(lock, 'pid'), 'utf8'))
    if ((!pid || !pidAlive(pid)) && Date.now() - stat.mtimeMs > 1000) {
      fs.rmSync(lock, { recursive: true, force: true })
      return true
    }
  } catch { /* the lock may have been released while we looked */ }
  return false
}
function acquireDirLock(lock) {
  ensureDir()
  try {
    fs.mkdirSync(lock, { mode: 0o700 })
    try { fs.writeFileSync(path.join(lock, 'pid'), String(process.pid), { mode: 0o600 }) } catch {}
    return
  } catch (e) {
    if (e.code !== 'EEXIST') throw e
    throw e
  }
}
function withLock(name, fn) {
  const lock = path.join(BASE, `tg-${name}.lock`)
  const end = Date.now() + 2000
  while (true) {
    try { acquireDirLock(lock); break } catch (e) {
      if (e.code !== 'EEXIST' || Date.now() >= end) throw new Error('本地安全状态正忙，请稍后再试')
      if (clearStaleLock(lock)) continue
      sleepSync(10)
    }
  }
  try { return fn() } finally {
    try { fs.rmSync(lock, { recursive: true, force: true }) } catch {}
  }
}
export async function withAccountLock(account, fn) {
  ensureDir()
  const key = createHash('sha256').update(String(account)).digest('hex').slice(0, 24)
  const lock = path.join(BASE, `tg-account-${key}.lock`)
  const end = Date.now() + 30000
  while (true) {
    try { acquireDirLock(lock); break } catch (e) {
      if (e.code !== 'EEXIST' || Date.now() >= end) throw new Error('该账号正在执行其他操作，请稍后再试')
      if (clearStaleLock(lock)) continue
      await delay(50)
    }
  }
  try { return await fn() } finally {
    try { fs.rmSync(lock, { recursive: true, force: true }) } catch {}
  }
}
function sortValue(value) {
  if (Array.isArray(value)) return value.map(sortValue)
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.keys(value).sort().map(key => [key, sortValue(value[key])]))
  }
  return value
}
export function hashArgs(args) {
  const copy = { ...args }
  delete copy.confirm_id
  return createHash('sha256').update(JSON.stringify(sortValue(copy))).digest('hex')
}

export function policyOf(info) {
  const policy = info?.policy && typeof info.policy === 'object' ? info.policy : {}
  return {
    readOnly: policy.readOnly === true,
    confirmSend: policy.confirmSend === true,
    noManage: policy.noManage === true,
    defaultChat: typeof info?.default_chat === 'string' ? info.default_chat : '',
  }
}

const MUTATING = {
  web: new Set(['send', 'click', 'type', 'press']),
  api: new Set(['send', 'edit', 'delete', 'pin', 'unpin', 'forward', 'promote', 'demote', 'mute', 'ban', 'unban', 'kick', 'react', 'logout']),
  bot: new Set(['send', 'react', 'ban_chat_member', 'unban_chat_member']),
}
export function isMutating(backend, action, args) {
  if (backend === 'bot' && action === 'get_updates' && args && args.offset !== undefined && args.offset !== null) return true
  return MUTATING[backend]?.has(action) === true
}

const MANAGING = {
  web: new Set(['click', 'type', 'press']),
  api: new Set(['edit', 'delete', 'pin', 'unpin', 'forward', 'promote', 'demote', 'mute', 'ban', 'unban', 'kick', 'logout']),
  bot: new Set(['ban_chat_member', 'unban_chat_member']),
}
export function isManaging(backend, action) {
  return MANAGING[backend]?.has(action) === true
}

export function guardOf(info) {
  const guard = info?.guard
  if (!guard || typeof guard !== 'object') return null
  if (Number.isFinite(guard.until) && guard.until <= Date.now()) return null
  return guard
}
export function guardText(guard) {
  if (guard?.reason === 'flood') return 'Telegram 限流，已自动暂停发送和管理'
  if (guard?.reason === 'unknown') return '上次发送结果未确认，已自动暂停发送和管理'
  return '操作异常，已自动暂停发送和管理'
}
export async function setGuard(account, guard) {
  await mutateMap(map => {
    const info = getAccount(map, account)
    info.guard = { ...guard, at: Date.now() }
  })
}
export async function clearGuard(account) {
  await mutateMap(map => {
    const info = getAccount(map, account)
    delete info.guard
  })
}

function cleanPending(data) {
  const now = Date.now()
  const items = data && typeof data.items === 'object' && data.items ? data.items : {}
  for (const [id, item] of Object.entries(items)) {
    if (!item || !Number.isFinite(item.expiresAt) || item.expiresAt <= now) delete items[id]
  }
  return { items }
}
export function readPending() {
  return Object.values(cleanPending(readJson(pendingFile, { items: {} })).items)
    .sort((a, b) => (a.createdAt || 0) - (b.createdAt || 0))
}
export function pendingForAccount(account) {
  return readPending().filter(item => item.account === account)
}
export function createPending({ account, backend, action, args, summary = {} }) {
  return withLock('pending', () => {
    const data = cleanPending(readStateJson(pendingFile) || { items: {} })
    const id = randomUUID()
    const item = {
      id, account, backend, action,
      chat: cleanText(summary.chat, 80),
      preview: cleanText(summary.preview, 160),
      fileSig: cleanText(summary.fileSig, 80),
      hash: hashArgs(args),
      createdAt: Date.now(),
      expiresAt: Date.now() + PENDING_TTL,
      approved: false,
    }
    data.items[id] = item
    writeJson(pendingFile, data)
    return item
  })
}
export function approvePending(id, activeAccount) {
  return withLock('pending', () => {
    const data = cleanPending(readStateJson(pendingFile) || { items: {} })
    const item = data.items[id]
    if (!item) return false
    if (activeAccount !== undefined && item.account !== activeAccount) return false
    item.approved = true
    item.approvedAt = Date.now()
    writeJson(pendingFile, data)
    return true
  })
}
export function rejectPending(id, activeAccount) {
  return withLock('pending', () => {
    const data = cleanPending(readStateJson(pendingFile) || { items: {} })
    const item = data.items[id]
    if (!item) return false
    if (activeAccount !== undefined && item.account !== activeAccount) return false
    delete data.items[id]
    writeJson(pendingFile, data)
    return true
  })
}
export function consumePending(id, { account, backend, action, args, activeAccount, fileSig }) {
  return withLock('pending', () => {
    const data = cleanPending(readStateJson(pendingFile) || { items: {} })
    const item = data.items[id]
    if (!item) return { ok: false, error: '确认请求不存在或已过期，请重新发起' }
    if (item.account !== account || item.backend !== backend || item.action !== action) {
      return { ok: false, error: '确认请求与当前操作不匹配' }
    }
    if (activeAccount !== undefined && item.account !== activeAccount) {
      return { ok: false, error: '请切换回发起确认的账号' }
    }
    if (item.fileSig && item.fileSig !== (fileSig || '')) {
      return { ok: false, error: '待发送文件已变化，请重新发起确认' }
    }
    if (item.hash !== hashArgs(args)) return { ok: false, error: '待发送内容已变化，请重新发起确认' }
    if (!item.approved) {
      return { ok: false, confirmation_required: true, confirmation_id: id, message: '等待你在 Telegram 多账号面板批准本次发送' }
    }
    delete data.items[id]
    writeJson(pendingFile, data)
    return { ok: true }
  })
}

export function appendAudit({ account, backend, action, ok, outcome, error }) {
  try {
    ensureDir()
    const entry = {
      at: Date.now(), account, backend, action,
      ok: ok !== false,
      ...(outcome ? { outcome } : {}),
      ...(error ? { error: String(error).slice(0, 80) } : {}),
    }
    fs.appendFileSync(auditFile, JSON.stringify(entry) + '\n', { mode: 0o600 })
    if (fs.statSync(auditFile).size > AUDIT_MAX) {
      const lines = fs.readFileSync(auditFile, 'utf8').split('\n').filter(Boolean).slice(-1000)
      fs.writeFileSync(auditFile, lines.join('\n') + (lines.length ? '\n' : ''), { mode: 0o600 })
    }
  } catch { /* audit must never break a Telegram operation */ }
}
export function readAudit(limit = 8) {
  try {
    const lines = fs.readFileSync(auditFile, 'utf8').split('\n').filter(Boolean).slice(-Math.max(1, limit))
    return lines.map(line => {
      try {
        const entry = JSON.parse(line)
        return {
          ...entry,
          time: new Date(entry.at).toLocaleTimeString('zh-CN', { hour12: false, hour: '2-digit', minute: '2-digit' }),
        }
      } catch { return null }
    }).filter(Boolean).reverse()
  } catch { return [] }
}

function cleanLedger(data) {
  const items = data && typeof data.items === 'object' && data.items ? data.items : {}
  const now = Date.now()
  for (const [key, item] of Object.entries(items)) {
    if (!item || !Number.isFinite(item.at) || now - item.at > LEDGER_TTL) delete items[key]
  }
  return { items }
}
function ledgerOf(data) {
  return data && typeof data.items === 'object' && data.items ? data.items : {}
}
function evaluateLedger(item, account, backend, hash) {
  if (!item) return null
  if (item.account !== account || item.backend !== backend) return { ok: false, error: 'idempotency_key 已用于其他账号或类型' }
  if (item.hash !== hash) return { ok: false, error: 'idempotency_key 与本次发送内容不匹配' }
  if (item.status === 'sent') {
    return { ok: true, duplicate: true, action: 'send', outcome: 'sent', ...(item.result || {}) }
  }
  if (item.status === 'unknown' || item.status === 'sending') {
    return { ok: false, outcome: 'unknown', retryable: false, error: '该发送请求上次结果未确认，请手动核实，不要重发' }
  }
  // A known failed/not-sent attempt may be retried with the same key.
  return null
}
export function checkSendLedger(account, backend, key, hash) {
  const data = cleanLedger(readStateJson(ledgerFile) || { items: {} })
  return evaluateLedger(ledgerOf(data)[key], account, backend, hash)
}
export function reserveSend(account, backend, key, hash) {
  return withLock('ledger', () => {
    const data = cleanLedger(readStateJson(ledgerFile) || { items: {} })
    const items = ledgerOf(data)
    const prior = evaluateLedger(items[key], account, backend, hash)
    if (prior) return prior
    items[key] = { account, backend, hash, at: Date.now(), status: 'sending' }
    writeJson(ledgerFile, { items })
    return { ok: true, reserved: true }
  })
}
export function settleSend(account, backend, key, hash, record) {
  return withLock('ledger', () => {
    const data = cleanLedger(readStateJson(ledgerFile) || { items: {} })
    const items = ledgerOf(data)
    const item = items[key]
    if (!item || item.account !== account || item.backend !== backend || item.hash !== hash) {
      throw new Error('发送幂等记录已变化')
    }
    items[key] = { ...item, ...record, at: Date.now() }
    writeJson(ledgerFile, { items })
  })
}
export function recordSendLedger(account, backend, key, hash, record) {
  if (!key) return
  return withLock('ledger', () => {
    const data = cleanLedger(readStateJson(ledgerFile) || { items: {} })
    const items = ledgerOf(data)
    items[key] = { account, backend, hash, at: Date.now(), ...record }
    writeJson(ledgerFile, { items })
  })
}
