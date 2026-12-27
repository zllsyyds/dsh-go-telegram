// SPDX-FileCopyrightText: 2026 zllsyyds
// SPDX-License-Identifier: GPL-3.0-only
import test, { after } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const base = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-safety-test-'))
process.env.DSH_TG_BASE = base
after(() => fs.rmSync(base, { recursive: true, force: true }))
const { checkSendRate, sendRateUsage, recordSendRate, appendDetailedLog, readDetailedLogText } =
  await import('../lib/safety.mjs')

test('hourly and daily quotas work all the way up to the panel limit', () => {
  const now = new Date(2026, 0, 1, 12, 0).getTime()
  const entries = Array.from({length: 9999}, (_, i) => now - 9999 + i)
  fs.writeFileSync(path.join(base, 'tg-rate-limit.json'), JSON.stringify({accounts:{quota:entries}}))
  assert.equal(recordSendRate('quota', now), true)
  assert.equal(checkSendRate('quota', {maxPerHour:10000}, now).reason, 'hourly')
  assert.equal(checkSendRate('quota', {maxPerDay:10000}, now).reason, 'daily')
  assert.equal(sendRateUsage('quota', {}, now).dayCount, 10000)
})

test('the hourly limit and the panel both expire an entry at its exact retry time', () => {
  const now = Date.now()
  const limits = {maxPerHour:1}
  assert.equal(recordSendRate('hour',now), true)
  const {retryAt} = checkSendRate('hour',limits,now)
  assert.equal(retryAt, now + 3600000)
  assert.equal(checkSendRate('hour',limits,retryAt - 1).ok, false)
  assert.equal(checkSendRate('hour',limits,retryAt).ok, true)
  assert.equal(sendRateUsage('hour',limits,retryAt).hourCount, 0)
})

test('detailed logs redact quoted credential values, including spaces and escapes', () => {
  const stderr = JSON.stringify({password:'private text "with quotes"',api_hash:'private-hash',code:'314159'})
  appendDetailedLog({type:'helper', stderr, error:"password='private with spaces' token=private-token"})
  const log = readDetailedLogText()
  assert.match(log, /redacted/)
  assert.doesNotMatch(log, /private|314159|spaces|quotes/)
})
