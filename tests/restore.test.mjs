// SPDX-FileCopyrightText: 2026 zllsyyds
// SPDX-License-Identifier: GPL-3.0-only
// Offline migrations. Each test uses a private source and a different destination.
import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { execFileSync } from 'node:child_process'

const root = fs.mkdtempSync(path.join(os.tmpdir(),'tg-migrate-'))
after(()=>fs.rmSync(root,{recursive:true,force:true}))
const base = path.join(root,'device')
process.env.DSH_TG_BASE = base
process.env.DSH_TG_BACKUP_DIR = path.join(root,'archives')
const {exportBackup,importBackup,checkBackupAccounts} = await import('../lib/backup.mjs')
const {readPortMap} = await import('../lib/accounts.mjs')
const pass = 'test archive only'
const api = { backend:'api', logged_in:true }
const bot = { backend:'bot', logged_in:true }
function put(name,data) {
  const file=path.join(base,name)
  fs.mkdirSync(path.dirname(file),{recursive:true})
  fs.writeFileSync(file,typeof data==='string'?data:JSON.stringify(data))
}
function setup(accounts) {
  fs.rmSync(base,{recursive:true,force:true})
  put('tg-web-accounts.json',{accounts})
}
async function migrate() {
  const copy=await exportBackup(pass)
  fs.rmSync(base,{recursive:true,force:true})
  const result=await importBackup(pass,copy.path)
  return {copy,result}
}

test('legacy API settings migrate to a private account file and work in the Python helper',async()=>{
  setup({legacy:api, own:api})
  put('telegram_api.json',{api_id:'101',api_hash:'legacy-test',extra:'not portable'})
  put('tg-api-accounts/own.api.json',{api_id:102,api_hash:'dedicated-test'})
  for(const name of ['legacy','own']) put('tg-api-accounts/'+name+'.session','session')
  const {copy,result}=await migrate()
  assert.deepEqual(result.added,['legacy','own'])
  assert(!fs.existsSync(path.join(base,'telegram_api.json')))
  const file=path.join(base,'tg-api-accounts/legacy.api.json')
  assert.equal(fs.statSync(file).mode & 0o777,0o600)
  assert.deepEqual(JSON.parse(fs.readFileSync(file)),{api_id:101,api_hash:'legacy-test'})
  assert.doesNotMatch(fs.readFileSync(copy.path,'utf8')+JSON.stringify(result),/legacy-test|dedicated-test/)
  execFileSync('python3',['-B','-c',`import sys
sys.path.insert(0,"server")
from telegram_api import load_api
assert load_api('legacy')==(101,'legacy-test')
assert load_api('own')==(102,'dedicated-test')`],{cwd:path.resolve(import.meta.dirname,'..')})
})

test('missing and empty bot credentials never create phantom logged-in accounts',async()=>{
  setup({absent:bot,empty:bot,broken:bot,good:bot})
  put('tg-bot-accounts/empty.json',{token:'  '})
  put('tg-bot-accounts/broken.json','{')
  put('tg-bot-accounts/good.json',{token:'123:test-token'})
  const {copy,result}=await migrate()
  assert.deepEqual(result.added,['good'])
  assert.deepEqual(Object.keys(readPortMap().accounts),['good'])
  assert.deepEqual(result.issues.map(i=>i.account),['absent','empty','broken'])
  assert.deepEqual(copy.issues,result.issues)
  assert.doesNotMatch(JSON.stringify({copy,result}),/test-token/)
})

test('preflight lists problems without leaking credentials or overriding a broken dedicated file',async()=>{
  setup({bad:api,noSession:api,web:{backend:'web'},valid:bot})
  put('telegram_api.json',{api_id:12,api_hash:'sensitive-test'})
  put('tg-api-accounts/bad.api.json','{')
  put('tg-api-accounts/bad.session','session')
  put('tg-bot-accounts/valid.json',{token:'123:test-token'})
  const check=await checkBackupAccounts()
  assert.equal(check.total,4)
  assert.deepEqual(check.issues.map(i=>i.account),['bad','noSession','web'])
  assert.doesNotMatch(JSON.stringify(check),/sensitive-test|test-token/)
  const {result}=await migrate()
  assert.deepEqual(result.added,['valid'])
  assert.equal(result.issues.length,3)
})

test('missing credential in an old archive does not borrow the destination global identity',async()=>{
  setup({legacy:api})
  put('tg-api-accounts/legacy.session','session')
  const copy=await exportBackup(pass)
  setup({local:bot})
  put('telegram_api.json',{api_id:14,api_hash:'other-device'})
  const result=await importBackup(pass,copy.path)
  assert.deepEqual(result.added,[])
  assert.deepEqual(Object.keys(readPortMap().accounts),['local'])
  assert.equal(result.issues[0].account,'legacy')
  assert(!fs.existsSync(path.join(base,'tg-api-accounts/legacy.session')))
})

test('preflight and restore agree on empty, cache-only and nested web profiles',async()=>{
  const web={backend:'web',logged_in:true}
  setup({empty:web,cached:web,full:web})
  put('tg-web-accounts/empty/Default/blank','')
  put('tg-web-accounts/cached/Default/Cache/content','cache')
  put('tg-web-accounts/full/Default/Preferences','{}')
  const check=await checkBackupAccounts()
  assert.deepEqual(check.issues.map(x=>x.account),['empty','cached'])
  const {copy,result}=await migrate()
  assert.deepEqual(copy.issues,check.issues)
  assert.deepEqual(result.added,['full'])
  assert.deepEqual(result.issues,check.issues)
})
