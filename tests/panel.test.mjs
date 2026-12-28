// SPDX-FileCopyrightText: 2026 zllsyyds
// SPDX-License-Identifier: GPL-3.0-only
import test, { after } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import { spawn, execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { once } from 'node:events'
import { setTimeout as delay } from 'node:timers/promises'

const base=fs.mkdtempSync(path.join(os.tmpdir(),'tg-offline-'))
process.env.DSH_TG_BASE=base
process.env.DSH_TG_DEPS=path.join(base,'deps')
const mapFile=path.join(base,'tg-web-accounts.json')
after(()=>fs.rmSync(base,{recursive:true,force:true}))
const {readPortMap,mutateMap,uniqueName,activeAccountOf}=await import('../lib/accounts.mjs')
const {panelRows}=await import('../lib/panel.mjs')
const {apply,sendLike,fileDigest,fileDigestAsync,previewOf,toolView}=await import('../lib/index.js')
const {beginLogin,loginStatus,cancelLogin}=await import('../lib/login.mjs')
const {getDepsState,requireDeps,refreshDeps,stopOrphanInstall}=await import('../lib/environment.mjs')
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
test('bad JSON, held lock, stale lock recovery and rollback do not lose data',async()=>{
  fs.writeFileSync(mapFile,'{')
  await assert.rejects(mutateMap(()=>{}),/异常/)
  assert.equal(fs.readFileSync(mapFile,'utf8'),'{')
  save(demo)
  let rolledBack=false
  await assert.rejects(mutateMap((m,undo)=>{undo(()=>{rolledBack=true});m.self=m}),/失败/)
  assert(rolledBack)
  // A live owner keeps the lock held.
  fs.mkdirSync(mapFile+'.lock')
  fs.writeFileSync(path.join(mapFile+'.lock','pid'),String(process.pid))
  await assert.rejects(mutateMap(()=>{}),/使用/)
  fs.rmSync(mapFile+'.lock',{recursive:true,force:true})
  // A crashed owner (no pid file, like the Python helper, or a dead pid) is recovered.
  const old=new Date(Date.now()-5000)
  fs.mkdirSync(mapFile+'.lock')
  fs.utimesSync(mapFile+'.lock',old,old)
  await mutateMap(m=>{m.recovered='no-pid'})
  assert.equal(fs.existsSync(mapFile+'.lock'),false)
  fs.mkdirSync(mapFile+'.lock')
  fs.writeFileSync(path.join(mapFile+'.lock','pid'),'2147483647')
  fs.utimesSync(mapFile+'.lock',old,old)
  await mutateMap(m=>{m.recovered='dead-pid'})
  assert.equal(fs.existsSync(mapFile+'.lock'),false)
  assert.equal(readPortMap().recovered,'dead-pid')
  save(demo)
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
// The map is updated before asynchronous profile cleanup finishes. Wait for
// the panel to leave its busy state before exercising the next action.
async function waitForRemoval(account) {
  for (let i=0; i<100; i++) {
    if (!readPortMap().accounts[account] && !JSON.stringify(view()).includes('正在移除本机账号')) return
    await delay(20)
  }
  assert.fail('panel did not finish account removal')
}
test('removal is scoped to selected backend, retaining other files',async()=>{
  save(demo)
  const profile=path.join(base,'tg-web-accounts/a')
  fs.mkdirSync(profile,{recursive:true})
  const other=path.join(base,'tg-bot-accounts/a.json')
  fs.mkdirSync(path.dirname(other),{recursive:true});fs.writeFileSync(other,'{}')
  await act('logout',{account:'a'})
  const confirm=view().at(-1).items.at(-1).action.args
  await act('confirm',confirm)
  await waitForRemoval('a')
  assert.equal(readPortMap().activeAccount,'b')
  assert(!fs.existsSync(profile));assert(fs.existsSync(other))
})
test('removing a bot clears only its recent chats before its name can be reused', async () => {
  save({...demo, activeAccount:'b'})
  const cache=path.join(base,'tg-bot-chats.json')
  fs.writeFileSync(cache, JSON.stringify({b:[{id:42}], other:[{id:75}]}))
  const token=path.join(base,'tg-bot-accounts/b.json')
  fs.mkdirSync(path.dirname(token), {recursive:true})
  fs.writeFileSync(token, '{}')
  await act('logout',{account:'b'})
  const confirm=view().at(-1).items.at(-1).action.args
  await act('confirm',confirm)
  await waitForRemoval('b')
  assert(!readPortMap().accounts.b)
  assert(!fs.existsSync(token))
  assert.deepEqual(JSON.parse(fs.readFileSync(cache,'utf8')), {other:[{id:75}]})
  save(demo)
})

test('multi-state views fit native panel budget with usable partial installs',async()=>{
  const many={accounts:Object.fromEntries(Array.from({length:55},(_,i)=>['模拟'+i,{profile_name:'很长的名字'.repeat(10),backend:'api'}])),activeAccount:'模拟52'}
  const variants=[
    [{accounts:{}},installed,{},{}],[many,installed,{page:1,accounts:true,manage:true},{}],
    [demo,{running:true,status:{progress:57}}, {},{}],[demo,{bot:true,status:{state:'error'}},{adding:true},{}],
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
  const accountList=rows.find(row=>row.type==='list')
  assert.equal(accountList.items.length,7)
  assert.match(accountList.items[0].subtitle,/模拟52/)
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
    assert.match(result.url,/^https:\/\/127\.0\.0\.1:\d+\/\?token=[0-9a-f]+$/)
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
  assert.doesNotMatch(JSON.stringify(rows(installed)),/运行依赖/)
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
  assert.equal(view().find(row=>row.type==='list').items[0].title,'频道管理')
  assert.match((await submit(p,'重放')).toast,/失效/)
  await submit(await edit(),'')
  assert.deepEqual(readPortMap(),demo)
  const stale=await edit()
  await act('switch',{account:'b'})
  assert.match((await submit(stale,'错误')).toast,/失效/)
  assert.deepEqual(readPortMap().accounts,demo.accounts)
})

test('empty prompt fields are treated as blank and can clear saved settings',async()=>{
  save({enabled:true,activeAccount:'a',accounts:{a:{backend:'web',logged_in:true,profile_name:'示例',local_note:'旧备注',default_chat:'@old'}}})
  const remark=await act('remark',{account:'a'})
  const clearedNote=await act(remark.action,{submitted:true,values:{}})
  assert.match(clearedNote.toast,/备注已清除/)
  assert.equal(readPortMap().accounts.a.local_note,undefined)
  const chat=await act('setDefaultChat',{account:'a'})
  const clearedChat=await act(chat.action,{submitted:true,values:{}})
  assert.match(clearedChat.toast,/默认频道已清除/)
  assert.equal(readPortMap().accounts.a.default_chat,undefined)
  const mirrors=await act('mirrors')
  const saved=await act('saveMirrors',{submitted:true,values:{[mirrors.fields[0].name]:'https://registry.npmmirror.com'}})
  assert.match(saved.toast,/下载源已保存/)
  const {readDepsMirrors}=await import('../server/runtime.mjs')
  assert.equal(readDepsMirrors().npmRegistry,'https://registry.npmmirror.com')
  await act('mirrors')
  const clearedAll=await act('saveMirrors',{submitted:true,values:{}})
  assert.match(clearedAll.toast,/已恢复内置下载源/)
  assert.equal(readDepsMirrors().npmRegistry,'')
  const {effectiveDepsMirrors}=await import('../server/runtime.mjs')
  assert.equal(effectiveDepsMirrors().npmRegistry,'https://registry.npmmirror.com')
  assert.equal(effectiveDepsMirrors().pipIndexUrl,'https://pypi.tuna.tsinghua.edu.cn/simple')
  assert.equal(effectiveDepsMirrors().playwrightHost,'https://npmmirror.com/mirrors/playwright')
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
  // Bot sends use the local Python already available offline, so the confirmation
  // flow can be exercised without a browser runtime.
  await act('switch',{account:'b'})
  await act('toggleConfirmSend')
  const pending=await tools.telegram_bot.execute({...send,account:'b'})
  assert.equal(pending.confirmation_required,true)
  assert.equal(pending.summary.chat,'42')
  const status=await tools.telegram_bot.execute({action:'confirm_status',account:'b'})
  assert.equal(status.pending.length,1)
  assert.match(JSON.stringify(panelRows(readPortMap(),installed,{manage:true},{},safety.readPending(),[])),/待确认/)
  const changed=await tools.telegram_bot.execute({...send,account:'b',text:'changed',confirm_id:pending.confirmation_id})
  assert.match(changed.error,/变化/)
  assert(safety.approvePending(pending.confirmation_id))
  const item=safety.readPending().find(entry=>entry.id===pending.confirmation_id)
  const sameArgs={...send,account:'b'}
  assert.equal(safety.consumePending(pending.confirmation_id,{account:'b',backend:'bot',action:'send',args:sameArgs,identity:item.identity,fileSha256:item.fileSha256}).ok,true)
  assert.match(safety.consumePending(pending.confirmation_id,{account:'b',backend:'bot',action:'send',args:sameArgs,identity:item.identity,fileSha256:item.fileSha256}).error,/过期/)
  safety.appendAudit({account:'a',backend:'web',action:'read',ok:true})
  assert.equal(safety.readAudit(1)[0].action,'read')
  await act('switch',{account:'a'})
  const current=readPortMap()
  const withGuard={...current,accounts:{...current.accounts,a:{...current.accounts.a,guard:{reason:'unknown',at:Date.now()}}}}
  assert.match(JSON.stringify(panelRows(withGuard,installed,{manage:true},{},[],safety.readAudit(8))),/账号已暂停/)
  await safety.setGuard('a',{reason:'unknown'})
  await assert.rejects(tools.telegram_web.execute({action:'send',chat:'42',text:'hello'}),/暂停/)
  await safety.clearGuard('a')
  assert.equal(safety.guardOf(readPortMap().accounts.a),null)
})

test('pending confirmations for another account stay visible and can be approved without switching',async()=>{
  await requireDeps('bot')
  save({enabled:true,activeAccount:'a',accounts:{
    a:{backend:'web',logged_in:true},
    b:{backend:'bot',logged_in:true,user_id:7,checked_at:'id',policy:{confirmSend:true}},
  }})
  const send={action:'send',account:'b',chat:'42',text:'hello'}
  const pending=await tools.telegram_bot.execute(send)
  assert.equal(pending.confirmation_required,true)
  const rows=panelRows(readPortMap(),installed,{manage:false},{},safety.readPending(),[])
  assert.match(JSON.stringify(rows),/待确认/)
  assert(safety.approvePending(pending.confirmation_id))
  const item=safety.readPending().find(entry=>entry.id===pending.confirmation_id)
  const consumed=safety.consumePending(pending.confirmation_id,{
    account:'b',backend:'bot',action:'send',args:send,activeAccount:'a',
    identity:item.identity,fileSha256:item.fileSha256,
  })
  assert.equal(consumed.ok,true)
})

test('approving in the panel runs the stored action and reports the sent message id',async()=>{
  await requireDeps('bot')
  const {registerPanel}=await import('../lib/panel.mjs')
  let panel2
  const ran=[]
  registerPanel({dshGo:{panel:(_,p)=>{panel2=p}}},()=>{},()=>{},async id=>{
    ran.push(id)
    return {ok:true,message:{message_id:321}}
  })
  save({enabled:true,activeAccount:'b',accounts:{
    b:{backend:'bot',logged_in:true,user_id:7,checked_at:'id',policy:{confirmSend:true}},
  }})
  const send={action:'send',account:'b',chat:'42',text:'hello'}
  const pending=await tools.telegram_bot.execute(send)
  assert.equal(pending.confirmation_required,true)
  const result=await panel2.actions.approveConfirm(scope,{value:{id:pending.confirmation_id}})
  assert.deepEqual(ran,[pending.confirmation_id])
  assert.match(result.toast,/已批准并发送.*321/)
  safety.rejectPending(pending.confirmation_id)
})

test('management operations require separate approval when confirmManage is enabled',async()=>{
  await requireDeps('bot')
  save({enabled:true,activeAccount:'b',accounts:{
    b:{backend:'bot',logged_in:true,user_id:7,checked_at:'id',policy:{}},
  }})
  const toggled=await act('toggleConfirmManage')
  assert.match(toggled.toast,/开启管理操作前确认/)
  assert.equal(readPortMap().accounts.b.policy.confirmManage,true)
  const ban=await tools.telegram_bot.execute({action:'ban_chat_member',account:'b',chat:'42',user_id:99})
  assert.equal(ban.confirmation_required,true)
  assert.match(ban.summary.preview,/封禁成员/)
  const item=safety.readPending().find(entry=>entry.id===ban.confirmation_id)
  assert(item)
  assert(safety.approvePending(ban.confirmation_id))
  const consumed=safety.consumePending(ban.confirmation_id,{
    account:'b',backend:'bot',action:'ban_chat_member',
    args:{action:'ban_chat_member',account:'b',chat:'42',user_id:99},
    identity:item.identity,fileSha256:item.fileSha256,
  })
  assert.equal(consumed.ok,true)
  assert.equal(safety.isManaging('web','click'),true)
  assert.match(previewOf({action:'click',selector:'#leave-channel'}),/点击 #leave-channel/)
})

test('a supplied confirm_id is rejected even after confirmation policy is turned off',async()=>{
  await requireDeps('bot')
  save({enabled:true,activeAccount:'b',accounts:{b:{backend:'bot',logged_in:true,policy:{}}}})
  const result=await tools.telegram_bot.execute({action:'send',account:'b',chat:'42',text:'x',confirm_id:'no-such-id'})
  assert.match(result.error,/不存在或已过期/)
})

test('audit records include target and result summaries and render readable labels',()=>{
  safety.appendAudit({account:'a',backend:'web',action:'delete',ok:true,target:'聊天 群 · 消息 1,2',result:'消息 1'})
  safety.appendAudit({account:'a',backend:'web',action:'click',ok:false,error:'no_manage',target:'选择器 #leave'})
  const records=safety.readAudit(2)
  assert.equal(records[0].target,'选择器 #leave')
  assert.equal(records[0].error,'no_manage')
  assert.equal(records[1].target,'聊天 群 · 消息 1,2')
  assert.equal(records[1].result,'消息 1')
  const rows=panelRows(demo,installed,{manage:true,audit:true},{},[],safety.readAudit(2))
  const json=JSON.stringify(rows)
  assert.match(json,/点击/)
  assert.match(json,/禁止管理/)
  assert.match(json,/删除/)
  assert.match(json,/消息 1/)
})

test('detailed log redacts secrets and exports a JSONL copy from the panel button',async()=>{
  save(demo)
  const dir=path.join(base,'detailed-log-export')
  process.env.DSH_TG_LOG_DIR=dir
  try {
    safety.appendDetailedLog({
      type:'helper',event:'error',account:'a',backend:'web',action:'send',
      error:'api_hash=secret-value',stderr:'bot 123456789:ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghi failed Authorization: Bearer topsecret',
      durationMs:12,
    })
    const logFile=path.join(base,'tg-detailed.jsonl')
    const text=fs.readFileSync(logFile,'utf8')
    assert.match(text,/"stderr"/)
    assert.match(text,/"durationMs":12/)
    assert(!text.includes('ABCDEFGHIJKLMNOPQRSTUVWXYZ'))
    assert(!text.includes('secret-value'))
    assert(!text.includes('topsecret'))
    const exported=await act('exportDetailedLog')
    assert.match(exported.toast,/详细日志已导出/)
    const files=fs.readdirSync(dir).filter(name=>name.startsWith('telegram-detailed-log-'))
    assert(files.length>=1)
    const out=fs.readFileSync(path.join(dir,files.sort().at(-1)),'utf8')
    assert.match(out,/bot \[token\] failed/)
    assert.match(out,/"type":"export"/)
  } finally {
    delete process.env.DSH_TG_LOG_DIR
  }
})

test('send ledger prevents duplicate delivery and distinguishes unknown from known failure',()=>{
  const args={action:'send',chat:'42',text:'hello'}
  const hash=safety.hashArgs(args)
  assert.equal(safety.hashArgs({...args,allowComposer:true}),safety.hashArgs({...args,allowComposer:false}))
  assert.equal(safety.checkSendLedger('a','web','k1',hash),null)
  safety.recordSendLedger('a','web','k1',hash,{status:'sent',result:{message_id:'11',chat:'42'}})
  assert.equal(safety.checkSendLedger('a','web','k1',hash).duplicate,true)
  assert.match(safety.checkSendLedger('a','web','k1',safety.hashArgs({...args,text:'other'})).error,/不匹配/)
  safety.recordSendLedger('a','web','k2',hash,{status:'unknown'})
  assert.equal(safety.checkSendLedger('a','web','k2',hash).outcome,'unknown')
  safety.recordSendLedger('a','web','k3',hash,{status:'failed'})
  assert.equal(safety.checkSendLedger('a','web','k3',hash),null)
})

test('stale safety locks without pid or with a dead pid are reclaimed',()=>{
  const lock=path.join(base,'tg-pending.lock')
  try { fs.rmSync(lock,{recursive:true,force:true}) } catch {}
  const old=new Date(Date.now()-5000)
  fs.mkdirSync(lock)
  fs.utimesSync(lock,old,old)
  const item=safety.createPending({account:'stale',backend:'web',action:'send',args:{action:'send',chat:'1',text:'x'},summary:{chat:'1',preview:'x',identity:'id',fileSha256:''}})
  assert(item.id)
  assert.equal(fs.existsSync(lock),false)
  fs.mkdirSync(lock)
  fs.writeFileSync(path.join(lock,'pid'),'2147483647')
  fs.utimesSync(lock,old,old)
  assert(safety.rejectPending(item.id))
  assert.equal(fs.existsSync(lock),false)
})

test('pending entries deduplicate, cap unapproved items, expire on read and verify identity and file hash',()=>{
  const pendingFile=path.join(base,'tg-pending-confirm.json')
  try { fs.unlinkSync(pendingFile) } catch {}
  const mk=text=>safety.createPending({account:'p',backend:'api',action:'send',args:{action:'send',chat:'1',text,file:'f'},summary:{chat:'1',preview:text,identity:'id-1',fileSha256:'abc'}})
  const first=mk('same')
  const duplicate=mk('same')
  assert.equal(duplicate.id,first.id)
  const second=mk('other')
  mk('third')
  assert.throws(()=>mk('fourth'),/待确认发送过多/)
  assert(safety.approvePending(first.id))
  const fourth=mk('fourth')
  assert.notEqual(fourth.id,first.id)
  assert.throws(()=>mk('fifth'),/待确认发送过多/)
  const args={action:'send',chat:'1',text:'other',file:'f'}
  assert(safety.approvePending(second.id))
  assert.match(safety.consumePending(second.id,{account:'p',backend:'api',action:'send',args,identity:'wrong',fileSha256:'abc'}).error,/身份/)
  assert.match(safety.consumePending(second.id,{account:'p',backend:'api',action:'send',args,identity:'id-1',fileSha256:'wrong'}).error,/文件/)
  const ok=safety.consumePending(second.id,{account:'p',backend:'api',action:'send',args,identity:'id-1',fileSha256:'abc'})
  assert.equal(ok.ok,true)
  assert.equal(ok.fileSha256,'abc')
  const data=JSON.parse(fs.readFileSync(pendingFile,'utf8'))
  for(const id of Object.keys(data.items)) data.items[id].expiresAt=Date.now()-1
  fs.writeFileSync(pendingFile,JSON.stringify(data))
  assert.equal(safety.readPending().length,0)
  assert.deepEqual(JSON.parse(fs.readFileSync(pendingFile,'utf8')).items,{})
})
test('approval requires the live panel-process signature and rejects forged approved flags',()=>{
  const pendingFile=path.join(base,'tg-pending-confirm.json')
  try { fs.unlinkSync(pendingFile) } catch {}
  const args={action:'send',chat:'1',text:'x'}
  const item=safety.createPending({account:'p',backend:'bot',action:'send',args,summary:{chat:'1',preview:'x',identity:'id',fileSha256:''}})
  const data=JSON.parse(fs.readFileSync(pendingFile,'utf8'))
  data.items[item.id].approved=true
  data.items[item.id].approvedAt=Date.now()
  data.items[item.id].approvalSig='forged'
  fs.writeFileSync(pendingFile,JSON.stringify(data))
  const current=safety.readPending().find(entry=>entry.id===item.id)
  assert.equal(safety.isPendingApproved(current),false)
  const rejected=safety.consumePending(item.id,{account:'p',backend:'bot',action:'send',args,identity:'id',fileSha256:''})
  assert.equal(rejected.confirmation_required,true)
  const rows=panelRows(readPortMap(),installed,{manage:false},{},safety.readPending(),[])
  assert.match(JSON.stringify(rows),/待确认/)
  const childCode=`import { approvePending } from ${JSON.stringify(new URL('../lib/safety.mjs',import.meta.url).href)}; console.log('child-approved',approvePending(${JSON.stringify(item.id)}))`
  const childOut=execFileSync(process.execPath,['--input-type=module','-e',childCode],{env:{...process.env,DSH_TG_BASE:base},encoding:'utf8'})
  assert.match(childOut,/child-approved true/)
  assert.equal(safety.isPendingApproved(safety.readPending().find(entry=>entry.id===item.id)),false)
  assert.equal(safety.consumePending(item.id,{account:'p',backend:'bot',action:'send',args,identity:'id',fileSha256:''}).confirmation_required,true)
  assert(safety.approvePending(item.id))
  assert.equal(safety.isPendingApproved(safety.readPending().find(entry=>entry.id===item.id)),true)
  assert.equal(safety.consumePending(item.id,{account:'p',backend:'bot',action:'send',args,identity:'id',fileSha256:''}).ok,true)
})

test('forward and file sends are send-like for preview, hashing and pending checks',async()=>{
  assert.equal(sendLike('api','forward'),true)
  assert.equal(sendLike('api','send'),true)
  assert.equal(sendLike('bot','forward'),false)
  assert.equal(sendLike('web','forward'),false)
  assert.equal(sendLike('api','edit'),false)
  const file=path.join(base,'send.txt')
  fs.writeFileSync(file,'hello')
  const expected=createHash('sha256').update('hello').digest('hex')
  assert.equal(fileDigest({file}),expected)
  assert.equal(await fileDigestAsync({file}),expected)
  assert.equal(fileDigest({file:path.join(base,'missing.txt')}),'missing')
  assert.equal(fileDigest({}),'')
  assert.equal(previewOf({action:'forward',chat:'1',to:'2',message_id:9}),'转发 1 → 2，消息 9')
  const short=previewOf({action:'send',file,text:'说明文字'})
  assert.match(short,/send\.txt/)
  assert.match(short,/\d+ 字节/)
  assert.match(short,/说明：说明文字/)
  assert.match(previewOf({action:'send',file,text:'长'.repeat(300)}),/说明已截断/)
  const forward=safety.createPending({account:'api-x',backend:'api',action:'forward',args:{action:'forward',chat:'1',to:'2',message_id:9},summary:{chat:'1',preview:'x',identity:'id',fileSha256:''}})
  assert.equal(forward.action,'forward')
  assert.equal(forward.identity,'id')
  assert.equal(forward.fileSha256,'')
  const filePending=safety.createPending({account:'api-x',backend:'api',action:'send',args:{action:'send',chat:'1',file},summary:{chat:'1',preview:'x',identity:'id-1',fileSig:'5:1',fileSha256:expected}})
  assert.equal(filePending.fileSha256,expected)
  assert(safety.rejectPending(forward.id))
  assert(safety.rejectPending(filePending.id))
})

test('attachment preview keeps the filename and size through bot confirmation in a deep directory',async t=>{
  const dir=path.join(base,'tg-uploads','a'.repeat(64),'b'.repeat(64))
  fs.mkdirSync(dir,{recursive:true})
  const file=path.join(dir,'会议记录📎.txt')
  fs.writeFileSync(file,'hello')
  save({enabled:true,activeAccount:'b',accounts:{
    b:{backend:'bot',logged_in:true,policy:{confirmSend:true}},
  }})
  t.after(()=>save(demo))
  const send={action:'send',account:'b',chat:'42',file,text:'附件说明'}
  const pending=await tools.telegram_bot.execute(send)
  assert.equal(pending.confirmation_required,true)
  t.after(()=>safety.rejectPending(pending.confirmation_id))
  const item=safety.readPending().find(p=>p.id===pending.confirmation_id)
  assert.equal(item.args.file,file)
  assert.equal(item.fileSha256,createHash('sha256').update('hello').digest('hex'))
  assert.equal(item.preview,pending.summary.preview)
  assert.match(item.preview,/会议记录📎\.txt · 5 字节；说明：附件说明$/)
  const rows=panelRows(readPortMap(),installed,{},{},[item],[])
  assert.ok(JSON.stringify(rows).includes(item.preview))
})

test('attachment preview preserves both ends of a long Unicode filename and the caption warning',()=>{
  const file=path.join(base,'报告'+'📎A'.repeat(44)+'终稿.tar.gz')
  fs.writeFileSync(file,'')
  const preview=previewOf({action:'send',file,text:'🌍'.repeat(250)})
  assert.match(preview,/^文件 报告.+….+终稿\.tar\.gz · 0 字节；说明：🌍+…（说明已截断）$/u)
  assert.equal(Array.from(preview).length,160)
  assert.ok(preview.isWellFormed())
})

test('attachment preview keeps short paths and reports missing files even under long paths',t=>{
  const file=path.join('missing'.repeat(24),'资料\n.pdf')
  const preview=previewOf({action:'send',file})
  assert.match(preview,/资料 \.pdf · 文件不存在$/)
  assert.ok(Array.from(preview).length<=100)
  const short=path.join(path.parse(base).root,'demo.zip')
  t.mock.method(fs,'statSync',()=>({size:1234567890}))
  assert.equal(previewOf({file:short}),`文件 ${short} · 1234567890 字节`)
})

test('tools refuse accounts that are still logging in',async()=>{
  save({enabled:true,activeAccount:'a',accounts:{a:{backend:'web',logged_in:false,logging_in:true}}})
  await assert.rejects(tools.telegram_web.execute({action:'status'}),/正在登录/)
  await assert.rejects(tools.telegram_web.execute({action:'send',chat:'1',text:'x'}),/正在登录/)
  await assert.rejects(tools.telegram_web.execute({action:'confirm_status'}),/正在登录/)
  save(demo)
})
test('bot schema includes message_id, uploads are restricted and stale login offers cleanup',async()=>{
  assert(tools.telegram_bot.parameters.properties.message_id)
  assert(tools.telegram_api.parameters.properties.file.description.includes('DSH-Go'))
  save({enabled:true,activeAccount:'b',accounts:{b:{logged_in:true,profile_name:'bot',backend:'bot'}}})
  const outside=path.join(base,'outside.txt')
  fs.writeFileSync(outside,'x')
  await assert.rejects(tools.telegram_bot.execute({action:'send',account:'b',chat:'1',text:'hi',file:outside}),/允许的上传目录/)
  const rows=panelRows({...demo,activeAccount:'a'},installed,{}, {active:false,stale:true,account:'a',instance:'x'},[],[])
  assert.match(JSON.stringify(rows),/清理登录状态/)
  save(demo)
})
test('cancelling a new explicit web login removes its empty profile directory',async()=>{
  const profile=path.join(base,'tg-web-accounts','fresh-name')
  fs.mkdirSync(profile,{recursive:true})
  const instance='abc123def456'
  save({enabled:true,activeAccount:null,pendingLogin:'fresh-name',accounts:{'fresh-name':{backend:'web',port:59999,instance,ready:false,temp:true,logging_in:true}}})
  await cancelLogin(instance)
  assert.equal(readPortMap().accounts['fresh-name'],undefined)
  assert.equal(fs.existsSync(profile),false)
})
test('new panel sections and tool result cards fit native view budgets',async()=>{
  const checker=process.env.DSH_VIEW_CHECK && await import(process.env.DSH_VIEW_CHECK)
  const png='data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII='
  const qrRows=panelRows(demo,installed,{qr:{src:png,instance:'inst',at:Date.now()}},
    {active:true,ready:true,instance:'inst',account:'a'},[],[])
  assert.match(JSON.stringify(qrRows),/"type":"image"/)
  const apiMap={...demo,accounts:{...demo.accounts,c:{backend:'api',logged_in:false,logging_in:true}}}
  const apiRows=panelRows(apiMap,installed,{}, {active:true,ready:true,instance:'inst',account:'c'},[],[])
  assert(!JSON.stringify(apiRows).includes('显示二维码'))
  assert(JSON.stringify(apiRows).includes('打开登录页'))
  if(checker) {
    const r=checker.checkView(panel.view(),{budget:'panel',data:{header:[qrRows[0]],controls:qrRows.slice(1)}})
    assert(r.ok,JSON.stringify(r))
  }
  const apiDemo={enabled:true,activeAccount:'c',accounts:{c:{backend:'api',logged_in:true,profile_name:'API号'}}}
  const cIdentity=JSON.stringify(['c','api',null,null,'API号'])
  const rich=panelRows(apiDemo,{...installed,mirrors:{npmRegistry:'https://registry.npmmirror.com'}},
    {manage:true,dependencies:true,
      chatPicker:{account:'c',identity:cIdentity,loading:false,warning:'机器人使用了 webhook，无法读取最新会话；显示本地记录',chats:[{id:-1001,title:'频道',username:'chan'},{id:42,title:'私聊'}]},
      health:{account:'c',identity:cIdentity,data:{profile_name:'API号',twofa:true,session_updated_at:'2026-12-26T00:00:00Z'}},
      unread:{account:'c',identity:cIdentity,data:{total:3,chats:[{title:'群',unread:3,mentions:1}]}}},
    {active:false},[],[])
  assert.match(JSON.stringify(rich),/两步验证已开启/)
  assert.match(JSON.stringify(rich),/未读汇总：3 条/)
  assert.match(JSON.stringify(rich),/下载源：自定义/)
  assert.match(JSON.stringify(rich),/导出账号备份/)
  assert.match(JSON.stringify(rich),/频道/)
  assert.match(JSON.stringify(rich),/pickDefaultChat/)
  assert.match(JSON.stringify(rich),/webhook/)
  assert.match(JSON.stringify(rich),/"id":"rateLimit","args":\{"account":"c"\}/)
  assert.match(JSON.stringify(rich),/"id":"quietHours","args":\{"account":"c"\}/)
  const webManage=panelRows(demo,installed,{manage:true},{active:false},[],[])
  assert(JSON.stringify(webManage).includes('未读汇总仅支持 API / 机器人账号'))
  assert(!JSON.stringify(webManage).includes('"id":"unread"'))
  const legacyUnread=panelRows(apiDemo,installed,
    {manage:true,unread:{account:'c',identity:cIdentity,data:{chats:[{title:'旧格式群',count:2}]}}},
    {active:false},[],[])
  assert.match(JSON.stringify(legacyUnread),/旧格式群/)
  assert.match(JSON.stringify(legacyUnread),/2 条/)
  assert(!JSON.stringify(legacyUnread).includes('undefined'))
  if(checker) {
    const r=checker.checkView(panel.view(),{budget:'panel',data:{header:[rich[0]],controls:rich.slice(1)}})
    assert(r.ok,JSON.stringify(r))
  }
  const cards=[
    ['api',{action:'send',chat:'@x',text:'hi'},{ok:true,message_id:12}],
    ['api',{action:'search_all',query:'q'},{ok:true,messages:[{id:1,chat_title:'群',sender_name:'A',text:'hello'}]}],
    ['api',{action:'download',chat:'@x',message_id:1},{ok:true,path:'/sdcard/Download/DSH-Go/a.png',size:123}],
    ['api',{action:'export_chat',chat:'@x',format:'html'},{ok:true,path:'/sdcard/Download/DSH-Go/x.html',count:10,bytes:456,chat:{title:'群'}}],
    ['api',{action:'unread'},{ok:true,total:3,chats:[{title:'群',unread:3}]}],
    ['bot',{action:'health'},{ok:true,profile_name:'Ada',twofa:true}],
  ]
  for(const [tool,args,value] of cards) {
    const meta=toolView(tool,args,value)
    assert(meta['dsh-go/view'],`missing card for ${args.action}`)
    if(checker) {
      const r=checker.checkView(meta['dsh-go/view'],{budget:'toolCard'})
      assert(r.ok,`${args.action}: ${JSON.stringify(r)}`)
    }
  }
})
test('health, unread, backup prompts and mirror settings work from the panel',async()=>{
  save(demo)
  const assertPrompt=prompt=>{
    assert.equal(prompt.type,'prompt')
    assert(Array.from(prompt.title).length<=24)
    if(prompt.description) assert(Array.from(prompt.description).length<=80)
    if(prompt.submitLabel) assert(Array.from(prompt.submitLabel).length<=12)
    assert(Array.isArray(prompt.fields) && prompt.fields.length>=1 && prompt.fields.length<=3)
    const seen=new Set()
    for(const field of prompt.fields){
      assert.match(field.name,/^[A-Za-z0-9][A-Za-z0-9_.-]{0,31}$/)
      assert(!seen.has(field.name)); seen.add(field.name)
      assert(['text','number','toggle','select'].includes(field.type))
      assert(Array.from(field.label).length>=1 && Array.from(field.label).length<=24)
      if(field.placeholder) assert(Array.from(field.placeholder).length<=40)
      if(field.type==='text' && field.maxLength!==undefined) assert(field.maxLength>=1 && field.maxLength<=500)
    }
  }
  assertPrompt(await act('remark',{account:'a'}))
  assertPrompt(await act('setDefaultChat',{account:'a'}))
  const health=await act('health',{account:'a'})
  assert.match(health.toast,/健康检查/)
  assert.match(JSON.stringify(view()),/本机 profile/)
  const unread=await act('unread',{account:'a'})
  assert.match(unread.toast,/网页版不支持未读/)
  const prompt=await act('mirrors')
  assertPrompt(prompt)
  const names=prompt.fields.map(field=>field.name)
  const saved=await act('saveMirrors',{values:{
    [names[0]]:'https://registry.npmmirror.com',
    [names[1]]:'https://pypi.org/simple',
    [names[2]]:'https://example.com/playwright',
  }})
  assert.match(saved.toast,/下载源已保存/)
  const {readDepsMirrors}=await import('../server/runtime.mjs')
  assert.equal(readDepsMirrors().npmRegistry,'https://registry.npmmirror.com')
  const bad=await act('mirrors')
  const badNames=bad.fields.map(field=>field.name)
  const badSave=await act('saveMirrors',{values:{[badNames[0]]:'ftp://bad',[badNames[1]]:'',[badNames[2]]:''}})
  assert.match(badSave.toast,/http/)
  const backupPrompt=await act('exportBackup')
  assertPrompt(backupPrompt)
  const backupNames=backupPrompt.fields.map(field=>field.name)
  const short=await act('saveBackupExport',{values:{[backupNames[0]]:'123',[backupNames[1]]:''}})
  assert.match(short.toast,/至少 6/)
  process.env.DSH_TG_BACKUP_DIR=path.join(base,'backups')
  try {
    const mismatchPrompt=await act('exportBackup')
    const mismatchNames=mismatchPrompt.fields.map(field=>field.name)
    const mismatch=await act('saveBackupExport',{values:{[mismatchNames[0]]:'secret-pass',[mismatchNames[1]]:'different-pass'}})
    assert.match(mismatch.toast,/不一致/)
    const prompt2=await act('exportBackup')
    const names2=prompt2.fields.map(field=>field.name)
    const exported=await act('saveBackupExport',{values:{[names2[0]]:'secret-pass',[names2[1]]:'secret-pass',[names2[2]]:''}})
    assert.match(exported.toast,/备份已导出/)
    assert.match(exported.toast,/密码强度/)
    assert(fs.readdirSync(path.join(base,'backups')).some(name=>name.startsWith('telegram-backup-')))
    const {readBackupStatus}=await import('../lib/backup.mjs')
    const status=readBackupStatus()
    assert(status && status.exists && status.accounts>=2)
    assert.match(JSON.stringify(panelRows(readPortMap(),installed,{manage:true,manageSection:'data'},{},[],[])),/最近备份/)
    const backupFile=path.join(base,'backups',fs.readdirSync(path.join(base,'backups')).find(name=>name.startsWith('telegram-backup-')))
    const importPrompt=await act('importBackup')
    assertPrompt(importPrompt)
    const importNames=importPrompt.fields.map(field=>field.name)
    assert.match(importPrompt.fields[0].placeholder,/telegram-backup/)
    const cancelled=await act('saveBackupImport',{submitted:false})
    assert.equal(cancelled,undefined)
    const imported=await act('saveBackupImport',{submitted:true,values:{
      [importNames[0]]:backupFile,
      [importNames[1]]:'secret-pass',
    }})
    assert.match(imported.toast,/备份导入完成/)
  } finally {
    delete process.env.DSH_TG_BACKUP_DIR
  }
})
test('export_chat preview and pending confirmation work like a protected action',()=>{
  assert.equal(sendLike('api','export_chat'),false)
  assert.match(previewOf({action:'export_chat',chat:'@x',format:'html',limit:50}),/导出 @x 为 HTML，最多 50 条/)
  const args={action:'export_chat',chat:'@x',format:'json'}
  const item=safety.createPending({account:'api-export-test',backend:'api',action:'export_chat',args,
    summary:{chat:'@x',preview:'导出 @x 为 JSON',identity:'id',fileSha256:''}})
  assert.equal(item.action,'export_chat')
  assert(safety.approvePending(item.id))
  const ok=safety.consumePending(item.id,{account:'api-export-test',backend:'api',action:'export_chat',args,identity:'id',fileSha256:''})
  assert.equal(ok.ok,true)
})

test('policy changes made while waiting for the account lock apply before sending',async()=>{
  save({enabled:true,activeAccount:'b',accounts:{b:{backend:'bot',logged_in:true}}})
  let release
  const held=new Promise(resolve=>{release=resolve})
  const lock=safety.withAccountLock('b',()=>held)
  const call=tools.telegram_bot.execute({action:'send',account:'b',chat:'42',text:'hello'})
    .then(value=>({value}),error=>({error}))
  await delay(100)
  await mutateMap(map=>{map.accounts.b.policy={confirmSend:true}})
  release()
  await lock
  const outcome=await call
  assert.equal(outcome.error,undefined,outcome.error?.message)
  const result=outcome.value
  assert.equal(result.confirmation_required,true)
  assert.equal(result.summary.chat,'42')
  const pending=safety.pendingForAccount('b')
  assert.equal(pending.length,1)
  assert(safety.rejectPending(pending[0].id))
  save(demo)
})

test('forward uses confirmation, identity and idempotency like send',async()=>{
  const fake=path.join(base,'fake-python')
  fs.writeFileSync(fake,`#!/bin/sh
if [ "$1" = "-B" ] && [ "$2" = "-c" ]; then
  printf 'bot\\napi\\n'
  exit 0
fi
cat >/dev/null
printf '%s\\n' '{"ok":true,"messages":[{"id":55}],"chat":"42"}'
`,{mode:0o700})
  const end=Date.now()+15000
  while(getDepsState({passive:true}).checking && Date.now()<end) await delay(20)
  process.env.DSH_TG_PYTHON=fake
  refreshDeps()
  while(Date.now()<end) {
    const deps=getDepsState({passive:true})
    if(!deps.checking && deps.python) break
    await delay(20)
  }
  assert.equal(getDepsState({passive:true}).python,true)
  try {
    save({enabled:true,activeAccount:'api',accounts:{api:{backend:'api',logged_in:true,user_id:777,checked_at:'2026-01-01T00:00:00Z',policy:{confirmSend:true}}}})
    const forward={action:'forward',chat:'42',to:'99',message_id:7,idempotency_key:'fwd-1'}
    await assert.rejects(tools.telegram_api.execute({action:'forward',chat:'42',message_id:7}),/to/)
    const first=await tools.telegram_api.execute({...forward,account:'api'})
    assert.equal(first.confirmation_required,true)
    const again=await tools.telegram_api.execute({...forward,account:'api'})
    assert.equal(again.confirmation_id,first.confirmation_id)
    const unapproved=await tools.telegram_api.execute({...forward,account:'api',confirm_id:first.confirmation_id})
    assert.equal(unapproved.confirmation_required,true)
    assert.equal(safety.approvePending(first.confirmation_id),true)
    const sent=await tools.telegram_api.execute({...forward,account:'api',confirm_id:first.confirmation_id})
    assert.equal(sent.ok,true)
    const second=await tools.telegram_api.execute({...forward,account:'api'})
    assert.equal(second.confirmation_required,true)
    assert.equal(safety.approvePending(second.confirmation_id),true)
    const duplicate=await tools.telegram_api.execute({...forward,account:'api',confirm_id:second.confirmation_id})
    assert.equal(duplicate.ok,true)
    assert.equal(duplicate.duplicate,true)
    const changed={...forward,to:'98',account:'api'}
    const third=await tools.telegram_api.execute(changed)
    assert.equal(third.confirmation_required,true)
    assert.equal(safety.approvePending(third.confirmation_id),true)
    const mismatch=await tools.telegram_api.execute({...changed,confirm_id:third.confirmation_id})
    assert.match(mismatch.error,/不匹配/)
  } finally {
    delete process.env.DSH_TG_PYTHON
    save(demo)
  }
})

test('orphan install status can be stopped without touching the current process',async()=>{
  const statusFile=path.join(process.env.DSH_TG_DEPS,'install-status.json')
  fs.mkdirSync(process.env.DSH_TG_DEPS,{recursive:true})
  const write=value=>fs.writeFileSync(statusFile,JSON.stringify(value))
  try {
    write({state:'running',pid:process.pid})
    assert.equal(stopOrphanInstall(),false)
    write({state:'running',pid:0})
    assert.equal(stopOrphanInstall(),false)
    write({state:'running',pid:2147483647})
    assert.equal(stopOrphanInstall(),false)
    write({state:'done',pid:process.pid})
    assert.equal(stopOrphanInstall(),false)
    const child=spawn(process.execPath,['-e','setInterval(()=>{},1000)'],{detached:true,stdio:'ignore'})
    try {
      const start=fs.readFileSync(`/proc/${child.pid}/stat`,'utf8')
      const pidStart=start.slice(start.lastIndexOf(')')+2).split(' ')[19]||''
      write({state:'running',pid:child.pid,pidStart:'0'})
      assert.equal(stopOrphanInstall(),false)
      write({state:'running',pid:child.pid,pidStart})
      assert.equal(stopOrphanInstall(),true)
      let timer
      try {
        await Promise.race([once(child,'exit'),new Promise((_,reject)=>{timer=setTimeout(()=>reject(new Error('orphan was not stopped')),3000)})])
      } finally { clearTimeout(timer) }
    } finally {
      try { process.kill(-child.pid,'SIGKILL') } catch {}
    }
  } finally {
    try { fs.unlinkSync(statusFile) } catch {}
  }
})

test('global pause blocks mutating tools and clears pending confirmations',async()=>{
  save({enabled:true,activeAccount:'b',accounts:{b:{backend:'bot',logged_in:true,user_id:7,checked_at:'id',profile_name:'示例',policy:{confirmSend:true}}}})
  await requireDeps('bot')
  const pending=await tools.telegram_bot.execute({action:'send',account:'b',chat:'42',text:'hello'})
  assert.equal(pending.confirmation_required,true)
  assert.equal(safety.readPending().length,1)
  assert.match((await act('toggleGlobalPause')).toast,/已紧急暂停/)
  assert.equal(readPortMap().globalPause,true)
  assert.match(JSON.stringify(panelRows(readPortMap(),installed,{manage:false},{},[],[])),/"value":"已暂停"/)
  assert.deepEqual(safety.readPending(),[])
  assert.equal((await tools.telegram_bot.execute({action:'confirm_status',account:'b'})).ok,true)
  await assert.rejects(tools.telegram_bot.execute({action:'send',account:'b',chat:'42',text:'hello'}),/全局暂停/)
  assert.match((await act('toggleGlobalPause')).toast,/已恢复/)
  assert.equal(readPortMap().globalPause,false)
  save(demo)
})

test('send rate limits and quiet hours are configurable and enforced',async()=>{
  save({enabled:true,activeAccount:'b',accounts:{b:{backend:'bot',logged_in:true,user_id:7,checked_at:'id',profile_name:'示例'}}})
  await requireDeps('bot')
  const prompt=await act('rateLimit',{account:'b'})
  assert.equal(prompt.type,'prompt')
  assert.equal(prompt.fields.length,3)
  assert.equal(prompt.fields[0].type,'number')
  assert.match((await act(prompt.action,{submitted:true,values:{[prompt.fields[0].name]:1}})).toast,/已保存/)
  assert.equal(readPortMap().accounts.b.policy.maxPerHour,1)
  safety.recordSendRate('b',Date.now())
  await assert.rejects(tools.telegram_bot.execute({action:'send',account:'b',chat:'42',text:'x'}),/每小时发送次数已达上限/)
  assert.equal(safety.guardOf(readPortMap().accounts.b).reason,'rate')
  assert.match(JSON.stringify(panelRows(readPortMap(),installed,{manage:true,manageSection:'safety'},{},[],[])),/本小时 1\/1/)
  const quiet=await act('quietHours',{account:'b'})
  assert.equal(quiet.type,'prompt')
  assert.match((await act(quiet.action,{submitted:true,values:{[quiet.fields[0].name]:'23:00-07:00'}})).toast,/已保存/)
  assert.equal(readPortMap().accounts.b.policy.quietHours,'23:00-07:00')
  const fixed=new Date(2026,0,1,12,0,0).getTime()
  safety.recordSendRate('rate-check',fixed)
  assert.equal(safety.checkSendRate('rate-check',{minIntervalSec:5},fixed+1000).reason,'interval')
  assert.equal(safety.checkSendRate('rate-check',{maxPerDay:1},fixed+1000).reason,'daily')
  assert.equal(safety.checkSendRate('rate-check',{maxPerHour:1},fixed+1000).reason,'hourly')
  assert.equal(safety.checkSendRate('rate-check',{maxPerHour:1},fixed+3600001).ok,true)
  assert.equal(safety.checkSendRate('quiet-check',{quietHours:'23:00-07:00'},new Date(2026,0,1,23,30).getTime()).reason,'quiet')
  assert.equal(safety.checkSendRate('quiet-check',{quietHours:'23:00-07:00'},new Date(2026,0,1,12,0).getTime()).ok,true)
  save(demo)
})

test('recent chat picker lists chats and sets the default chat',async()=>{
  const {registerPanel}=await import('../lib/panel.mjs')
  let p2
  registerPanel({dshGo:{panel:(_,p)=>{p2=p}}},async()=>({ok:true,chats:[
    {id:-1001,title:'频道',username:'chan',type:'Channel'},
    {id:42,title:'私聊',type:'User'},
  ]}),()=>({ok:true,chats:[]}),()=>{})
  save({enabled:true,activeAccount:'api',accounts:{api:{backend:'api',logged_in:true,user_id:7,checked_at:'id',profile_name:'API'}}})
  const s={sessionId:'picker-test'}
  assert.match((await p2.actions.recentChats(s,{value:{account:'api'}})).toast,/最近会话已读取/)
  await p2.actions.manage(s,{})
  let rows=[]
  const stop=p2.data(s,d=>{rows=[...d.header,...d.controls]},{features:['prompt']})
  stop()
  assert.match(JSON.stringify(rows),/频道/)
  assert.match(JSON.stringify(rows),/pickDefaultChat/)
  assert.match((await p2.actions.recentChats(s,{value:{account:'api',refresh:true}})).toast,/最近会话已读取/)
  rows=[]
  const stop2=p2.data(s,d=>{rows=[...d.header,...d.controls]},{features:['prompt']})
  stop2()
  assert.match(JSON.stringify(rows),/频道/)
  const search=await p2.actions.searchChats(s,{value:{account:'api'}})
  assert.equal(search.type,'prompt')
  assert.match((await p2.actions.saveChatSearch(s,{value:{submitted:true,values:{[search.fields[0].name]:'私聊'}}})).toast,/已筛选/)
  rows=[]
  const stop3=p2.data(s,d=>{rows=[...d.header,...d.controls]},{features:['prompt']})
  stop3()
  assert.match(JSON.stringify(rows),/筛选：私聊/)
  assert.doesNotMatch(JSON.stringify(rows),/title":"频道"/)
  assert.match((await p2.actions.clearChatSearch(s,{value:{account:'api'}})).toast,/已清除搜索/)
  assert.match((await p2.actions.pickDefaultChat(s,{value:{account:'api',target:'@chan'}})).toast,/默认频道已设为/)
  assert.equal(readPortMap().accounts.api.default_chat,'@chan')
  assert.equal((await p2.actions.copyDefaultChat(s,{value:{account:'api'}})).copy,'@chan')
  save(demo)
})

test('leave is exposed as a managed action for API and bot tools',()=>{
  assert.equal(safety.isManaging('api','leave'),true)
  assert.equal(safety.isManaging('bot','leave'),true)
  assert.equal(safety.isMutating('api','leave'),true)
  assert.match(previewOf({action:'leave',chat:'@example'}),/退出 @example/)
  assert(tools.telegram_api.parameters.properties.action.enum.includes('leave'))
  assert(tools.telegram_bot.parameters.properties.action.enum.includes('leave'))
})

test('web manual send detection ignores navigation and counts new own messages',async()=>{
  const {manualSendDetected}=await import('../server/cli.mjs')
  assert.equal(manualSendDetected({chatId:'1',lastId:'10'},{chatId:'1',lastId:'11'}),true)
  assert.equal(manualSendDetected({chatId:'1',lastId:'10'},{chatId:'1',lastId:'-1'}),true)
  assert.equal(manualSendDetected({chatId:'1',lastId:'10'},{chatId:'1',lastId:'10'}),false)
  assert.equal(manualSendDetected({chatId:'1',lastId:'10'},{chatId:'2',lastId:'11'}),false)
  assert.equal(manualSendDetected({chatId:'1',lastId:''},{chatId:'1',lastId:'1'}),true)
})

test('bot manual chat add refreshes the recent chat picker',async()=>{
  const {registerPanel}=await import('../lib/panel.mjs')
  let p3
  const runBot=async args=>args.action==='remember_chat'
    ? {ok:true,chat:{id:-100,title:'手动群'}}
    : {ok:true,chats:[{id:-100,title:'手动群'}],warning:'机器人使用了 webhook，显示本地记录'}
  registerPanel({dshGo:{panel:(_,p)=>{p3=p}}},()=>{},runBot,()=>{})
  save({enabled:true,activeAccount:'b',accounts:{b:{backend:'bot',logged_in:true,user_id:7,checked_at:'id',profile_name:'机器人'}}})
  const s={sessionId:'bot-add'}
  const prompt=await p3.actions.addBotChat(s,{value:{account:'b'}})
  assert.equal(prompt.type,'prompt')
  const result=await p3.actions.saveBotChat(s,{value:{submitted:true,values:{[prompt.fields[0].name]:'@manual'}}})
  assert.match(result.toast,/最近会话已读取/)
  await p3.actions.manage(s,{})
  let rows=[]
  const stop=p3.data(s,d=>{rows=[...d.header,...d.controls]},{features:['prompt']})
  stop()
  assert.match(JSON.stringify(rows),/手动群/)
  assert.match(JSON.stringify(rows),/手动添加会话/)
  save(demo)
})

test('management groups show only the selected section',()=>{
  const map={enabled:true,activeAccount:'a',accounts:{a:{backend:'api',logged_in:true,profile_name:'API'}}}
  const rows=section=>JSON.stringify(panelRows(map,installed,{manage:true,manageSection:section},{},[],[]))
  assert.match(rows('account'),/最近会话/)
  assert.doesNotMatch(rows('account'),/发送频率/)
  assert.match(rows('safety'),/发送频率/)
  assert.doesNotMatch(rows('safety'),/最近会话/)
  assert.match(rows('tools'),/健康检查/)
  assert.doesNotMatch(rows('tools'),/导出账号备份/)
  assert.match(rows('data'),/导出账号备份/)
  assert.doesNotMatch(rows('data'),/发送频率/)
  assert.match(rows(null),/账号管理/)
  assert.doesNotMatch(rows(null),/发送频率/)
})

test('recent chat picker shows more than six chats',async()=>{
  const {registerPanel}=await import('../lib/panel.mjs')
  let p4
  const chats=Array.from({length:8},(_,i)=>({id:100+i,title:`会话${i}`,type:'Channel'}))
  registerPanel({dshGo:{panel:(_,p)=>{p4=p}}},async()=>({ok:true,chats}),()=>({ok:true,chats:[]}),()=>{})
  save({enabled:true,activeAccount:'api',accounts:{api:{backend:'api',logged_in:true,user_id:7,checked_at:'id',profile_name:'API'}}})
  const s={sessionId:'picker-more'}
  await p4.actions.recentChats(s,{value:{account:'api'}})
  await p4.actions.manage(s,{})
  let rows=[]
  const stop=p4.data(s,d=>{rows=[...d.header,...d.controls]},{features:['prompt']})
  stop()
  assert.match(JSON.stringify(rows),/更多/)
  assert.doesNotMatch(JSON.stringify(rows),/title":"会话7"/)
  assert.match((await p4.actions.moreChats(s,{value:{account:'api'}})).toast,/已显示 12 条/)
  rows=[]
  const stop2=p4.data(s,d=>{rows=[...d.header,...d.controls]},{features:['prompt']})
  stop2()
  assert.match(JSON.stringify(rows),/title":"会话7"/)
  save(demo)
})

test('security presets apply grouped policy flags and keep rate limits',async()=>{
  save({enabled:true,activeAccount:'a',accounts:{a:{backend:'web',logged_in:true,profile_name:'示例',policy:{maxPerHour:5,quietHours:'23:00-07:00'}}}})
  assert.match((await act('presetPolicy',{account:'a',preset:'readonly'})).toast,/只读策略/)
  let policy=readPortMap().accounts.a.policy
  assert.equal(policy.readOnly,true)
  assert.equal(policy.noManage,true)
  assert.equal(policy.confirmSend,true)
  assert.equal(policy.confirmManage,true)
  assert.equal(policy.maxPerHour,5)
  assert.equal(policy.quietHours,'23:00-07:00')
  await act('presetPolicy',{account:'a',preset:'standard'})
  policy=readPortMap().accounts.a.policy
  assert.equal(policy.readOnly,false)
  assert.equal(policy.noManage,false)
  assert.equal(policy.confirmSend,true)
  assert.equal(policy.confirmManage,false)
  await act('presetPolicy',{account:'a',preset:'cautious'})
  assert.equal(readPortMap().accounts.a.policy.confirmManage,true)
  save(demo)
})

test('account rows show safety badges and audit supports filters',()=>{
  const map={enabled:true,activeAccount:'a',accounts:{a:{backend:'web',logged_in:true,profile_name:'示例',policy:{readOnly:true,confirmSend:true,noManage:true,confirmManage:true}}}}
  const list=JSON.stringify(panelRows(map,installed,{}, {},[],[]))
  for(const label of ['只读','发送确认','禁止管理','管理确认']) assert.match(list,new RegExp(label))
  const now=Date.now()
  const entries=Array.from({length:10},(_,i)=>({at:now-i,time:`12:0${i}`,account:'a',backend:'web',action:i===0?'send':i===1?'click':'send',ok:i!==1,target:i===1?'#x':'聊天 群'}))
  const failed=JSON.stringify(panelRows(demo,installed,{manage:true,manageSection:'tools',audit:true,auditFilter:'failed'},{},[],entries))
  assert.match(failed,/点击/)
  assert.doesNotMatch(failed,/12:00 · 发送/)
  const sent=JSON.stringify(panelRows(demo,installed,{manage:true,manageSection:'tools',audit:true,auditFilter:'send'},{},[],entries))
  assert.match(sent,/12:00 · 发送/)
  assert.doesNotMatch(sent,/12:01 · 点击/)
  const all=JSON.stringify(panelRows(demo,installed,{manage:true,manageSection:'tools',audit:true,auditLimit:8},{},[],entries))
  assert.match(all,/更多记录/)
})

test('account search filters the account list',async()=>{
  const map={enabled:true,activeAccount:'a',accounts:{
    a:{backend:'web',logged_in:true,profile_name:'示例',local_note:'频道管理'},
    b:{backend:'api',logged_in:true,profile_name:'其他',username:'foo'},
    c:{backend:'bot',logged_in:true,profile_name:'测试'},
    d:{backend:'web',logged_in:true,profile_name:'第四个'},
  }}
  const small=panelRows({...map,accounts:{a:map.accounts.a,b:map.accounts.b,c:map.accounts.c}},installed,{}, {},[],[])
  assert(!JSON.stringify(small).includes('搜索账号'))
  const rows=panelRows(map,installed,{accounts:true,accountQuery:'foo'},{},[],[])
  const accountList=rows.find(row=>row.type==='list')
  assert.equal(accountList.items.length,1)
  assert.match(accountList.items[0].title,/其他/)
  assert.match(JSON.stringify(rows),/清除搜索/)
  save(map)
  const prompt=await act('searchAccounts')
  assert.equal(prompt.type,'prompt')
  const saved=await act(prompt.action,{submitted:true,values:{[prompt.fields[0].name]:'频道'}})
  assert.match(saved.toast,/已筛选账号/)
  assert.match(JSON.stringify(view()),/筛选：频道/)
  assert.match((await act('clearAccountSearch')).toast,/已清除账号搜索/)
  assert.equal(JSON.stringify(view()).includes('筛选：频道'),false)
  save(demo)
})

test('bot health displays webhook state, pending updates and last error',()=>{
  const map={enabled:true,activeAccount:'b',accounts:{b:{backend:'bot',logged_in:true,profile_name:'机器人'}}}
  const id=JSON.stringify(['b','bot',undefined,undefined,'机器人'])
  const rows=panelRows(map,installed,{manage:true,manageSection:'tools',health:{account:'b',identity:id,data:{
    profile_name:'机器人',
    webhook:{url:'https://example.com/hook',pending_update_count:2,last_error_message:'Connection failed',last_error_date:1700000000},
  }}},{active:false},[],[])
  const json=JSON.stringify(rows)
  assert.match(json,/webhook 已开启/)
  assert.match(json,/待处理更新 2/)
  assert.match(json,/webhook 最近错误：Connection failed/)
})
test('backup panel pages through local problems and warns before export',async()=>{
  const accounts=Object.fromEntries(Array.from({length:6},(_,i)=>['missing'+i,{backend:'bot',logged_in:true}]))
  save({enabled:true,accounts,activeAccount:'missing0'})
  assert.match((await act('backupCheck')).toast,/6 个账号资料不全/)
  const issues=()=>view().find(r=>r.type==='list' && r.items[0]?.subtitle?.includes('Token'))
  assert.equal(issues().items.length,4)
  await act('backupPage',{start:4})
  assert.deepEqual(issues().items.map(x=>x.title),['missing4','missing5'])
  assert.match((await act('exportBackup')).description,/6 个账号资料不全/)
  assert.equal(issues().items[0].title,'missing0')
  save(demo)
})

test('compact home keeps switching, login options and dependency repair reachable',()=>{
  const rows=(ui={},map=demo,deps=installed)=>panelRows(map,deps,ui,{})
  const home=rows()
  assert.equal(home[0].items.length,1)
  assert.equal(home[0].items[0].action,'accounts')
  assert.doesNotMatch(JSON.stringify(home),/运行依赖|网页登录|API \/ 机器人/)
  assert.match(JSON.stringify(home),/紧急暂停所有账号/)
  assert.match(JSON.stringify(rows({accounts:true})),/"id":"switch"/)
  assert.match(JSON.stringify(rows({adding:true})),/网页登录.*API \/ 机器人/)
  assert.match(JSON.stringify(rows({},{accounts:{}})),/网页登录/)
  assert.match(JSON.stringify(rows({manage:true,manageSection:'data'})),/运行依赖/)
  assert.match(JSON.stringify(rows({},demo,{...installed,status:{state:'error'}})),/重试下载/)
  assert.match(JSON.stringify(rows({},demo,{...installed,warning:'异常'})),/检查运行依赖/)
  assert.match(JSON.stringify(rows({dependencies:true})),/重新检查/)
})

test('picker search understands @ and hides unavailable prompts',()=>{
  const map={...demo,accounts:{...demo.accounts,c:{username:'friend'},d:{}}}
  const rows=panelRows(map,installed,{accounts:true,accountQuery:'@Frie'},{})
  assert.match(JSON.stringify(rows),/当前账号/)
  assert.equal(rows.find(r=>r.type==='list').items[0].action.args.account,'c')
  const old=panelRows(map,installed,{accounts:true,prompt:false,accountQuery:'no-match'},{})
  assert.equal(old.find(r=>r.type==='list').items.length,4)
  assert.doesNotMatch(JSON.stringify(old),/搜索账号/)
})

test('native picker collapses and clears the search on switch',async()=>{
  save({...demo,accounts:{...demo.accounts,c:{},d:{}}})
  const target={sessionId:'picker'}
  const tap=(id,value)=>panel.actions[id](target,{value})
  let rows
  const stop=panel.data(target,data=>{rows=[...data.header,...data.controls]})
  try {
    await tap('accounts')
    const prompt=await tap('searchAccounts')
    await tap(prompt.action,{values:{[prompt.fields[0].name]:'b'}})
    await tap('switch',{account:'b'})
    assert.doesNotMatch(JSON.stringify(rows),/筛选：|清除搜索/)
    assert.equal(rows[0].items.length,1)
    await tap('accounts')
    assert.equal(rows.find(r=>r.type==='list').items.length,4)
  } finally {stop();save(demo)}
})

test('list switches are idempotent and old controls cannot change the newly selected account',async()=>{
  save(demo)
  try {
    const rows=panelRows(demo,installed,{manage:true,manageSection:'safety'},{})
    const controls=rows.find(r=>r.type==='list' && r.items.length===4)
    for(const {action} of controls.items){
      await act(action.id,action.args)
      await act(action.id,action.args)
    }
    assert.deepEqual(readPortMap().accounts.a.policy,{readOnly:true,confirmManage:true,noManage:true,confirmSend:true})
    const updated=panelRows(readPortMap(),installed,{manage:true,manageSection:'safety'},{})
    assert.match(JSON.stringify(updated),/✓ 只读/)
    await act('switch',{account:'b'})
    for(const {action} of controls.items) assert.match((await act(action.id,action.args)).toast,/账号已变化/)
    assert.equal(readPortMap().accounts.b.policy,undefined)
  } finally {save(demo)}
})

test('replaying the emergency pause button cannot resume sending',async()=>{
  save(demo)
  try {
    await act('toggleGlobalPause',{paused:true})
    await act('toggleGlobalPause',{paused:true})
    assert.equal(readPortMap().globalPause,true)
    await act('toggleGlobalPause',{paused:false})
    assert.equal(readPortMap().globalPause,false)
  } finally {save(demo)}
})

test('requests stay above the picker, paged and disambiguated even for identical names',()=>{
  const requests=Array.from({length:90},(_,i)=>({id:String(i),action:'forward',account:'b',chat:'from',args:{to:'@target'},preview:'转发'+i}))
  const full=panelRows(demo,installed,{accounts:true},{},requests)
  assert.match(full[0].text,/待确认.*示例（b）.*@target/)
  assert.equal(full.flatMap(row=>row.items||[]).filter(b=>b.action?.id==='approveConfirm').length,3)
  assert.ok(Buffer.byteLength(JSON.stringify(full))<32768)
  const last=panelRows(demo,installed,{requestStart:99},{},requests)
  assert.equal(last[1].text,'转发87')
  assert.match(JSON.stringify(last),/上一组/)
})

test('approval in progress has no second approve or misleading reject action',async()=>{
  const {registerPanel}=await import('../lib/panel.mjs')
  save(demo)
  let instance,frame,finish,count=0
  const work=new Promise(resolve=>{finish=resolve})
  registerPanel({dshGo:{panel:(_,p)=>{instance=p}}},null,null,async()=>{count++;return work})
  const item=safety.createPending({account:'a',backend:'web',action:'send',args:{text:'offline'},summary:{chat:'42',preview:'offline'}})
  const tap=id=>instance.actions[id](scope,{value:{id:item.id}})
  const stop=instance.data(scope,data=>{frame=JSON.stringify(data)})
  try {
    const first=tap('approveConfirm')
    assert.match(frame,/正在执行/)
    assert.doesNotMatch(frame,/approveConfirm|rejectConfirm/)
    assert.equal(safety.approvePending(item.id),false)
    assert.match((await tap('approveConfirm')).toast,/已批准/)
    assert.match((await tap('rejectConfirm')).toast,/无法撤销/)
    finish({ok:true})
    await first
    assert.equal(count,1)
  } finally {finish({ok:true});stop();safety.rejectPending(item.id)}
})

test('QR hint matches the panel refresh cadence',()=>{
  const rows=panelRows(demo,installed,{qr:{instance:'q',src:'data:image/png;base64,AA=='}},{active:true,account:'a',instance:'q',ready:true})
  assert.match(JSON.stringify(rows),/15 秒刷新/)
})

test('unknown and failed deliveries never produce a successful receipt, even after the fast timeout',async()=>{
  const {registerPanel}=await import('../lib/panel.mjs')
  save(demo)
  for(const slow of [false,true]){
    let instance,frame
    registerPanel({dshGo:{panel:(_,p)=>{instance=p}}},null,null,async()=>{
      if(slow) await delay(870)
      return {ok:false,outcome:slow?'unknown':'failed'}
    })
    const item=safety.createPending({account:'a',backend:'web',action:'send',args:{text:'receipt'},summary:{chat:'42'}})
    const stop=instance.data(scope,data=>{frame=JSON.stringify(data)})
    try {
      const reply=await instance.actions.approveConfirm(scope,{value:{id:item.id}})
      assert.doesNotMatch(reply.toast,/已发送|已批准并发送/)
      if(slow) for(let i=0;i<50 && !frame.includes('结果未确认');i++) await delay(20)
      assert.match(frame,slow?/结果未确认.*勿重复操作/:/执行失败/)
      assert.doesNotMatch(frame,/已批准并发送/)
    } finally {stop();safety.rejectPending(item.id)}
  }
})
