// SPDX-FileCopyrightText: 2026 zllsyyds
// SPDX-License-Identifier: GPL-3.0-only
// Encrypted account backup for moving accounts between installs.
// The archive contains account metadata, web profiles, API sessions and bot
// tokens. Everything is compressed and encrypted with AES-256-GCM; the
// passphrase is never stored.
import fs from 'node:fs'
import path from 'node:path'
import { createCipheriv, createDecipheriv, randomBytes, randomUUID, scrypt } from 'node:crypto'
import { promisify } from 'node:util'
import { gzip, createGunzip } from 'node:zlib'
import { BASE } from '../server/runtime.mjs'
import { readPortMap, mutateMap, normalizeAccount, isTempAccount, accountBackend, API_FILE_SUFFIXES } from './accounts.mjs'

const gzipAsync = promisify(gzip)
const FORMAT = 'dsh-go-telegram-backup'
const VERSION = 1
const SCRYPT = { N: 32768, r: 8, p: 1 }
const MAX_FILE_BYTES = 100 * 1024 * 1024
const MAX_TOTAL_BYTES = 300 * 1024 * 1024
const MAX_DECOMPRESSED_BYTES = 200 * 1024 * 1024
const TRANSIENT = ['instance', 'port', 'pid', 'pidStart', 'url', 'ready', 'temp', 'logging_in']
const SKIP_DIRS = new Set([
  'Cache', 'Code Cache', 'GPUCache', 'DawnCache', 'DawnGraphiteCache', 'DawnWebGPUCache',
  'ShaderCache', 'GrShaderCache', 'Crashpad', 'Shared Dictionary', 'blob_storage', 'CacheStorage',
  'Service Worker',
])

function backupRoots() {
  const roots = [path.resolve('/sdcard/Download/DSH-Go'), path.join(BASE, 'tg-backups')]
  if (process.env.DSH_TG_BACKUP_DIR) roots.push(path.resolve(process.env.DSH_TG_BACKUP_DIR))
  for (const item of String(process.env.DSH_TG_BACKUP_DIRS || '').split(path.delimiter).filter(Boolean)) {
    roots.push(path.resolve(item))
  }
  return [...new Set(roots)]
}

function defaultBackupDir() {
  return process.env.DSH_TG_BACKUP_DIR
    ? path.resolve(process.env.DSH_TG_BACKUP_DIR)
    : path.resolve('/sdcard/Download/DSH-Go')
}

const STATUS_FILE = path.join(BASE, 'tg-backup-status.json')

function backupMeta(full) {
  let fd
  try {
    const buffer = Buffer.alloc(8192)
    fd = fs.openSync(full, 'r')
    const length = fs.readSync(fd, buffer, 0, buffer.length, 0)
    const text = buffer.toString('utf8', 0, length)
    const createdAt = /"createdAt"\s*:\s*"([^"]+)"/.exec(text)?.[1] || ''
    const count = /"accountCount"\s*:\s*(\d+)/.exec(text)?.[1]
    return { createdAt, accounts: count ? Number(count) : 0 }
  } catch {
    return { createdAt: '', accounts: 0 }
  } finally {
    if (fd !== undefined) try { fs.closeSync(fd) } catch {}
  }
}

function scanLatestBackup() {
  let best = null
  for (const root of backupRoots()) {
    let entries
    try { entries = fs.readdirSync(root, { withFileTypes: true }) } catch { continue }
    for (const entry of entries) {
      if (!entry.isFile() || !/^telegram-backup-\d{8}-\d{6}(?:-\d+)?\.json$/.test(entry.name)) continue
      const full = path.join(root, entry.name)
      let stat
      try { stat = fs.statSync(full) } catch { continue }
      if (!stat.isFile()) continue
      const meta = backupMeta(full)
      const time = Date.parse(meta.createdAt) || stat.mtimeMs
      if (!best || time > best.time) {
        best = {
          path: full,
          createdAt: meta.createdAt,
          bytes: stat.size,
          accounts: meta.accounts,
          files: 0,
          exists: true,
          time,
        }
      }
    }
  }
  if (best) delete best.time
  return best
}

export function readBackupStatus() {
  try {
    const raw = JSON.parse(fs.readFileSync(STATUS_FILE, 'utf8'))
    if (raw && typeof raw.path === 'string') {
      return {
        path: raw.path,
        createdAt: typeof raw.createdAt === 'string' ? raw.createdAt : '',
        bytes: Number.isFinite(Number(raw.bytes)) ? Number(raw.bytes) : 0,
        accounts: Number.isFinite(Number(raw.accounts)) ? Number(raw.accounts) : 0,
        files: Number.isFinite(Number(raw.files)) ? Number(raw.files) : 0,
        exists: fs.existsSync(raw.path),
      }
    }
  } catch {}
  return scanLatestBackup()
}

function writeBackupStatus(value) {
  try {
    fs.mkdirSync(BASE, { recursive: true, mode: 0o700 })
    const tmp = `${STATUS_FILE}.${process.pid}.${randomUUID()}.tmp`
    fs.writeFileSync(tmp, JSON.stringify(value, null, 2), { mode: 0o600 })
    fs.renameSync(tmp, STATUS_FILE)
  } catch {}
}

function stamp(now) {
  const date = now ? new Date(now) : new Date()
  const pad = value => String(value).padStart(2, '0')
  return `${date.getFullYear()}${pad(date.getMonth() + 1)}${pad(date.getDate())}-${pad(date.getHours())}${pad(date.getMinutes())}${pad(date.getSeconds())}`
}

const scryptAsync = promisify(scrypt)
function deriveKey(passphrase, salt, N, r, p) {
  return scryptAsync(Buffer.from(passphrase, 'utf8'), salt, 32, {
    N, r, p, maxmem: 128 * 1024 * 1024,
  })
}
async function gunzipWithLimit(buffer, limit) {
  // Streaming gunzip with a hard output cap so a crafted archive cannot expand into memory.
  return new Promise((resolve, reject) => {
    const stream = createGunzip()
    let received = 0
    const chunks = []
    stream.on('data', chunk => {
      received += chunk.length
      if (received > limit) {
        stream.destroy(new Error('备份内容解压后过大'))
        return
      }
      chunks.push(chunk)
    })
    stream.on('error', reject)
    stream.on('end', () => resolve(Buffer.concat(chunks)))
    stream.end(buffer)
  })
}
function assertBackupDirectory(directory) {
  const roots = backupRoots()
  for (const root of roots) {
    if (directory !== root && !directory.startsWith(`${root}${path.sep}`)) continue
    if (!fs.existsSync(root)) return
    let probe = directory
    while (probe && !fs.existsSync(probe) && path.dirname(probe) !== probe) probe = path.dirname(probe)
    let probeReal
    try { probeReal = fs.realpathSync(probe) } catch { throw Error('备份目录不存在') }
    let rootReal
    try { rootReal = fs.realpathSync(root) } catch { rootReal = path.resolve(root) }
    if (probeReal === rootReal || probeReal.startsWith(`${rootReal}${path.sep}`)) return
  }
  throw Error('备份目录必须位于 /sdcard/Download/DSH-Go 或插件备份目录内')
}

async function addFile(list, rel, full, state) {
  let stat
  try { stat = await fs.promises.lstat(full) } catch (e) { if (e.code === 'ENOENT') return; throw e }
  if (!stat.isFile()) return
  if (stat.size > MAX_FILE_BYTES) throw Error('单个账号文件过大，无法备份')
  state.total += stat.size
  if (4 * Math.ceil(state.total / 3) > MAX_DECOMPRESSED_BYTES) throw Error('账号数据过大，无法备份')
  const data = await fs.promises.readFile(full)
  list.push({ path: rel, data: data.toString('base64') })
}

async function walk(dir, relBase, list, state) {
  let entries
  try { entries = await fs.promises.readdir(dir, { withFileTypes: true }) } catch (e) {
    if (e.code === 'ENOENT') return
    throw e
  }
  for (const entry of entries) {
    if (entry.isSymbolicLink()) continue
    const full = path.join(dir, entry.name)
    const rel = `${relBase}/${entry.name}`
    if (entry.isDirectory()) {
      if (SKIP_DIRS.has(entry.name)) continue
      await walk(full, rel, list, state)
    } else if (entry.isFile()) {
      await addFile(list, rel, full, state)
    }
  }
}

// Inspect only local files. A positive result cannot prove a Telegram session is still valid.
function apiPair(value) {
  const id = Number(value?.api_id)
  const hash = typeof value?.api_hash === 'string' ? value.api_hash.trim() : ''
  return Number.isSafeInteger(id) && id > 0 && hash ? {api_id:id, api_hash:hash} : null
}

async function regular(file) {
  try {
    const stat = await fs.promises.lstat(file)
    return stat.isFile() && stat.size > 0
  } catch { return false }
}

async function readSetting(file) {
  try {
    const stat = await fs.promises.lstat(file)
    if (!stat.isFile() || stat.size > 1024 * 1024) return null
    return JSON.parse(await fs.promises.readFile(file,'utf8'))
  } catch { return null }
}

async function legacyPair(name) {
  // The Python helper uses the shared file only when no dedicated file exists.
  try { await fs.promises.lstat(path.join(BASE,'tg-api-accounts',name+'.api.json')); return null }
  catch (e) { if (e.code !== 'ENOENT') return null }
  return apiPair(await readSetting(path.join(BASE,'telegram_api.json')))
}

function problem(backend, credentials, session) {
  if (backend==='bot') return typeof credentials?.token==='string' && /^\d+:[\w-]+$/.test(credentials.token.trim()) ? '' : '缺少有效的机器人 Token'
  if (backend==='web') return session ? '' : '缺少网页账号资料'
  if (!session) return '缺少 API 会话'
  return apiPair(credentials) ? '' : '缺少有效的 API 凭据'
}

// Use the same exclusions as the exporter. A cache or an empty directory
// on its own cannot be restored as a working profile.
async function hasProfile(dir) {
  try {
    if (!(await fs.promises.lstat(dir)).isDirectory()) return false
    const entries=await fs.promises.readdir(dir,{withFileTypes:true})
    for (const entry of entries) {
      const child=path.join(dir,entry.name)
      if (entry.isFile() && await regular(child)) return true
      if (entry.isDirectory() && !SKIP_DIRS.has(entry.name) && await hasProfile(child)) return true
    }
  } catch { /* unreadable profiles are incomplete */ }
  return false
}

async function localProblem(name, backend, fallback) {
  if (backend==='web') return problem(backend,null,await hasProfile(path.join(BASE,'tg-web-accounts',name)))
  const dir=path.join(BASE,'tg-'+backend+'-accounts')
  if (backend==='bot') return problem(backend,await readSetting(path.join(dir,name+'.json')))
  const own=await readSetting(path.join(dir,name+'.api.json'))
  return problem(backend,own || (fallback && await legacyPair(name)),await regular(path.join(dir,name+'.session')))
}

export async function checkBackupAccounts(map=readPortMap()) {
  const issues=[]
  let total=0
  for (const [name,info] of Object.entries(map.accounts)) {
    if (isTempAccount(name) || info.temp || info.logging_in) continue
    total++
    let reason='账号标识无效'
    try {
      if (normalizeAccount(name)===name) reason=await localProblem(name,accountBackend(info),true)
    } catch { /* never expose filesystem or parser error details */ }
    if (reason) issues.push({account:name,reason})
  }
  return {total,issues}
}

// Always verify the actual archive contents; never substitute credentials from
// the destination device when reading a partial or older backup.
function archiveProblem(name,backend,files) {
  const dir='tg-'+backend+'-accounts/'+name
  const jsonFile=dir+(backend==='api'?'.api.json':'.json')
  let credentials=null, session=false
  for (const file of files) {
    if (backend==='web' && file.path.startsWith(dir+'/') && file.data) session=true
    if (backend==='api' && file.path===dir+'.session' && file.data) session=true
    if (backend!=='web' && file.path===jsonFile && file.data.length<=1400000) {
      try { credentials=JSON.parse(Buffer.from(file.data,'base64').toString('utf8')) } catch { /* invalid */ }
    }
  }
  return problem(backend,credentials,session)
}

async function buildPayload(map) {
  const accounts = {}
  const state = { total: 0 }
  for (const [name, info] of Object.entries(map.accounts || {})) {
    if (!name || isTempAccount(name) || !info || typeof info !== 'object' || info.temp || info.logging_in) continue
    let safe
    try { safe = normalizeAccount(name) } catch { continue }
    if (safe !== name) continue
    const backend = accountBackend(info)
    if (!['web', 'api', 'bot'].includes(backend)) continue
    const copy = { ...info }
    for (const key of TRANSIENT) delete copy[key]
    const files = []
    if (backend === 'web') {
      const dir = path.join(BASE, 'tg-web-accounts', name)
      if ((await fs.promises.lstat(dir).catch(() => null))?.isDirectory()) await walk(dir, `tg-web-accounts/${name}`, files, state)
    } else if (backend === 'api') {
      for (const suffix of API_FILE_SUFFIXES) {
        const rel = `tg-api-accounts/${name}${suffix}`
        await addFile(files, rel, path.join(BASE, rel), state)
      }
      const setting = 'tg-api-accounts/' + name + '.api.json'
      if (!files.some(file => file.path === setting)) {
        const pair = await legacyPair(name)
        if (pair) files.push({path:setting,data:Buffer.from(JSON.stringify(pair)).toString('base64')})
      }
    } else {
      const rel = `tg-bot-accounts/${name}.json`
      await addFile(files, rel, path.join(BASE, rel), state)
    }
    accounts[name] = { info: copy, files }
  }
  return {
    map: {
      enabled: map.enabled !== false,
      globalPause: map.globalPause === true,
      activeAccount: map.activeAccount && accounts[map.activeAccount] ? map.activeAccount : '',
      lastAccount: map.lastAccount && accounts[map.lastAccount] ? map.lastAccount : '',
    },
    accounts,
  }
}

export async function exportBackup(passphrase, options = {}) {
  if (typeof passphrase !== 'string' || Array.from(passphrase).length < 6) {
    throw Error('备份密码至少 6 个字符')
  }
  const map = readPortMap()
  const payload = await buildPayload(map)
  const accountNames = Object.keys(payload.accounts)
  const issues = []
  for (const [name, {info, files}] of Object.entries(payload.accounts)) {
    const reason = archiveProblem(name, accountBackend(info), files)
    if (reason) {
      info.logged_in = false
      issues.push({account:name, reason})
    }
  }
  if (!accountNames.length) throw Error('没有可导出的账号')
  const raw = Buffer.from(JSON.stringify(payload), 'utf8')
  // Reject a payload that the bounded importer could never restore.
  if (raw.length > MAX_DECOMPRESSED_BYTES) throw Error('账号数据过大，无法备份')
  const compressed = await gzipAsync(raw)
  const salt = randomBytes(16)
  const iv = randomBytes(12)
  const key = await deriveKey(passphrase, salt, SCRYPT.N, SCRYPT.r, SCRYPT.p)
  const cipher = createCipheriv('aes-256-gcm', key, iv)
  cipher.setAAD(Buffer.from(FORMAT))
  const ciphertext = Buffer.concat([cipher.update(compressed), cipher.final()])
  const envelope = {
    format: FORMAT,
    version: VERSION,
    createdAt: new Date().toISOString(),
    accountCount: accountNames.length,
    kdf: 'scrypt',
    N: SCRYPT.N, r: SCRYPT.r, p: SCRYPT.p,
    salt: salt.toString('base64'),
    iv: iv.toString('base64'),
    tag: cipher.getAuthTag().toString('base64'),
    ciphertext: ciphertext.toString('base64'),
  }
  const encoded = JSON.stringify(envelope)
  if (Buffer.byteLength(encoded) > MAX_TOTAL_BYTES) throw Error('备份文件过大')
  const directory = options.directory
    ? path.resolve(String(options.directory))
    : defaultBackupDir()
  assertBackupDirectory(directory)
  await fs.promises.mkdir(directory, { recursive: true, mode: 0o700 })
  const baseName = `telegram-backup-${stamp(options.now)}`
  let out = path.join(directory, `${baseName}.json`)
  let counter = 1
  while (true) {
    try {
      await fs.promises.writeFile(out, encoded, { flag: 'wx', mode: 0o600 })
      break
    } catch (e) {
      if (e.code !== 'EEXIST') throw e
      out = path.join(directory, `${baseName}-${counter++}.json`)
    }
  }
  const fileCount = Object.values(payload.accounts).reduce((sum, entry) => sum + entry.files.length, 0)
  const bytes = (await fs.promises.stat(out)).size
  writeBackupStatus({ path: out, createdAt: envelope.createdAt, bytes, accounts: accountNames.length, files: fileCount })
  return { path: out, bytes, accounts: accountNames.length, files: fileCount, issues }
}

function restorePath(rel, name, backend) {
  const normalized = rel.replaceAll('\\', '/')
  if (normalized.split('/').some(part => !part || part === '.' || part === '..')) return null
  if (backend === 'web') return normalized.startsWith(`tg-web-accounts/${name}/`) ? normalized : null
  if (backend === 'bot') return normalized === `tg-bot-accounts/${name}.json` ? normalized : null
  const prefix = `tg-api-accounts/${name}`
  if (!normalized.startsWith(prefix)) return null
  let suffix = normalized.slice(prefix.length)
  // Older archives used the account name alone as the SQLite sidecar stem.
  if (['-journal', '-wal', '-shm'].includes(suffix)) suffix = '.session' + suffix
  return API_FILE_SUFFIXES.includes(suffix) ? prefix + suffix : null
}

// Check each parent before creating the next directory. Never restore a
// profile through a symlink belonging to a previous installation.
function restoreTarget(rel) {
  const parts = rel.split('/')
  const filename = parts.pop()
  let parent = BASE
  for (const part of parts) {
    parent = path.join(parent, part)
    const stat = fs.lstatSync(parent, { throwIfNoEntry: false })
    if (!stat) fs.mkdirSync(parent, { mode: 0o700 })
    else if (!stat.isDirectory()) throw Error('备份文件路径无效')
  }
  return path.join(parent, filename)
}

export async function importBackup(passphrase, file, options = {}) {
  if (typeof passphrase !== 'string' || !passphrase) throw Error('请输入备份密码')
  if (!file || typeof file !== 'string') throw Error('请选择备份文件')
  const full = path.resolve(file)
  let stat
  try { stat = await fs.promises.stat(full) } catch { throw Error('备份文件不存在') }
  if (!stat.isFile()) throw Error('备份文件无效')
  if (stat.size > MAX_TOTAL_BYTES) throw Error('备份文件过大')
  let envelope
  try { envelope = JSON.parse(await fs.promises.readFile(full, 'utf8')) } catch { throw Error('备份文件格式不正确') }
  if (!envelope || envelope.format !== FORMAT || envelope.version !== VERSION) {
    throw Error('不是本插件支持的备份文件')
  }
  const N = Number(envelope.N), r = Number(envelope.r), p = Number(envelope.p)
  if (!Number.isInteger(N) || N < 16384 || N > 65536 ||
      !Number.isInteger(r) || r < 1 || r > 16 ||
      !Number.isInteger(p) || p < 1 || p > 4) {
    throw Error('备份文件参数无效')
  }
  let payload
  try {
    const key = await deriveKey(passphrase, Buffer.from(String(envelope.salt), 'base64'), N, r, p)
    const decipher = createDecipheriv('aes-256-gcm', key, Buffer.from(String(envelope.iv), 'base64'))
    decipher.setAAD(Buffer.from(FORMAT))
    decipher.setAuthTag(Buffer.from(String(envelope.tag), 'base64'))
    const compressed = Buffer.concat([
      decipher.update(Buffer.from(String(envelope.ciphertext), 'base64')),
      decipher.final(),
    ])
    payload = JSON.parse((await gunzipWithLimit(compressed, MAX_DECOMPRESSED_BYTES)).toString('utf8'))
  } catch {
    throw Error('备份密码错误或文件已损坏')
  }
  const entries = payload?.accounts
  if (!entries || typeof entries !== 'object' || Array.isArray(entries)) throw Error('备份内容无效')
  const current = readPortMap()
  const added = []
  const skipped = []
  const pending = []
  const issues = []
  await fs.promises.mkdir(BASE, { recursive: true, mode: 0o700 })
  const stage = await fs.promises.mkdtemp(path.join(BASE, '.tg-import-'))
  try {
    // Decode before taking the account lock. A corrupt later entry must
    // never leave files from an earlier account in the live directories.
    let index = 0
    for (const [name, entry] of Object.entries(entries)) {
      let safe
      try { safe = normalizeAccount(name) } catch { throw Error('备份包含无效账号名') }
      if (safe !== name || isTempAccount(name)) throw Error('备份包含无效账号名')
      if (!entry?.info || typeof entry.info !== 'object' || Array.isArray(entry.info) ||
          !Array.isArray(entry.files)) throw Error('备份内容无效')
      const backend = accountBackend(entry.info)
      if (!['web', 'api', 'bot'].includes(backend)) throw Error('备份包含未知账号类型')
      if (Object.hasOwn(current.accounts, name)) {
        skipped.push(name)
        continue
      }
      const files = new Map()
      for (const item of entry.files) {
        if (typeof item?.path !== 'string' || typeof item.data !== 'string') throw Error('备份文件项无效')
        const rel = restorePath(item.path, name, backend)
        if (!rel || files.has(rel)) throw Error('备份文件路径无效')
        const tmp = path.join(stage, String(index++))
        const buffer = Buffer.from(item.data, 'base64')
        if (item.data && !buffer.length) throw Error('备份文件内容无效')
        if (buffer.length > MAX_FILE_BYTES) throw Error('单个账号文件过大，无法恢复')
        await fs.promises.writeFile(tmp, buffer, { flag: 'wx', mode: 0o600 })
        files.set(rel, tmp)
      }
      const reason = archiveProblem(name, backend, entry.files)
      if (reason) issues.push({account:name, reason})
      else pending.push({ name, files })
    }
    if (pending.length) await mutateMap((map, rollback) => {
      const fresh = !fs.existsSync(path.join(BASE, 'tg-web-accounts.json'))
      for (const {name, files} of pending) {
        // The account may have been added while the archive was unpacking.
        if (Object.hasOwn(map.accounts, name)) {
          skipped.push(name)
          continue
        }
        for (const [rel, tmp] of files) {
          const target = restoreTarget(rel)
          const prior = fs.lstatSync(target, { throwIfNoEntry: false })
          if (prior) {
            if (!options.overwrite || !prior.isFile()) throw Error(`备份文件已存在，导入已取消：${rel}`)
            const old = tmp + '.old'
            fs.renameSync(target, old)
            rollback(() => fs.renameSync(old, target))
          }
          fs.renameSync(tmp, target)
          rollback(() => fs.unlinkSync(target))
        }
        const info = { ...entries[name].info }
        for (const key of TRANSIENT) delete info[key]
        map.accounts[name] = info
        added.push(name)
      }
      if (!added.length) return
      const active = map.activeAccount
      if (typeof active !== 'string' || !Object.hasOwn(map.accounts, active) || isTempAccount(active)) {
        const preferred = payload?.map?.activeAccount
        map.activeAccount = added.includes(preferred) ? preferred : added[0]
        map.lastAccount = map.activeAccount
      }
      // A missing map reads as enabled by default. Only a fresh restore
      // inherits the backup's switches. Merging never re-enables a user.
      if (fresh || map.enabled === undefined) map.enabled = payload?.map?.enabled !== false
      if (fresh) map.globalPause = payload?.map?.globalPause === true
    })
    const restored=readPortMap()
    for (const name of added) {
      const reason=await localProblem(name,accountBackend(restored.accounts[name]),false)
      if (reason) issues.push({account:name,reason})
    }
    return { added, skipped, issues, accounts: Object.keys(restored.accounts) }
  } finally {
    await fs.promises.rm(stage, { recursive: true, force: true })
  }
}
