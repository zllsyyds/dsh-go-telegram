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
echo "require('fs').writeFileSync(process.env.TMPDIR+'/test.zip',Buffer.alloc(2048));console.log('42%');setTimeout(()=>process.exit(1),12000)" > node_modules/playwright/cli.js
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
    await wait(s=>s.bytes===2048 && s.progress>25)
    task.send('pause');await wait(s=>s.paused)
    task.send('resume');await wait(s=>!s.paused)
  } finally {if(task.connected)task.send('cancel');await exit}
  await wait(s=>s.state==='cancelled')
  assert.deepEqual(fs.readdirSync(deps),['install-status.json'])
})
