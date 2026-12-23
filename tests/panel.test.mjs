import test, { after } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import { setTimeout as delay } from 'node:timers/promises'

const base=fs.mkdtempSync(path.join(os.tmpdir(),'tg-offline-'))
process.env.DSH_TG_BASE=base
process.env.DSH_TG_DEPS=path.join(base,'deps')
const mapFile=path.join(base,'tg-web-accounts.json')
after(()=>fs.rmSync(base,{recursive:true,force:true}))
const {readPortMap,mutateMap,uniqueName,activeAccountOf}=await import('../lib/accounts.mjs')
const {panelRows}=await import('../lib/panel.mjs')
const {apply}=await import('../lib/index.js')
const {beginLogin,loginStatus,cancelLogin}=await import('../lib/login.mjs')
const {getDepsState,requireDeps}=await import('../lib/environment.mjs')
const safety=await import('../lib/safety.mjs')
const tools={}, scope={sessionId:'offline'}
let panel
const ctx={inject:(_,fn)=>fn(ctx),tools:{register:t=>tools[t.name]=t},dshGo:{panel:(_,p)=>{panel=p}}}
apply(ctx)
const act=(id,value)=>panel.actions[id](scope,{value})
const view=()=>{let rows;const stop=panel.data(scope,p=>{rows=[...p.header,...p.controls]});stop();return rows}
const installed={installed:true,web:true,python:true,bot:true}
const demo={enabled:true,activeAccount:'a',accounts:{a:{logged_in:true,profile_name:'示例',backend:'web'},b:{logged_in:true,profile_name:'示例',backend:'bot'}}}
const save=data=>fs.writeFileSync(mapFile,JSON.stringify(data))
test('bad JSON, held lock and rollback do not lose data',async()=>{
  fs.writeFileSync(mapFile,'{')
  await assert.rejects(mutateMap(()=>{}),/异常/)
  assert.equal(fs.readFileSync(mapFile,'utf8'),'{')
  save(demo)
  let rolledBack=false
  await assert.rejects(mutateMap((m,undo)=>{undo(()=>{rolledBack=true});m.self=m}),/失败/)
  assert(rolledBack)
  fs.mkdirSync(mapFile+'.lock')
  await assert.rejects(mutateMap(()=>{}),/使用/)
  fs.rmdirSync(mapFile+'.lock')
  assert.deepEqual(readPortMap(),demo)
})
test('names stay in bounds and cannot be confused with temporary accounts',()=>{
  const long='名'.repeat(40)
  assert.equal(uniqueName({accounts:{[long]:{}}},long,()=>false),'名'.repeat(38)+'-2')
  for(const v of ['api-login','login','login-web','__proto__']) assert.equal(uniqueName(demo,v,()=>false),'telegram')
  assert.equal(activeAccountOf({accounts:{'login-a':{}}}),'')
})
test('switch invalidates confirmation; disabled controls and wrong backend are blocked',async()=>{
  save(demo)
  await act('logout',{account:'a'})
  const confirm=view().at(-1).items.at(-1).action.args
  await act('switch',{account:'b'})
  assert.match((await act('confirm',confirm)).toast,/失效/)
  assert.equal(readPortMap().activeAccount,'b')
  await act('disable')
  assert.match((await act('switch',{account:'a'})).toast,/停用/)
  await assert.rejects(tools.telegram_api.execute({action:'status'}),/启用/)
  await act('enable')
  await assert.rejects(tools.telegram_bot.execute({action:'status',account:'a'}),/不匹配/)
  await assert.rejects(tools.telegram_web.execute({action:'send',account:'a'}),/chat/)
  await assert.rejects(tools.telegram_web.execute({action:'status',account:'bad/name'}),/账号标识/)
})
test('installation and removal require an unexpired explicit confirmation',async()=>{
  save(demo)
  await requireDeps('bot')
  if(!getDepsState().installed) {
    await act('installDeps')
    assert.match(JSON.stringify(view()),/确认安装/)
    await act('cancel')
    assert(!fs.existsSync(path.join(base,'deps/install.lock')))
  }
  await act('logout',{account:'a'})
  const confirm=view().at(-1).items.at(-1).action.args
  const now=Date.now
  try {Date.now=()=>now()+31000;assert.match((await act('confirm',confirm)).toast,/失效/)}finally{Date.now=now}
  assert.deepEqual(readPortMap(),demo)
})
test('removal is scoped to selected backend, retaining other files',async()=>{
  save(demo)
  const profile=path.join(base,'tg-web-accounts/a')
  fs.mkdirSync(profile,{recursive:true})
  const other=path.join(base,'tg-bot-accounts/a.json')
  fs.mkdirSync(path.dirname(other),{recursive:true});fs.writeFileSync(other,'{}')
  await act('logout',{account:'a'})
  const confirm=view().at(-1).items.at(-1).action.args
  await act('confirm',confirm)
  for(let i=0;i<30 && readPortMap().accounts.a;i++)await delay(20)
  assert.equal(readPortMap().activeAccount,'b')
  assert(!fs.existsSync(profile));assert(fs.existsSync(other))
})
test('multi-state views fit native panel budget with usable partial installs',async()=>{
  const many={accounts:Object.fromEntries(Array.from({length:55},(_,i)=>['模拟'+i,{profile_name:'很长的名字'.repeat(10),backend:'api'}])),activeAccount:'模拟52'}
  const variants=[
    [{accounts:{}},installed,{},{}],[many,installed,{page:1,manage:true},{}],
    [demo,{running:true,status:{progress:57}}, {},{}],[demo,{bot:true,status:{state:'error'}},{},{}],
    [demo,installed,{confirm:{kind:'install',id:'a',until:Date.now()+30000}},{}],
    [{...demo,enabled:false},installed,{},{}],[demo,installed,{dependencies:true},{}],[demo,installed,{},{active:true,ready:true,instance:'a'}]
  ]
  const checker=process.env.DSH_VIEW_CHECK && await import(process.env.DSH_VIEW_CHECK)
  for(const args of variants){
    const rows=panelRows(...args)
    const json=JSON.stringify(rows)
    assert(Buffer.byteLength(json)<32768)
    if(checker) {
      const r=checker.checkView(panel.view(),{budget:'panel',data:{header:[rows[0]],controls:rows.slice(1)}})
      assert(r.ok && !r.placeholders && !r.truncated,JSON.stringify(r))
    }
  }
  const rows=panelRows(...variants[1])
  assert.equal(rows[0].items.length,7)
  assert.match(rows[0].items[0].subtitle,/模拟52/)
  assert.match(JSON.stringify(panelRows(...variants[3])),/机器人登录/)
  assert(!JSON.stringify(panelRows(...variants[5])).includes('switch'))
  assert(!JSON.stringify(rows).includes('progress'))
  const extras=panelRows(demo,installed,{manage:true,audit:true},{},[
    {id:'p',account:'a',chat:'42',preview:'hello'}
  ],[{at:Date.now(),time:'12:00',account:'a',backend:'web',action:'send',ok:true}])
  assert(Buffer.byteLength(JSON.stringify(extras))<32768)
  if(checker) {
    const r=checker.checkView(panel.view(),{budget:'panel',data:{header:[extras[0]],controls:extras.slice(1)}})
    assert(r.ok && !r.placeholders && !r.truncated,JSON.stringify(r))
  }
})
test('two API starts share one loopback HTTPS service, verified cancellation clears it',async()=>{
  save(demo)
  const a=beginLogin('api'),b=beginLogin('api')
  assert.equal(a,b)
  const result=await a
  try {
    assert.match(result.url,/^https:\/\/127\.0\.0\.1:\d+$/)
    const state=await loginStatus()
    assert.equal(state.status,'need_phone')
    assert(!('instance' in state))
    await cancelLogin('wrong')
    assert.equal(readPortMap().pendingLogin,result.account)
  } finally {await cancelLogin()}
  assert.equal(readPortMap().pendingLogin,null)
  assert.deepEqual(readPortMap().accounts,demo.accounts)
})


test('idle native panel schedules no repeated work; local taps do not re-read account files',async t=>{
  save(demo)
  await requireDeps('bot')
  await delay(0)
  const reads=t.mock.method(fs,'readFileSync')
  const timers=t.mock.method(globalThis,'setTimeout')
  const frames=[]
  const stop=panel.data(scope,data=>frames.push(data))
  try {
    const before=reads.mock.callCount()
    for(let i=0;i<10;i++) assert.equal(await act('manage'),undefined)
    assert.equal(reads.mock.callCount(),before)
    assert.equal(timers.mock.callCount(),0)
    assert.equal(frames.length,11)
    assert.deepEqual(frames[0].header,frames.at(-1).header)
  } finally {stop()}
})

test('native download and retry controls, live percentage and completed detail',async()=>{
  const rows=(deps,ui={})=>panelRows(demo,deps,ui,{})
  assert.match(JSON.stringify(rows({status:{}})),/下载依赖/)
  assert.match(JSON.stringify(rows({status:{state:'error'}})),/重试下载/)
  assert.match(JSON.stringify(rows(installed)),/运行依赖/)
  const bar=rows(installed,{dependencies:true}).find(x=>x.type==='progress')
  assert.equal(bar.value,100)
  save(demo)
  fs.mkdirSync(process.env.DSH_TG_DEPS,{recursive:true})
  const file=path.join(process.env.DSH_TG_DEPS,'install-status.json')
  const write=progress=>fs.writeFileSync(file,JSON.stringify({state:'running',pid:process.pid,message:'下载 Chromium',progress}))
  write(42)
  const frames=[]
  const stop=panel.data(scope,data=>frames.push(data))
  try {
    write(58)
    await delay(1450)
    assert.deepEqual(frames.map(f=>f.controls.find(c=>c.type==='progress').value),[42,58])
    assert.deepEqual(frames[0].header,frames[1].header)
  } finally {stop();fs.unlinkSync(file)}
})

test('native notes preserve the real identity and reject stale submissions',async()=>{
  save(demo)
  const edit=()=>act('remark',{account:'a'})
  const submit=(p,value)=>act(p.action,{values:{[p.fields[0].name]:value}})
  const p=await edit()
  assert.equal(p.type,'prompt')
  assert.match((await submit(p,'频道管理')).toast,/保存/)
  assert.equal(readPortMap().accounts.a.profile_name,'示例')
  assert.equal(view()[0].items[0].title,'频道管理')
  assert.match((await submit(p,'重放')).toast,/失效/)
  await submit(await edit(),'')
  assert.deepEqual(readPortMap(),demo)
  const stale=await edit()
  await act('switch',{account:'b'})
  assert.match((await submit(stale,'错误')).toast,/失效/)
  assert.deepEqual(readPortMap().accounts,demo.accounts)
})

test('API confirmation does not imply a browser download; unmanaged deletion is blocked',async()=>{
  save(demo)
  await requireDeps('bot')
  await act('installDeps',{target:'api'})
  assert.match(JSON.stringify(view()),/Telethon/)
  assert.doesNotMatch(JSON.stringify(view()),/Chromium/)
  await act('cancel')
  assert.match((await act('installDeps',{target:'web',operation:'remove'})).toast,/共享/)
  assert.match((await act('downloadControl',{job:1,action:'cancel'})).toast,/变化/)
})

test('read-only, confirmation, guard and audit state are wired to tools and panel',async()=>{
  save(demo)
  const send={action:'send',chat:'42',text:'hello'}
  await act('manage')
  assert.match((await act('toggleReadOnly')).toast,/开启/)
  await assert.rejects(tools.telegram_web.execute(send),/只读/)
  assert.equal(readPortMap().accounts.a.policy.readOnly,true)
  await act('toggleReadOnly')
  assert.equal(readPortMap().accounts.a.policy.readOnly,false)
  await act('toggleNoManage')
  await assert.rejects(tools.telegram_web.execute({action:'click',selector:'#x'}),/禁止管理/)
  await act('toggleNoManage')
  await act('toggleConfirmSend')
  const pending=await tools.telegram_web.execute(send)
  assert.equal(pending.confirmation_required,true)
  assert.equal(pending.summary.chat,'42')
  const status=await tools.telegram_web.execute({action:'confirm_status'})
  assert.equal(status.pending.length,1)
  assert.match(JSON.stringify(panelRows(readPortMap(),installed,{manage:true},{},safety.readPending(),[])),/待确认/)
  const changed=await tools.telegram_web.execute({...send,text:'changed',confirm_id:pending.confirmation_id})
  assert.match(changed.error,/变化/)
  assert(safety.approvePending(pending.confirmation_id))
  const sameArgs={...send,account:'a'}
  assert.equal(safety.consumePending(pending.confirmation_id,{account:'a',backend:'web',action:'send',args:sameArgs}).ok,true)
  assert.match(safety.consumePending(pending.confirmation_id,{account:'a',backend:'web',action:'send',args:sameArgs}).error,/过期/)
  safety.appendAudit({account:'a',backend:'web',action:'read',ok:true})
  assert.equal(safety.readAudit(1)[0].action,'read')
  const withGuard={...demo,accounts:{...demo.accounts,a:{...demo.accounts.a,guard:{reason:'unknown',at:Date.now()}}}}
  assert.match(JSON.stringify(panelRows(withGuard,installed,{manage:true},{},[],safety.readAudit(8))),/账号已暂停/)
  await safety.setGuard('a',{reason:'unknown'})
  await assert.rejects(tools.telegram_web.execute({action:'send',chat:'42',text:'hello'}),/暂停/)
  await safety.clearGuard('a')
  assert.equal(safety.guardOf(readPortMap().accounts.a),null)
})

test('send ledger prevents duplicate delivery and distinguishes unknown from known failure',()=>{
  const args={action:'send',chat:'42',text:'hello'}
  const hash=safety.hashArgs(args)
  assert.equal(safety.checkSendLedger('a','web','k1',hash),null)
  safety.recordSendLedger('a','web','k1',hash,{status:'sent',result:{message_id:'11',chat:'42'}})
  assert.equal(safety.checkSendLedger('a','web','k1',hash).duplicate,true)
  assert.match(safety.checkSendLedger('a','web','k1',safety.hashArgs({...args,text:'other'})).error,/不匹配/)
  safety.recordSendLedger('a','web','k2',hash,{status:'unknown'})
  assert.equal(safety.checkSendLedger('a','web','k2',hash).outcome,'unknown')
  safety.recordSendLedger('a','web','k3',hash,{status:'failed'})
  assert.equal(safety.checkSendLedger('a','web','k3',hash),null)
})
