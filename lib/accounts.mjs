// SPDX-FileCopyrightText: 2026 zllsyyds
// SPDX-License-Identifier: GPL-3.0-only
import fs from 'node:fs'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import { setTimeout as delay } from 'node:timers/promises'
import { BASE } from '../server/runtime.mjs'

const file = path.join(BASE, 'tg-web-accounts.json')
const lock = `${file}.lock`
// SQLite appends the journal/WAL suffix to the complete session filename.
export const API_FILE_SUFFIXES = Object.freeze(['.session', '.session-journal', '.session-wal', '.session-shm', '.api.json'])
function pidAlive(pid) {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false
  try { process.kill(pid, 0); return true } catch { return false }
}
function lockPid() {
  try {
    const raw = fs.readFileSync(path.join(lock, 'pid'), 'utf8').trim()
    if (!/^\d+$/.test(raw)) return 0
    const pid = Number(raw)
    return Number.isSafeInteger(pid) && pid > 0 ? pid : 0
  } catch { return 0 }
}
function clearStaleLock() {
  let stat
  try { stat = fs.statSync(lock) } catch { return false }
  if (Date.now() - stat.mtimeMs <= 1000) return false
  const pid = lockPid()
  if (pid && pidAlive(pid)) return false
  // Re-check before removal: a new owner may have written its pid or re-created the directory.
  try {
    const again = fs.statSync(lock)
    if (again.mtimeMs !== stat.mtimeMs) return false
    const currentPid = lockPid()
    if (currentPid !== pid || (currentPid && pidAlive(currentPid))) return false
    fs.rmSync(lock, { recursive: true, force: true })
    return true
  } catch { return false }
}
export const isTempAccount = n => n === 'login' || n === 'api-login' || n?.startsWith('login-')
export const accountBackend = info => info?.backend || 'web'
export function normalizeAccount(value) {
  const n = String(value ?? '').trim()
  if (!/^[\p{L}\p{N}_-]{1,40}$/u.test(n) || Object.hasOwn(Object.prototype,n)) throw new Error('账号标识无效')
  return n
}
export function activeAccountOf(map) {
  return [map.activeAccount, map.lastAccount, ...Object.keys(map.accounts)]
    .find(n => typeof n === 'string' && !isTempAccount(n) && Object.hasOwn(map.accounts,n) && !map.accounts[n].temp) || ''
}
export function readPortMap() {
  let raw
  try { raw = fs.readFileSync(file,'utf8') } catch (e) {
    if (e.code === 'ENOENT') return { accounts: {}, enabled: true }
    throw new Error('账号列表读取失败，未改动数据')
  }
  try {
    const map = JSON.parse(raw)
    if (!map.accounts || typeof map.accounts !== 'object' || Array.isArray(map.accounts)) throw Error()
    for (const info of Object.values(map.accounts)) {
      if (!info || typeof info !== 'object' || Array.isArray(info) || !['api','bot','web'].includes(accountBackend(info))) throw Error()
    }
    return map
  } catch { throw new Error('账号列表异常，请检查数据后重试，未覆盖原文件') }
}
export async function mutateMap(change) {
  fs.mkdirSync(BASE,{recursive:true,mode:0o700})
  const end = Date.now()+2000
  while (true) {
    try { fs.mkdirSync(lock,{mode:0o700}) } catch (e) {
      if (e.code !== 'EEXIST') throw e
      if (Date.now() >= end) throw new Error('账号列表正在使用或不可写，请稍后再试')
      if (clearStaleLock()) continue
      await delay(50)
      continue
    }
    try {
      fs.writeFileSync(path.join(lock,'pid'),String(process.pid),{mode:0o600})
    } catch (e) {
      try { fs.rmSync(lock,{recursive:true,force:true}) } catch {}
      throw e
    }
    break
  }
  const temp = `${file}.${randomUUID()}.tmp`
  const undo = []
  try {
    const map = readPortMap()
    const result = change(map, fn => undo.push(fn))
    try {
      fs.writeFileSync(temp,JSON.stringify(map,null,2),{flag:'wx',mode:0o600})
      fs.renameSync(temp,file)
    } catch { throw new Error('账号列表保存失败，请检查存储权限或空间') }
    return result
  } catch (e) {
    for (const restore of undo.reverse()) {
      try { restore() } catch {}
    }
    throw e
  } finally {
    try { fs.unlinkSync(temp) } catch {}
    // The lock directory contains a pid file, so non-recursive rmdir would fail.
    try { fs.rmSync(lock, { recursive: true, force: true }) } catch {}
  }
}
export function getAccount(map,value,backend) {
  if (map.enabled === false) throw new Error('插件已停用')
  const n = normalizeAccount(value)
  if (isTempAccount(n) || !Object.hasOwn(map.accounts,n) || map.accounts[n].temp) throw new Error('账号不存在，请先添加账号')
  const info = map.accounts[n]
  if (backend && accountBackend(info) !== backend) throw new Error('账号类型不匹配')
  return info
}
export function uniqueName(map,value,exists) {
  let root = String(value || '').trim().replace(/\s+/gu,'_').replace(/[^\p{L}\p{N}_-]/gu,'')
  root = Array.from(root).slice(0,40).join('')
  if (!root || isTempAccount(root) || Object.hasOwn(Object.prototype,root)) root = 'telegram'
  let n = root
  for (let i=2; Object.hasOwn(map.accounts,n) || exists(n); i++) {
    const end = `-${i}`
    n = Array.from(root).slice(0,40-end.length).join('') + end
  }
  return n
}
