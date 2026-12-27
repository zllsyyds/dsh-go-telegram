// SPDX-FileCopyrightText: 2026 zllsyyds
// SPDX-License-Identifier: GPL-3.0-only
import test, { after } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'

const base = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-backup-test-'))
process.env.DSH_TG_BASE = base
process.env.DSH_TG_BACKUP_DIR = path.join(base, 'backups')
after(() => fs.rmSync(base, { recursive: true, force: true }))

const { exportBackup, importBackup } = await import('../lib/backup.mjs')
const { readPortMap } = await import('../lib/accounts.mjs')

test('encrypted backup exports and restores accounts, profiles, sessions and tokens', async () => {
  const map = {
    enabled: true,
    activeAccount: 'web-a',
    lastAccount: 'web-a',
    accounts: {
      'web-a': {
        backend: 'web', logged_in: true, profile_name: '网页账号',
        checked_at: '2026-12-26T00:00:00Z', policy: { readOnly: true, confirmSend: true },
      },
      'api-a': {
        backend: 'api', logged_in: true, profile_name: 'API 账号', user_id: 123,
        checked_at: '2026-12-26T00:00:00Z',
      },
      'bot-a': {
        backend: 'bot', logged_in: true, profile_name: '@bot', user_id: 456,
        checked_at: '2026-12-26T00:00:00Z',
      },
    },
  }
  fs.writeFileSync(path.join(base, 'tg-web-accounts.json'), JSON.stringify(map))
  const profile = path.join(base, 'tg-web-accounts', 'web-a', 'Default')
  fs.mkdirSync(path.join(profile, 'Cache'), { recursive: true })
  fs.writeFileSync(path.join(profile, 'Cookies'), 'cookie-data')
  fs.writeFileSync(path.join(profile, 'Cache', 'big.bin'), 'skipped-cache')
  fs.mkdirSync(path.join(profile, 'Service Worker', 'CacheStorage'), { recursive: true })
  fs.writeFileSync(path.join(profile, 'Service Worker', 'CacheStorage', 'app.js'), 'skipped-service-worker')
  const apiDir = path.join(base, 'tg-api-accounts')
  fs.mkdirSync(apiDir, { recursive: true })
  fs.writeFileSync(path.join(apiDir, 'api-a.session'), 'session-data')
  fs.writeFileSync(path.join(apiDir, 'api-a.api.json'), JSON.stringify({ api_id: 1, api_hash: 'hash-value' }))
  const botDir = path.join(base, 'tg-bot-accounts')
  fs.mkdirSync(botDir, { recursive: true })
  fs.writeFileSync(path.join(botDir, 'bot-a.json'), JSON.stringify({ token: '123:secret-token' }))

  const exported = await exportBackup('secret-pass', { now: new Date('2026-12-27T01:00:00Z') })
  assert(fs.existsSync(exported.path))
  assert.equal(exported.accounts, 3)
  assert(exported.files >= 4)
  assert.equal(fs.statSync(exported.path).mode & 0o777, 0o600)
  const raw = fs.readFileSync(exported.path, 'utf8')
  assert(!raw.includes('secret-pass'))
  assert(!raw.includes('web-a'))
  assert(!raw.includes('cookie-data'))
  assert(!raw.includes('secret-token'))
  assert.match(raw, /"ciphertext"/)

  await assert.rejects(
    exportBackup('secret-pass', { directory: '/tmp/not-an-allowed-backup-dir' }),
    /备份目录/,
  )

  fs.rmSync(path.join(base, 'tg-web-accounts'), { recursive: true, force: true })
  fs.rmSync(apiDir, { recursive: true, force: true })
  fs.rmSync(botDir, { recursive: true, force: true })
  fs.writeFileSync(path.join(base, 'tg-web-accounts.json'), JSON.stringify({ enabled: true, accounts: {} }))

  await assert.rejects(importBackup('wrong-pass', exported.path), /密码错误/)
  const result = await importBackup('secret-pass', exported.path)
  assert.deepEqual(result.added.sort(), ['api-a', 'bot-a', 'web-a'])
  const restored = readPortMap()
  assert.equal(restored.accounts['web-a'].policy.readOnly, true)
  assert.equal(restored.activeAccount, 'web-a')
  assert.equal(fs.readFileSync(path.join(base, 'tg-web-accounts', 'web-a', 'Default', 'Cookies'), 'utf8'), 'cookie-data')
  assert(!fs.existsSync(path.join(base, 'tg-web-accounts', 'web-a', 'Default', 'Cache', 'big.bin')))
  assert(!fs.existsSync(path.join(base, 'tg-web-accounts', 'web-a', 'Default', 'Service Worker', 'CacheStorage', 'app.js')))
  assert.equal(fs.readFileSync(path.join(base, 'tg-api-accounts', 'api-a.session'), 'utf8'), 'session-data')
  assert.equal(fs.readFileSync(path.join(base, 'tg-bot-accounts', 'bot-a.json'), 'utf8'), JSON.stringify({ token: '123:secret-token' }))

  const again = await importBackup('secret-pass', exported.path)
  assert.deepEqual(again.added, [])
  assert.equal(again.skipped.length, 3)

  // A symlinked backup directory must not escape the allowed roots.
  const link = path.join(process.env.DSH_TG_BACKUP_DIR, 'link')
  fs.symlinkSync(os.tmpdir(), link)
  await assert.rejects(exportBackup('secret-pass', { directory: link }), /备份目录/)

  // Existing orphan files are not silently overwritten.
  fs.writeFileSync(path.join(base, 'tg-web-accounts.json'), JSON.stringify({ enabled: true, accounts: {} }))
  await assert.rejects(importBackup('secret-pass', exported.path), /已存在/)
})

test('API backup includes SQLite companion files and restores the disabled state on a new install', async () => {
  const root = path.join(base, 'tg-api-accounts')
  const mapping = path.join(base, 'tg-web-accounts.json')
  fs.mkdirSync(root, { recursive: true })
  fs.writeFileSync(mapping, JSON.stringify({
    enabled: false, globalPause: true, accounts: { sqlite: { backend: 'api', logged_in: true } },
  }))
  const names = ['sqlite.session', 'sqlite.session-journal', 'sqlite.session-wal', 'sqlite.session-shm', 'sqlite.api.json']
  for (const name of names) fs.writeFileSync(path.join(root, name), name.endsWith('.json') ? '{"api_id":12,"api_hash":"example"}' : name)
  const backup = await exportBackup('test-pass')
  assert.equal(backup.files, names.length)
  for (const name of names) fs.unlinkSync(path.join(root, name))
  fs.unlinkSync(mapping)
  await importBackup('test-pass', backup.path)
  for (const name of names) assert.equal(fs.readFileSync(path.join(root, name), 'utf8'), name.endsWith('.json') ? '{"api_id":12,"api_hash":"example"}' : name)
  assert.equal(readPortMap().enabled, false)
  assert.equal(readPortMap().globalPause, true)
  // A merge must leave the local plugin state and current account alone.
  for (const name of names) fs.unlinkSync(path.join(root, name))
  fs.writeFileSync(mapping, JSON.stringify({enabled:true, globalPause:false, accounts:{other:{}}, activeAccount:'other'}))
  await importBackup('test-pass', backup.path)
  assert.equal(readPortMap().enabled, true)
  assert.equal(readPortMap().globalPause, false)
  assert.equal(readPortMap().activeAccount, 'other')
})

test('failed restore leaves no half-imported accounts and preserves existing files', async () => {
  const root = path.join(base, 'tg-bot-accounts')
  const mapping = path.join(base, 'tg-web-accounts.json')
  fs.mkdirSync(root, { recursive: true })
  fs.writeFileSync(mapping, JSON.stringify({accounts:{first:{backend:'bot'}, second:{backend:'bot'}}}))
  for (const n of ['first', 'second']) fs.writeFileSync(path.join(root, n+'.json'), '{"token":"123:test"}')
  const backup = await exportBackup('test-pass')
  fs.unlinkSync(path.join(root, 'first.json'))
  fs.writeFileSync(path.join(root, 'second.json'), 'local')
  fs.writeFileSync(mapping, JSON.stringify({accounts:{}}))
  await assert.rejects(importBackup('test-pass',backup.path), /已存在/)
  assert.deepEqual(readPortMap().accounts, {})
  assert(!fs.existsSync(path.join(root,'first.json')))
  assert.equal(fs.readFileSync(path.join(root,'second.json'),'utf8'),'local')
})
