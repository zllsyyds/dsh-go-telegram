// SPDX-FileCopyrightText: 2026 zllsyyds
// SPDX-License-Identifier: GPL-3.0-only
import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync, fork } from 'node:child_process'
import { once } from 'node:events'
import { setTimeout as delay } from 'node:timers/promises'
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'

test('interrupted installation, duplicate lock, failed offline install and retry',async t=>{
  const base=fs.mkdtempSync(path.join(os.tmpdir(),'tg-install-test-'))
  t.after(()=>fs.rmSync(base,{recursive:true,force:true}))
  const deps=path.join(base,'deps')
  fs.mkdirSync(deps)
  const status=path.join(deps,'install-status.json')
  const lock=path.join(deps,'install.lock')
  // There is no npm, Python, real browser or network installer in this PATH.
  const env={HOME:base,PATH:base,DSH_TG_BASE:base,DSH_TG_DEPS:deps}
  function run() {
    execFileSync(process.execPath,[path.resolve(import.meta.dirname,'../server/install-deps.mjs')],{env,stdio:'pipe'})
  }
  process.env.DSH_TG_BASE=base
  process.env.DSH_TG_DEPS=deps
  const {getDepsState}=await import('../lib/environment.mjs')
  fs.writeFileSync(status,JSON.stringify({state:'running',pid:-1}))
  assert.match(getDepsState().status.error,/中断/)
  fs.writeFileSync(lock,String(process.pid))
  assert.throws(run,{status:2})
  assert.equal(fs.readFileSync(lock,'utf8'),String(process.pid))
  fs.unlinkSync(lock)
  assert.throws(run,{status:1})
  assert(!fs.existsSync(lock))
  assert.equal(JSON.parse(fs.readFileSync(status)).state,'error')
  function fake(file,contents) {
    const target=path.join(deps,file)
    fs.mkdirSync(path.dirname(target),{recursive:true})
    fs.writeFileSync(target,contents,{mode:0o700})
  }
  fake('node_modules/playwright/index.js','')
  fake('node_modules/playwright-core/package.json','{}')
  fake('node_modules/playwright-core/browsers.json',JSON.stringify({browsers:[{name:'chromium-headless-shell',revision:'1'}]}))
  fake('browsers/chromium_headless_shell-1/chrome-linux/headless_shell','#!/bin/sh\nexit 0\n')
  fake('venv/bin/python','#!/bin/sh\necho api\n')
  run()
  const result=JSON.parse(fs.readFileSync(status))
  assert.equal(result.state,'done')
  assert.equal(result.progress,100)
  assert(!fs.existsSync(lock))
})

const script=path.resolve(import.meta.dirname,'../server/install-deps.mjs')
function fixture(t){
  const base=fs.mkdtempSync(path.join(os.tmpdir(),'tg-managed-test-'))
  const deps=path.join(base,'deps')
  const env={PATH:base,HOME:base,DSH_TG_BASE:base,DSH_TG_DEPS:deps}
  t.after(()=>fs.rmSync(base,{recursive:true,force:true}))
  const run=(...args)=>execFileSync(process.execPath,[script,...args],{env,stdio:'pipe'})
  return {env,base,deps,run}
}
test('unsupported Python stops API setup before venv and leaves the current runtime intact',t=>{
  const {base,deps,run}=fixture(t)
  const dest=path.join(deps,'telegram-api-v1')
  fs.mkdirSync(dest,{recursive:true})
  fs.writeFileSync(path.join(dest,'.telegram-runtime'),'dsh-go-telegram/api/1')
  fs.writeFileSync(path.join(base,'python3'),`#!/bin/sh
case "$3" in
  *sys.version_info*) exit 1 ;;
esac
if [ "$2" = venv ]; then echo venv > "$HOME/created"; fi
exit 0
`,{mode:0o700})
  assert.throws(()=>run('api','repair'),{status:1})
  const state=JSON.parse(fs.readFileSync(path.join(deps,'install-status.json')))
  assert.match(state.error,/Python 3\.10/)
  assert(!fs.existsSync(path.join(base,'created')))
  assert(fs.existsSync(path.join(dest,'.telegram-runtime')))
  assert(!fs.existsSync(path.join(deps,'install.lock')))
})
test('API-only install without npm, failed repair retains working files, scoped uninstall',t=>{
  const {base,deps,run}=fixture(t)
  const mock=path.join(base,'python3')
  fs.writeFileSync(mock,`#!/bin/sh
if [ "$2" = venv ]; then
  /bin/mkdir -p "$3/bin"
  /bin/cp "$0" "$3/bin/python"
elif [ "$2" = -c ]; then echo api; fi
`,{mode:0o700})
  run('api','repair')
  const python=path.join(deps,'telegram-api-v1/venv/bin/python')
  assert(fs.existsSync(python))
  assert(!fs.existsSync(path.join(deps,'telegram-web-v1')))
  fs.writeFileSync(mock,'#!/bin/sh\nexit 1\n')
  assert.throws(()=>run('api','repair'),{status:1})
  assert(fs.existsSync(python))
  fs.mkdirSync(path.join(deps,'venv'))
  run('api','remove')
  assert(!fs.existsSync(python))
  assert(fs.existsSync(path.join(deps,'venv')))
  assert.throws(()=>run('api','remove'),{status:1})
})
test('mock browser job samples archive bytes, pauses, resumes and cleans up on cancel',async t=>{
  const {base,deps,env}=fixture(t)
  fs.writeFileSync(path.join(base,'npm'),`#!/bin/sh
/bin/mkdir -p node_modules/playwright
echo "const fs=require('fs');fs.writeFileSync(process.env.TMPDIR+'/test.zip',Buffer.alloc(2048));fs.mkdirSync(process.env.PLAYWRIGHT_BROWSERS_PATH+'/dl',{recursive:true});fs.writeFileSync(process.env.PLAYWRIGHT_BROWSERS_PATH+'/dl/test2.zip',Buffer.alloc(1024));console.log('42%');setTimeout(()=>process.exit(1),12000)" > node_modules/playwright/cli.js
`,{mode:0o700})
  const task=fork(script,['web'],{env,silent:true})
  const exit=once(task,'exit')
  async function wait(predicate){
    for(let i=0;i<100;i++) {
      const file=path.join(deps,'install-status.json')
      if(fs.existsSync(file) && predicate(JSON.parse(fs.readFileSync(file))))return
      await delay(40)
    }
    assert.fail('expected job state not observed')
  }
  try {
    await wait(s=>s.bytes===3072 && s.progress>25)
    task.send('pause');await wait(s=>s.paused)
    task.send('resume');await wait(s=>!s.paused)
  } finally {if(task.connected)task.send('cancel');await exit}
  await wait(s=>s.state==='cancelled')
  assert.deepEqual(fs.readdirSync(deps),['install-status.json'])
})

test('installer cancels when the parent IPC disconnects while running',async t=>{
  const {base,deps,env}=fixture(t)
  fs.writeFileSync(path.join(base,'npm'),'#!/bin/sh\n/bin/sleep 30\n',{mode:0o700})
  const task=fork(script,['web'],{env,silent:true})
  const exit=once(task,'exit')
  async function wait(predicate){
    for(let i=0;i<100;i++) {
      const file=path.join(deps,'install-status.json')
      if(fs.existsSync(file) && predicate(JSON.parse(fs.readFileSync(file))))return
      await delay(40)
    }
    assert.fail('expected job state not observed')
  }
  try {
    await wait(s=>s.state==='running' && s.step==='npm')
    await delay(100)
    task.disconnect()
    let timer
    try {
      await Promise.race([exit,new Promise((_,reject)=>{timer=setTimeout(()=>reject(new Error('installer did not exit after disconnect')),5000)})])
    } finally { clearTimeout(timer) }
    await wait(s=>s.state==='cancelled')
  } finally {
    if(task.exitCode===null) task.kill('SIGKILL')
  }
    assert.deepEqual(fs.readdirSync(deps),['install-status.json'])
})
test('dependency installer applies configured download mirrors',async t=>{
  const {base,env}=fixture(t)
  const log=path.join(base,'mirror-log.txt')
  fs.writeFileSync(path.join(base,'tg-deps-mirrors.json'),JSON.stringify({
    npmRegistry:'https://registry.npmmirror.com',
    pipIndexUrl:'https://pypi.example/simple',
    playwrightHost:'https://example.com/playwright',
  },null,2),{mode:0o600})
  fs.writeFileSync(path.join(base,'npm'),`#!/bin/sh
echo "npm $*" >> "$DSH_TG_MIRROR_LOG"
/bin/mkdir -p node_modules/playwright
printf '%s\\n' 'const fs=require("fs");fs.appendFileSync(process.env.DSH_TG_MIRROR_LOG,"pw "+process.env.PLAYWRIGHT_DOWNLOAD_HOST+"\\n");process.exit(1)' > node_modules/playwright/cli.js
`,{mode:0o700})
  const webEnv={...env,DSH_TG_MIRROR_LOG:log}
  try { execFileSync(process.execPath,[script,'web','install'],{env:webEnv,stdio:'pipe'}) } catch {}
  const webLog=fs.readFileSync(log,'utf8')
  assert.match(webLog,/npm install --no-audit --no-fund --ignore-scripts --registry=https:\/\/registry\.npmmirror\.com/)
  assert.match(webLog,/pw https:\/\/example\.com\/playwright/)

  const pyLog=path.join(base,'pip-log.txt')
  fs.writeFileSync(path.join(base,'python3'),`#!/bin/sh
case "$3" in *sys.version_info*) exit 0 ;; esac
if [ "$1" = "-m" ] && [ "$2" = "venv" ]; then
  /bin/mkdir -p "$3/bin"
  /bin/cp "$0" "$3/bin/python"
else
  echo "pip $*" >> "$DSH_TG_MIRROR_LOG"
  exit 1
fi
`,{mode:0o700})
  const apiEnv={...env,DSH_TG_MIRROR_LOG:pyLog}
  try { execFileSync(process.execPath,[script,'api','install'],{env:apiEnv,stdio:'pipe'}) } catch {}
  const pipLog=fs.readFileSync(pyLog,'utf8')
  assert.match(pipLog,/pip -m pip install --disable-pip-version-check -i https:\/\/pypi\.example\/simple/)
})

test('dependency installer uses built-in mirrors when no custom mirrors are configured',async t=>{
  const {base,env}=fixture(t)
  const log=path.join(base,'builtin-mirror-log.txt')
  fs.writeFileSync(path.join(base,'npm'),`#!/bin/sh
echo "npm $*" >> "$DSH_TG_MIRROR_LOG"
/bin/mkdir -p node_modules/playwright
printf '%s\\n' 'const fs=require("fs");fs.appendFileSync(process.env.DSH_TG_MIRROR_LOG,"pw "+process.env.PLAYWRIGHT_DOWNLOAD_HOST+"\\n");process.exit(1)' > node_modules/playwright/cli.js
`,{mode:0o700})
  try { execFileSync(process.execPath,[script,'web','install'],{env:{...env,DSH_TG_MIRROR_LOG:log},stdio:'pipe'}) } catch {}
  const webLog=fs.readFileSync(log,'utf8')
  assert.match(webLog,/--registry=https:\/\/registry\.npmmirror\.com/)
  assert.match(webLog,/pw https:\/\/npmmirror\.com\/mirrors\/playwright/)

  const pipLog=path.join(base,'builtin-pip-log.txt')
  fs.writeFileSync(path.join(base,'python3'),`#!/bin/sh
case "$3" in *sys.version_info*) exit 0 ;; esac
if [ "$1" = "-m" ] && [ "$2" = "venv" ]; then
  /bin/mkdir -p "$3/bin"
  /bin/cp "$0" "$3/bin/python"
else
  echo "pip $*" >> "$DSH_TG_MIRROR_LOG"
  exit 1
fi
`,{mode:0o700})
  try { execFileSync(process.execPath,[script,'api','install'],{env:{...env,DSH_TG_MIRROR_LOG:pipLog},stdio:'pipe'}) } catch {}
  assert.match(fs.readFileSync(pipLog,'utf8'),/-i https:\/\/pypi\.tuna\.tsinghua\.edu\.cn\/simple/)
})
