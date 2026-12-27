// Encrypted account backup for moving accounts between installs.
// The archive contains account metadata, web profiles, API sessions and bot
// tokens. Everything is compressed and encrypted with AES-256-GCM; the
// passphrase is never stored.
import fs from 'node:fs'
import path from 'node:path'
import { createCipheriv, createDecipheriv, randomBytes, randomUUID, scryptSync } from 'node:crypto'
import { promisify } from 'node:util'
import { gzip, gunzip, createGunzip } from 'node:zlib'
import { BASE } from '../server/runtime.mjs'
import { readPortMap, mutateMap, normalizeAccount, isTempAccount, accountBackend } from './accounts.mjs'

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

function deriveKey(passphrase, salt, N, r, p) {
  return scryptSync(Buffer.from(passphrase, 'utf8'), salt, 32, {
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
  if (state.total > MAX_TOTAL_BYTES) throw Error('账号数据过大，无法备份')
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
      await walk(path.join(BASE, 'tg-web-accounts', name), `tg-web-accounts/${name}`, files, state)
    } else if (backend === 'api') {
      for (const suffix of ['.session', '-journal', '-wal', '-shm', '.api.json']) {
        const rel = `tg-api-accounts/${name}${suffix}`
        await addFile(files, rel, path.join(BASE, rel), state)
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
  if (!accountNames.length) throw Error('没有可导出的账号')
  const raw = Buffer.from(JSON.stringify(payload), 'utf8')
  const compressed = await gzipAsync(raw)
  const salt = randomBytes(16)
  const iv = randomBytes(12)
  const key = deriveKey(passphrase, salt, SCRYPT.N, SCRYPT.r, SCRYPT.p)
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
      await fs.promises.writeFile(out, JSON.stringify(envelope), { flag: 'wx', mode: 0o600 })
      break
    } catch (e) {
      if (e.code !== 'EEXIST') throw e
      out = path.join(directory, `${baseName}-${counter++}.json`)
    }
  }
  const fileCount = Object.values(payload.accounts).reduce((sum, entry) => sum + entry.files.length, 0)
  const bytes = (await fs.promises.stat(out)).size
  writeBackupStatus({ path: out, createdAt: envelope.createdAt, bytes, accounts: accountNames.length, files: fileCount })
  return { path: out, bytes, accounts: accountNames.length, files: fileCount }
}

function validateRelative(rel) {
  const normalized = String(rel).replaceAll('\\', '/')
  if (!normalized || normalized.startsWith('/') || normalized.split('/').includes('..')) return null
  if (!/^(tg-web-accounts|tg-api-accounts|tg-bot-accounts)\//.test(normalized)) return null
  return normalized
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
    const key = deriveKey(passphrase, Buffer.from(String(envelope.salt), 'base64'), N, r, p)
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
  const written = []
  for (const [name, entry] of Object.entries(entries)) {
    let safe
    try { safe = normalizeAccount(name) } catch { throw Error('备份包含无效账号名') }
    if (safe !== name || isTempAccount(name)) throw Error('备份包含无效账号名')
    if (!entry || typeof entry !== 'object' || !entry.info || typeof entry.info !== 'object' ||
        !Array.isArray(entry.files)) {
      throw Error('备份内容无效')
    }
    const backend = accountBackend(entry.info)
    if (!['web', 'api', 'bot'].includes(backend)) throw Error('备份包含未知账号类型')
    if (Object.hasOwn(current.accounts, name)) {
      skipped.push(name)
      continue
    }
    try {
    for (const fileEntry of entry.files) {
      if (!fileEntry || typeof fileEntry.path !== 'string' || typeof fileEntry.data !== 'string') {
        throw Error('备份文件项无效')
      }
      const rel = validateRelative(fileEntry.path)
      if (!rel) throw Error('备份文件路径无效')
      if (backend === 'web') {
        if (!rel.startsWith(`tg-web-accounts/${name}/`)) throw Error('备份文件路径无效')
      } else if (backend === 'api') {
        const allowed = ['.session', '-journal', '-wal', '-shm', '.api.json']
          .map(suffix => `tg-api-accounts/${name}${suffix}`)
        if (!allowed.includes(rel)) throw Error('备份文件路径无效')
      } else if (rel !== `tg-bot-accounts/${name}.json`) {
        throw Error('备份文件路径无效')
      }
      const target = path.resolve(BASE, rel)
      if (target !== BASE && !target.startsWith(`${BASE}${path.sep}`)) throw Error('备份文件路径无效')
      if (fs.existsSync(target) && !options.overwrite) throw Error(`备份文件已存在，导入已取消：${rel}`)
      const buffer = Buffer.from(fileEntry.data, 'base64')
      await fs.promises.mkdir(path.dirname(target), { recursive: true, mode: 0o700 })
      const tmp = `${target}.${process.pid}.${randomUUID()}.tmp`
      try {
        await fs.promises.writeFile(tmp, buffer, { mode: 0o600 })
        await fs.promises.rename(tmp, target)
        written.push(target)
      } finally {
        try { await fs.promises.unlink(tmp) } catch {}
      }
    }
    added.push(name)
    } catch (e) {
      for (const target of written) {
        try { await fs.promises.unlink(target) } catch {}
      }
      throw e
    }
  }
  if (!added.length) return { added: [], skipped, accounts: Object.keys(current.accounts) }
  try {
    await mutateMap(map => {
      for (const name of added) {
        const info = { ...entries[name].info }
        for (const key of TRANSIENT) delete info[key]
        map.accounts[name] = info
      }
      const currentActive = map.activeAccount
      const hasActive = typeof currentActive === 'string' && Object.hasOwn(map.accounts, currentActive) &&
        !isTempAccount(currentActive)
      if (!hasActive) {
        const preferred = payload?.map?.activeAccount
        const next = added.includes(preferred) ? preferred : added[0]
        map.activeAccount = next
        map.lastAccount = next
      }
      if (map.enabled === undefined) map.enabled = payload?.map?.enabled !== false
    })
  } catch (e) {
    for (const target of written) {
      try { await fs.promises.unlink(target) } catch {}
    }
    throw e
  }
  return { added, skipped, accounts: Object.keys(readPortMap().accounts) }
}
