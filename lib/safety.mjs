// SPDX-FileCopyrightText: 2026 zllsyyds
// SPDX-License-Identifier: GPL-3.0-only
// Local safety state for the Telegram plugin. No credentials or message bodies
// are written to the audit log; pending confirmations are short-lived and 0600.
import fs from 'node:fs'
import path from 'node:path'
import { createHash, createHmac, randomBytes, randomUUID } from 'node:crypto'
import { setTimeout as delay } from 'node:timers/promises'
import { BASE } from '../server/runtime.mjs'
import { mutateMap, getAccount } from './accounts.mjs'

const pendingFile = path.join(BASE, 'tg-pending-confirm.json')
const auditFile = path.join(BASE, 'tg-audit.jsonl')
const detailedFile = path.join(BASE, 'tg-detailed.jsonl')
const ledgerFile = path.join(BASE, 'tg-send-ledger.json')
const PENDING_TTL = 180000
const LEDGER_TTL = 24 * 60 * 60 * 1000
const AUDIT_MAX = 2 * 1024 * 1024
const DETAILED_MAX = 4 * 1024 * 1024
const DETAILED_KEEP = 2000
// Panel approval must come from the running host process. A command spawned by
// an assistant in another process gets a different secret and cannot forge the
// approval signature by writing the pending file or importing this module.
const APPROVAL_SECRET = randomBytes(32)

function approvalSignature(item) {
  return createHmac('sha256', APPROVAL_SECRET)
    .update([item.id, item.account, item.backend, item.action, item.hash, item.expiresAt, item.approvedAt ?? ''].join('\n'))
    .digest('hex')
}

export function isPendingApproved(item) {
  return item?.approved === true && typeof item.approvalSig === 'string' &&
    item.approvalSig === approvalSignature(item)
}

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
function cleanLog(value, max = 500) {
  const text = String(value ?? '')
    .replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\u202a-\u202e\u2066-\u2069]/gu, ' ')
    .replace(/\b\d{4,}:[A-Za-z0-9_-]{20,}\b/g, '[token]')
    .replace(/\bBearer\s+[A-Za-z0-9._~-]+/gi, 'Bearer [redacted]')
    // Helpers can return JSON or a Python dict. Consume the entire quoted
    // value, including whitespace and escaped quotes, before truncating.
    .replace(/((?:api_?hash|api_?id|token|password|passwd|secret|session|auth_?key|phone|code)["']?\s*[=:]\s*)(?:"(?:\\.|[^"\\])*(?:"|$)|'(?:\\.|[^'\\])*(?:'|$)|[^\s,;]+)/gi, '$1[redacted]')
    .replace(/\+\d{6,}\b/g, '[phone]')
  const chars = Array.from(text.trim())
  return chars.length > max ? chars.slice(0, max - 1).join('') + '…' : chars.join('')
}
export function appendDetailedLog(entry = {}) {
  try {
    ensureDir()
    const out = { at: Date.now() }
    for (const [key, value] of Object.entries(entry)) {
      if (value === undefined || value === null || value === '') continue
      if (key === 'ok') out.ok = value !== false
      else if (key === 'durationMs') out.durationMs = Math.max(0, Math.round(Number(value) || 0))
      else if (key === 'stderr') out.stderr = cleanLog(value, 2000)
      else if (key === 'error' || key === 'message') out[key] = cleanLog(value, 500)
      else if (key === 'target' || key === 'result') out[key] = cleanLog(value, 300)
      else if (key === 'policy' && value && typeof value === 'object') {
        out.policy = {
          readOnly: value.readOnly === true,
          confirmSend: value.confirmSend === true,
          confirmManage: value.confirmManage === true,
          noManage: value.noManage === true,
        }
      } else out[key] = cleanLog(value, 160)
    }
    fs.appendFileSync(detailedFile, JSON.stringify(out) + '\n', { mode: 0o600 })
    if (fs.statSync(detailedFile).size > DETAILED_MAX) {
      const lines = fs.readFileSync(detailedFile, 'utf8').split('\n').filter(Boolean).slice(-DETAILED_KEEP)
      while (lines.length && Buffer.byteLength(lines.join('\n') + '\n', 'utf8') > DETAILED_MAX) lines.shift()
      fs.writeFileSync(detailedFile, lines.join('\n') + (lines.length ? '\n' : ''), { mode: 0o600 })
    }
  } catch { /* detailed logging must never break Telegram operations */ }
}
export function readDetailedLogText() {
  try { return fs.readFileSync(detailedFile, 'utf8') } catch { return '' }
}
function pidAlive(pid) {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false
  try { process.kill(pid, 0); return true } catch { return false }
}
function sleepSync(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms)
}
function readLockPid(lock) {
  try {
    const raw = fs.readFileSync(path.join(lock, 'pid'), 'utf8').trim()
    if (!/^\d+$/.test(raw)) return 0
    const pid = Number(raw)
    return Number.isSafeInteger(pid) && pid > 0 ? pid : 0
  } catch { return 0 }
}
function clearStaleLock(lock) {
  let stat
  try { stat = fs.statSync(lock) } catch { return false }
  if (Date.now() - stat.mtimeMs <= 1000) return false
  const pid = readLockPid(lock)
  if (pid && pidAlive(pid)) return false
  // Re-check before removal: the owner may have written its pid or re-created the directory.
  try {
    const again = fs.statSync(lock)
    if (again.mtimeMs !== stat.mtimeMs) return false
    const currentPid = readLockPid(lock)
    if (currentPid !== pid || (currentPid && pidAlive(currentPid))) return false
    fs.rmSync(lock, { recursive: true, force: true })
    return true
  } catch { return false }
}
function acquireDirLock(lock) {
  ensureDir()
  fs.mkdirSync(lock, { mode: 0o700 })
  try {
    fs.writeFileSync(path.join(lock, 'pid'), String(process.pid), { mode: 0o600 })
  } catch (e) {
    try { fs.rmSync(lock, { recursive: true, force: true }) } catch {}
    throw e
  }
}
function withLock(name, fn) {
  const lock = path.join(BASE, `tg-${name}.lock`)
  const end = Date.now() + 2000
  while (true) {
    try { acquireDirLock(lock); break } catch (e) {
      if (e.code !== 'EEXIST') throw e
      if (Date.now() >= end) throw new Error('本地安全状态正忙，请稍后再试')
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
      if (e.code !== 'EEXIST') throw e
      if (Date.now() >= end) throw new Error('该账号正在执行其他操作，请稍后再试')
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
  delete copy.allowComposer
  return createHash('sha256').update(JSON.stringify(sortValue(copy))).digest('hex')
}

export function policyOf(info) {
  const policy = info?.policy && typeof info.policy === 'object' ? info.policy : {}
  return {
    readOnly: policy.readOnly === true,
    confirmSend: policy.confirmSend === true,
    confirmManage: policy.confirmManage === true,
    noManage: policy.noManage === true,
    defaultChat: typeof info?.default_chat === 'string' ? info.default_chat : '',
  }
}

export function parseQuietHours(value) {
  const m = /^([01]\d|2[0-3]):([0-5]\d)-([01]\d|2[0-3]):([0-5]\d)$/.exec(String(value ?? '').trim())
  if (!m) return null
  const start = Number(m[1]) * 60 + Number(m[2])
  const end = Number(m[3]) * 60 + Number(m[4])
  if (start === end) return null
  return { start, end, text: `${m[1]}:${m[2]}-${m[3]}:${m[4]}` }
}

export const MAX_SEND_QUOTA = 10000
export function sendLimitsOf(info) {
  const p = info?.policy && typeof info.policy === 'object' ? info.policy : {}
  const int = (value, max) => {
    const n = Number(value)
    return Number.isInteger(n) && n >= 0 && n <= max ? n : 0
  }
  const quiet = parseQuietHours(p.quietHours)
  return {
    maxPerHour: int(p.maxPerHour, MAX_SEND_QUOTA),
    maxPerDay: int(p.maxPerDay, MAX_SEND_QUOTA),
    minIntervalSec: int(p.minIntervalSec, 86400),
    quietHours: quiet ? quiet.text : '',
  }
}

const rateFile = path.join(BASE, 'tg-rate-limit.json')
function readRateState() {
  const state = readJson(rateFile, { accounts: {} })
  if (!state || typeof state !== 'object' || !state.accounts || typeof state.accounts !== 'object' || Array.isArray(state.accounts)) {
    return { accounts: {} }
  }
  return state
}

function rateWindow(account, now) {
  const raw = readRateState().accounts[account]
  const times = (Array.isArray(raw) ? raw : []).filter(t => Number.isFinite(t) && t <= now).sort((a, b) => a - b)
  const day = new Date(now)
  day.setHours(0, 0, 0, 0)
  const dayStart = day.getTime()
  return {
    times,
    // At exactly retryAt the oldest send no longer consumes a slot.
    inHour: times.filter(t => t > now - 3600000),
    dayCount: times.filter(t => t >= dayStart).length,
  }
}

export function checkSendRate(account, limits, now = Date.now()) {
  return rateStatus(rateWindow(account, now), limits, now)
}

function rateStatus({times, inHour, dayCount}, limits, now) {
  const { maxPerHour = 0, maxPerDay = 0, minIntervalSec = 0, quietHours = '' } = limits || {}
  const failures = []
  const last = times.length ? times[times.length - 1] : 0
  if (minIntervalSec > 0 && last && now - last < minIntervalSec * 1000) {
    failures.push({ reason: 'interval', retryAt: last + minIntervalSec * 1000 })
  }
  if (maxPerHour > 0 && inHour.length >= maxPerHour) {
    failures.push({ reason: 'hourly', retryAt: inHour[inHour.length - maxPerHour] + 3600000 })
  }
  if (maxPerDay > 0 && dayCount >= maxPerDay) {
    const next = new Date(now)
    next.setHours(24, 0, 0, 0)
    failures.push({ reason: 'daily', retryAt: next.getTime() })
  }
  if (quietHours) {
    const quiet = parseQuietHours(quietHours)
    if (quiet) {
      const d = new Date(now)
      const minute = d.getHours() * 60 + d.getMinutes()
      const active = quiet.start < quiet.end
        ? minute >= quiet.start && minute < quiet.end
        : minute >= quiet.start || minute < quiet.end
      if (active) {
        const end = new Date(d)
        end.setHours(Math.floor(quiet.end / 60), quiet.end % 60, 0, 0)
        if (quiet.start > quiet.end && minute >= quiet.start) end.setDate(end.getDate() + 1)
        let retryAt = end.getTime()
        if (retryAt <= now) {
          end.setDate(end.getDate() + 1)
          retryAt = end.getTime()
        }
        failures.push({ reason: 'quiet', retryAt })
      }
    }
  }
  if (!failures.length) return { ok: true }
  failures.sort((a, b) => b.retryAt - a.retryAt)
  return { ok: false, ...failures[0] }
}

export function recordSendRate(account, now = Date.now()) {
  try {
    withLock('rate', () => {
      const state = readRateState()
      if (!state.accounts || typeof state.accounts !== 'object' || Array.isArray(state.accounts)) state.accounts = {}
      const times = Array.isArray(state.accounts[account]) ? state.accounts[account] : []
      times.push(now)
      const cutoff = now - 7 * 24 * 60 * 60 * 1000
      state.accounts[account] = times
        .filter(t => Number.isFinite(t) && t >= cutoff)
        .sort((a, b) => a - b)
        .slice(-MAX_SEND_QUOTA)
      writeJson(rateFile, state)
    })
    return true
  } catch {
    return false
  }
}

export function sendRateUsage(account, limits, now = Date.now()) {
  const window = rateWindow(account, now)
  const status = rateStatus(window, limits, now)
  return {
    hourCount: window.inHour.length,
    dayCount: window.dayCount,
    retryAt: status.ok ? 0 : status.retryAt,
    reason: status.ok ? '' : status.reason,
  }
}

export function clearPending() {
  return withLock('pending', () => {
    writeJson(pendingFile, { items: {} })
    return true
  })
}

const MUTATING = {
  web: new Set(['send', 'click', 'type', 'press']),
  api: new Set(['send', 'edit', 'delete', 'pin', 'unpin', 'forward', 'promote', 'demote', 'mute', 'ban', 'unban', 'kick', 'leave', 'react', 'logout']),
  bot: new Set(['send', 'react', 'ban_chat_member', 'unban_chat_member', 'leave']),
}
export function isMutating(backend, action, args) {
  if (backend === 'bot' && action === 'get_updates' && args && args.offset !== undefined && args.offset !== null) return true
  return MUTATING[backend]?.has(action) === true
}

const MANAGING = {
  web: new Set(['click', 'type', 'press']),
  api: new Set(['edit', 'delete', 'pin', 'unpin', 'forward', 'promote', 'demote', 'mute', 'ban', 'unban', 'kick', 'leave', 'logout']),
  bot: new Set(['ban_chat_member', 'unban_chat_member', 'leave']),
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
  if (guard?.reason === 'rate') {
    const until = Number(guard.until)
    if (Number.isFinite(until) && until > Date.now()) {
      const d = new Date(until)
      const pad = n => String(n).padStart(2, '0')
      return `发送频率限制，已自动暂停至 ${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`
    }
    return '发送频率限制，已自动暂停'
  }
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
  let changed = false
  for (const [id, item] of Object.entries(items)) {
    if (!item || !Number.isFinite(item.expiresAt) || item.expiresAt <= now) {
      delete items[id]
      changed = true
    }
  }
  return { items, changed }
}
export function readPending() {
  let cleaned = cleanPending(readJson(pendingFile, { items: {} }))
  if (cleaned.changed) {
    try {
      cleaned = withLock('pending', () => {
        const current = cleanPending(readStateJson(pendingFile) || { items: {} })
        if (current.changed) writeJson(pendingFile, { items: current.items })
        return { items: current.items, changed: current.changed }
      })
    } catch { /* Reading must stay usable while the lock is busy; keep the in-memory cleanup. */ }
  }
  return Object.values(cleaned.items)
    .sort((a, b) => (a.createdAt || 0) - (b.createdAt || 0))
}
export function pendingForAccount(account) {
  return readPending().filter(item => item.account === account)
}
export function createPending({ account, backend, action, args, summary = {} }) {
  return withLock('pending', () => {
    const data = cleanPending(readStateJson(pendingFile) || { items: {} })
    const hash = hashArgs(args)
    const existing = Object.values(data.items).find(item =>
      item && item.account === account && item.backend === backend && item.action === action && item.hash === hash)
    if (existing) return existing
    if (Object.values(data.items).filter(item => item && item.account === account && !item.approved).length >= 3) {
      throw new Error('待确认发送过多，请先处理')
    }
    const id = randomUUID()
    let storedArgs = {}
    try {
      const copy = JSON.parse(JSON.stringify(args))
      if (copy && typeof copy === 'object' && !Array.isArray(copy)) {
        delete copy.confirm_id
        storedArgs = copy
      }
    } catch {}
    const item = {
      id, account, backend, action,
      args: storedArgs,
      chat: cleanText(summary.chat, 80),
      preview: cleanText(summary.preview, 160),
      fileSig: cleanText(summary.fileSig, 80),
      identity: cleanText(summary.identity, 200),
      fileSha256: cleanText(summary.fileSha256, 64),
      hash,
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
    if (isPendingApproved(item)) return false
    item.approved = true
    item.approvedAt = Date.now()
    item.approvalSig = approvalSignature(item)
    writeJson(pendingFile, data)
    return true
  })
}

export function revokeApproval(id) {
  return withLock('pending', () => {
    const data = cleanPending(readStateJson(pendingFile) || { items: {} })
    const item = data.items[id]
    if (!item) return false
    delete item.approved
    delete item.approvedAt
    delete item.approvalSig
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
export function consumePending(id, { account, backend, action, args, activeAccount, fileSig, identity, fileSha256 }) {
  return withLock('pending', () => {
    const data = cleanPending(readStateJson(pendingFile) || { items: {} })
    const item = data.items[id]
    if (!item) return { ok: false, error: '确认请求不存在或已过期，请重新发起' }
    if (item.account !== account || item.backend !== backend || item.action !== action) {
      return { ok: false, error: '确认请求与当前操作不匹配' }
    }
    if (item.identity && item.identity !== (identity || '')) {
      return { ok: false, error: '账号身份已变化，请重新发起确认' }
    }
    if (item.fileSig && item.fileSig !== (fileSig || '')) {
      return { ok: false, error: '待发送文件已变化，请重新发起确认' }
    }
    if (item.fileSha256 && item.fileSha256 !== (fileSha256 || '')) {
      return { ok: false, error: '待发送文件内容已变化，请重新发起确认' }
    }
    if (item.hash !== hashArgs(args)) return { ok: false, error: '待发送内容已变化，请重新发起确认' }
    if (!isPendingApproved(item)) {
      return { ok: false, confirmation_required: true, confirmation_id: id, message: '等待你在 Telegram 多账号面板批准本次发送' }
    }
    delete data.items[id]
    writeJson(pendingFile, data)
    return { ok: true, fileSha256: item.fileSha256 || '' }
  })
}

export function appendAudit({ account, backend, action, ok, outcome, error, target, result }) {
  try {
    ensureDir()
    const entry = {
      at: Date.now(), account, backend, action,
      ok: ok !== false,
      ...(outcome ? { outcome } : {}),
      ...(error ? { error: String(error).slice(0, 80) } : {}),
      ...(target ? { target: cleanText(target, 160) } : {}),
      ...(result ? { result: cleanText(result, 80) } : {}),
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
  const raw = data && typeof data.items === 'object' && data.items ? data.items : {}
  // A null-prototype map keeps keys such as __proto__ / constructor as ordinary data.
  const items = Object.create(null)
  for (const [key, item] of Object.entries(raw)) items[key] = item
  return items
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
