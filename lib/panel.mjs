import fs from 'node:fs'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import { BASE } from '../server/runtime.mjs'
import { readPortMap, mutateMap, getAccount, accountBackend, activeAccountOf, isTempAccount } from './accounts.mjs'
import { getDepsState, startInstallDeps, requireDeps, refreshDeps, panelEvents, controlInstall, measureStorage } from './environment.mjs'
import { beginLogin, loginUi, loginStatus, cancelLogin } from './login.mjs'
import { readPending, approvePending, rejectPending, readAudit, policyOf, clearGuard as clearGuardState, guardOf, guardText } from './safety.mjs'
import { parseChat } from '../server/chat.mjs'

const pageSize=6
const labels={web:'网页',api:'API 用户',bot:'机器人'}
const icons={web:'telegram',api:'user',bot:'bot'}
const clip=(v,len=32)=>{
  const chars=Array.from(String(v).replace(/[\x00-\x1f\u202a-\u202e\u2066-\u2069]/gu,' ').trim())
  return chars.length>len ? chars.slice(0,len-1).join('')+'…' : chars.join('')
}
const text=(value,muted=false)=>({type:'text',text:value,...(muted?{tone:'muted'}:{})})
const notice=(value,tone='warn')=>({type:'callout',text:value,tone})
const button=(label,id,icon,args,primary=false)=>({label,icon,action:args?{id,args}:id,style:primary?'primary':'plain'})
const actions=(...items)=>({type:'actions',items})
const title=(map,n)=>clip(map.accounts[n]?.local_note || map.accounts[n]?.profile_name || n,18)
const identity=(n,info)=>JSON.stringify([n,accountBackend(info),info.user_id,info.checked_at,info.profile_name])
const message=e=>e.code?'本地操作失败，请检查存储和权限':clip(e.message || '操作失败',39)

export function panelRows(map,deps,ui,login,pending=[],audit=[]) {
  if(map.enabled===false) return [notice('已停用。登录、账号切换和工具调用已暂停。'),actions(button('启用插件','enable','power',null,true))]
  const current=activeAccountOf(map)
  const names=Object.keys(map.accounts).filter(n=>!isTempAccount(n) && !map.accounts[n].temp && n!==current)
  const rows=[]
  const duplicates=new Set(), seen=new Set()
  for(const n of [current,...names].filter(Boolean)) {
    const label=title(map,n)
    if(seen.has(label)) duplicates.add(label)
    seen.add(label)
  }
  const page=Math.min(Math.max(ui.page || 0,0),Math.max(0,Math.ceil(names.length/pageSize)-1))
  if(current) {
    const items=[current,...names.slice(page*pageSize,(page+1)*pageSize)].map(n=>{
      const info=map.accounts[n], backend=accountBackend(info), name=title(map,n)
      const details=[labels[backend],info.logged_in?'已登录':'未登录']
      if(guardOf(info)) details.push('已暂停')
      if(info.local_note || duplicates.has(name)) details.push(n)
      else if(info.username && name!==`@${info.username}`) details.push('@'+clip(info.username,24))
      const item={title:name,icon:icons[backend],subtitle:details.join(' · '),trailing:n===current?'✓ 当前':'切换'}
      if(n!==current && !ui.busy) item.action={id:'switch',args:{account:n}}
      return item
    })
    rows.push({type:'list',items})
    if(names.length>pageSize) rows.push(actions(...[
      page>0 && button('上一页','page','list',{page:page-1}),
      (page+1)*pageSize<names.length && button('下一页','page','list',{page:page+1})
    ].filter(Boolean)))
  } else rows.push(text('还没有账号'),text('选择登录方式，添加第一个 Telegram 账号。',true))
  const currentInfo=current?map.accounts[current]:null
  const guard=currentInfo?guardOf(currentInfo):null
  if(guard) {
    rows.push(notice(`账号已暂停：${guardText(guard)}。请先手动核实，再恢复。`,'bad'))
    rows.push(actions(button('恢复账号','clearGuard','check',{account:current})))
  }
  if(ui.busy) return [...rows,notice(ui.busy,'info')]
  if(ui.note) rows.push(notice(ui.note.text,ui.note.tone))
  for(const item of pending.slice(0,2)) {
    rows.push(notice(`待确认：${title(map,item.account)} → ${item.chat||'默认频道'}：${item.preview||'发送消息'}`,'info'))
    rows.push(actions(button('批准','approveConfirm','check',{id:item.id},true),button('拒绝','rejectConfirm','clear',{id:item.id})))
  }
  if(ui.confirm && ui.confirm.until>Date.now()) {
    const c=ui.confirm
    if(c.kind==='guard' || c.kind==='install' || current && c.target===identity(current,map.accounts[current])) {
      const description=c.kind==='install'?c.description || '安装所选依赖？':
        c.kind==='guard'?'确认已手动核实上次发送结果？恢复只解除暂停，不会自动重发。':
        `${c.kind==='api'?'退出 Telegram API 会话并移除本机资料':'仅移除本机账号，不撤销服务器授权'}：${title(map,current)}（${current}）`
      rows.push(notice(description))
      rows.push(actions(button('取消','cancel','clear'),button(c.kind==='install'?(c.operation==='remove'?'确认卸载':'确认安装'):c.kind==='guard'?'确认恢复':c.kind==='api'?'确认退出':'确认移除','confirm','check',{id:c.id})))
      return rows
    }
  }
  if(login.active) {
    rows.push(text(login.ready?'登录页已就绪，完成后这里会自动更新。':'正在启动本机登录页…'))
    if(login.ready) rows.push(actions(button('打开登录页','openLogin','external',{instance:login.instance},true),button('取消登录','cancelLogin','clear',{instance:login.instance})))
  } else {
    if(login.error) rows.push(notice(login.error,'bad'))
    const choices=[]
    if(deps.web) choices.push(button('网页登录','add','telegram',null,!current))
    if(deps.bot) choices.push(button(deps.python?'API / 机器人':'机器人登录','apiLogin','bot',null,!current && !deps.web))
    if(choices.length) rows.push(actions(...choices))
  }
  dependencyRows(rows,deps,ui)
  if(ui.manage) {
    if(current) {
      if(ui.prompt!==false) rows.push(actions(button('账号备注','remark','edit',{account:current}),button('默认频道','setDefaultChat','telegram',{account:current})))
      const policy=policyOf(currentInfo)
      rows.push(actions(button(policy.readOnly?'关闭只读':'只读模式','toggleReadOnly','read'),button(policy.confirmSend?'关闭发送确认':'发送前确认','toggleConfirmSend','check')))
      rows.push(actions(button(policy.noManage?'允许管理':'禁止管理','toggleNoManage','settings')))
      rows.push(actions(button(ui.audit?'收起记录':'操作记录','audit','list')))
      if(ui.audit) {
        if(!audit.length) rows.push(text('暂无操作记录',true))
        else rows.push({type:'list',items:audit.slice(0,8).map(entry=>({
          title:`${entry.action} · ${entry.ok?'成功':entry.error==='read_only'?'只读':entry.error==='no_manage'?'禁止管理':entry.error==='paused'?'已暂停':entry.error==='flood'?'限流':entry.error==='unknown'||entry.outcome==='unknown'?'未确认':'失败'}`,
          subtitle:`${title(map,entry.account)||entry.account} · ${entry.time}`,
          icon:entry.ok?'check':'warning',
        }))})
      }
    }
    const items=[]
    if(current && !login.active) items.push(button(accountBackend(map.accounts[current])==='api'?'退出当前账号':'移除本机账号','logout','remove',{account:current}))
    items.push(button('停用插件','disable','power'))
    rows.push(actions(...items),actions(button('收起管理','manage','collapse')))
  } else rows.push(actions(button('账号管理','manage','expand')))
  return rows
}

function dependencyRows(rows,deps,ui) {
  const st=deps.status || {}
  if(deps.running) {
    const percent=Math.min(99,Math.max(0,Math.round(Number(st.progress)||0)))
    const label=st.paused?'已暂停':st.operation==='remove'?'卸载中':'安装依赖'
    rows.push({type:'progress',value:percent,max:100,label:`${label} · ${percent}%`,caption:clip(st.message||'正在准备…',44)})
    if(st.bytes>0) rows.push(text(`压缩包 ${(st.bytes/1048576).toFixed(1)} MB`+(!st.paused && st.speed>0?` · ${(st.speed/1048576).toFixed(2)} MB/s`:''),true))
    if(deps.job && st.operation!=='remove') {
      const control=(label,action,icon)=>button(label,'downloadControl',icon,{job:deps.job,action})
      const buttons=[]
      if(st.step==='browser') buttons.push(st.paused?control('继续','resume','play'):control('暂停','pause','pause'))
      buttons.push(control('取消安装','cancel','stop'))
      rows.push(actions(...buttons))
      if(st.paused) rows.push(text('暂停超过 10 分钟将取消本次安装。',true))
    }
    return
  }
  if(deps.checking) return rows.push(text('正在检查运行依赖…',true))
  const failed=st.state==='error'
  const label=failed?(st.operation==='remove'?'卸载未完成':'重试下载'):deps.installed?'运行依赖':'下载依赖'
  rows.push({type:'list',items:[{title:label,icon:'download',trailing:ui.dependencies?'收起':deps.installed?'已就绪':'按需安装',action:'dependencies'}]})
  if(!ui.dependencies) return
  if(deps.warning) rows.push(notice(deps.warning))
  if(failed || st.state==='cancelled') rows.push(notice(clip(st.error || '上次安装未完成',50)))
  if(deps.installed) rows.push({type:'progress',value:100,max:100,label:'运行环境已就绪',caption:'无需重复下载'})
  for(const target of ['web','api']) {
    const ready=target==='web'?deps.web:deps.python
    const name=target==='web'?'网页 · Chromium':'API · Telethon'
    const action=(label,operation,icon)=>button(label,'installDeps',icon,{target,operation})
    const size=deps.storage?.[target]
    rows.push(text(`${name} · ${ready?'已就绪':'未就绪'}${size?' · '+size:''}`))
    const controls=[ready || deps.managed?.[target]?action('修复','repair','wrench'):action('下载依赖','install','download')]
    if(deps.managed?.[target]) controls.push(action('卸载','remove','remove'))
    rows.push(actions(...controls))
  }
  rows.push(text(deps.bot?'机器人只需 Python，无需下载浏览器。':'机器人需要 Python 3 标准库。',true))
  if(deps.storage) rows.push(text('仅统计插件依赖目录，不含系统或共享环境。',true))
  rows.push(actions(button('重新检查','check','refresh'),button(deps.measuring?'统计中…':'查看占用','storage','storage')))
}

export async function logoutAccount(n,target,runPython) {
  const validate=m=>{
    const info=getAccount(m,n)
    if(activeAccountOf(m)!==n || identity(n,info)!==target || m.pendingLogin===n) throw Error('账号已变化，请重新确认')
    return accountBackend(info)
  }
  const kind=validate(readPortMap())
  if(kind==='api') {
    await requireDeps('python')
    validate(readPortMap())
    const result=await runPython({action:'logout',account:n})
    if(result?.logged_out!==true || result.account!==n) throw Error('服务端退出未确认，已保留本机资料')
  }
  const files=kind==='api'?['.session','.session-journal','.session-wal','.session-shm','.api.json'].map(ext=>path.join(BASE,'tg-api-accounts',n+ext)):
    [kind==='web'?path.join(BASE,'tg-web-accounts',n):path.join(BASE,'tg-bot-accounts',n+'.json')]
  const staged=[]
  await mutateMap((map,rollback)=>{
    validate(map)
    for(const file of files) {
      if(!fs.existsSync(file)) continue
      const tmp=`${file}.removing-${randomUUID()}`
      fs.renameSync(file,tmp)
      rollback(()=>fs.renameSync(tmp,file))
      staged.push(tmp)
    }
    delete map.accounts[n]
    map.activeAccount=activeAccountOf(map) || 'main'
    map.lastAccount=map.activeAccount
    map.pendingLogout=null
  })
  for(const f of staged) {
    try { await fs.promises.rm(f,{recursive:true,force:true}) }
    catch { throw Error('账号已移除，但部分本机资料未能清理') }
  }
}

export function registerPanel(ctx,runPython) {
  const sessions=new Map()
  let busy=''
  const state=scope=>{
    const key=scope?.sessionId || 'features'
    if(!sessions.has(key)) {
      if(sessions.size>=64) sessions.delete(sessions.keys().next().value)
      sessions.set(key,{})
    }
    return sessions.get(key)
  }
  const handlers={
    manage(ui){ui.manage=!ui.manage;ui.dependencies=false;ui.confirm=null},
    dependencies(ui){ui.dependencies=!ui.dependencies;ui.manage=false;ui.confirm=null},
    audit(ui){ui.audit=!ui.audit;ui.manage=true},
    page(ui,args){ui.page=Number.isInteger(args.page)?args.page:0},
    cancel(ui){ui.confirm=null},
    check(ui){ui.dependencies=true;refreshDeps()},
    storage(){measureStorage()},
    downloadControl(ui,{job,action}){controlInstall(action,job)},
    installDeps(ui,{target,operation='install'},map){
      const deps=getDepsState({passive:true})
      target??=deps.web?'api':'web'
      if(!['web','api'].includes(target) || !['install','repair','remove'].includes(operation)) throw Error('请重新选择依赖')
      if(deps.running || deps.checking || loginUi(map).active) throw Error('请先完成当前任务')
      if(operation==='remove' && !deps.managed[target]) throw Error('不能卸载共享依赖')
      const name=target==='web'?'网页环境（Playwright 和 Chromium，约 300 MB）':'API 环境（Telethon 和 qrcode）'
      const description=operation==='remove'?`卸载${name}？仅移除插件专用副本，保留账号。相关功能可能暂时不可用。`:
        `${operation==='repair'?'重新下载并验证':'下载'}${name}？不会安装系统软件。`
      ui.confirm={kind:'install',target,operation,description,id:randomUUID(),until:Date.now()+30000}
    },
    remark(ui,args,map){
      const n=activeAccountOf(map)
      if(!n || args.account!==n) throw Error('当前账号已变化')
      const info=getAccount(map,n)
      const field='note'+randomUUID().replaceAll('-','').slice(0,16)
      ui.edit={kind:'remark',field,n,target:identity(n,info),until:Date.now()+300000}
      return {type:'prompt',action:'saveRemark',title:'账号备注',description:`${clip(n,24)} · 仅本机显示，留空清除`,submitLabel:'保存',
        fields:[{name:field,label:'备注',type:'text',maxLength:24,default:info.local_note || '',placeholder:'例如：频道管理'}]}
    },
    async saveRemark(ui,args){
      const edit=ui.edit
      const values=args.values || args.fields || args
      const raw=values[edit?.field]
      if(args.status==='cancelled') return
      if(!edit || edit.kind!=='remark' || edit.until<Date.now() || typeof raw!=='string') throw Error('备注已失效，请重新编辑')
      ui.edit=null
      if(Array.from(raw).length>24) throw Error('备注最多 24 个字')
      const note=clip(raw,24)
      await mutateMap(m=>{
        const info=getAccount(m,edit.n)
        if(m.enabled===false || activeAccountOf(m)!==edit.n || identity(edit.n,info)!==edit.target) throw Error('账号已变化')
        if(note) info.local_note=note
        else delete info.local_note
      })
      return {toast:note?'备注已保存':'备注已清除'}
    },
    setDefaultChat(ui,args,map){
      const n=activeAccountOf(map)
      if(!n || args.account!==n) throw Error('当前账号已变化')
      const info=getAccount(map,n)
      const field='chat'+randomUUID().replaceAll('-','').slice(0,16)
      ui.edit={kind:'defaultChat',field,n,target:identity(n,info),until:Date.now()+300000}
      return {type:'prompt',action:'saveDefaultChat',title:'默认发送频道',description:'仅用于省略 chat 的发送；留空清除',submitLabel:'保存',
        fields:[{name:field,label:'聊天用户名或数字 ID',type:'text',maxLength:80,default:info.default_chat || '',placeholder:'例如 @channel 或 -1001234567890'}]}
    },
    async saveDefaultChat(ui,args){
      const edit=ui.edit
      const values=args.values || args.fields || args
      const raw=values[edit?.field]
      if(args.status==='cancelled') return
      if(!edit || edit.kind!=='defaultChat' || edit.until<Date.now() || typeof raw!=='string') throw Error('设置已失效，请重新编辑')
      ui.edit=null
      let canonical=''
      if(raw.trim()) {
        const target=parseChat(raw.trim())
        canonical=target.id || '@'+target.username
      }
      await mutateMap(m=>{
        const info=getAccount(m,edit.n)
        if(m.enabled===false || activeAccountOf(m)!==edit.n || identity(edit.n,info)!==edit.target) throw Error('账号已变化')
        if(canonical) info.default_chat=canonical
        else delete info.default_chat
      })
      return {toast:canonical?'默认频道已保存':'默认频道已清除'}
    },
    async toggleReadOnly(ui,args,map){
      const n=activeAccountOf(map)
      if(!n) throw Error('请先添加账号')
      let state=false
      await mutateMap(m=>{
        if(activeAccountOf(m)!==n) throw Error('账号已变化，请重试')
        const info=getAccount(m,n)
        const policy=info.policy&&typeof info.policy==='object'?info.policy:{}
        state=!policy.readOnly
        info.policy={...policy,readOnly:state}
      })
      return {toast:state?'已开启只读模式':'已关闭只读模式'}
    },
    async toggleConfirmSend(ui,args,map){
      const n=activeAccountOf(map)
      if(!n) throw Error('请先添加账号')
      let state=false
      await mutateMap(m=>{
        if(activeAccountOf(m)!==n) throw Error('账号已变化，请重试')
        const info=getAccount(m,n)
        const policy=info.policy&&typeof info.policy==='object'?info.policy:{}
        state=!policy.confirmSend
        info.policy={...policy,confirmSend:state}
      })
      return {toast:state?'已开启发送前确认':'已关闭发送前确认'}
    },
    async toggleNoManage(ui,args,map){
      const n=activeAccountOf(map)
      if(!n) throw Error('请先添加账号')
      let state=false
      await mutateMap(m=>{
        if(activeAccountOf(m)!==n) throw Error('账号已变化，请重试')
        const info=getAccount(m,n)
        const policy=info.policy&&typeof info.policy==='object'?info.policy:{}
        state=!policy.noManage
        info.policy={...policy,noManage:state}
      })
      return {toast:state?'已禁止管理操作':'已允许管理操作'}
    },
    async clearGuard(ui,args,map){
      const n=args.account || activeAccountOf(map)
      if(!n) throw Error('没有账号')
      const info=getAccount(map,n)
      ui.confirm={kind:'guard',account:n,target:identity(n,info),id:randomUUID(),until:Date.now()+30000}
    },
    approveConfirm(ui,args,map){
      const item=readPending().find(entry=>entry.id===args.id)
      const active=activeAccountOf(map)
      if(!item || item.account!==active) throw Error('请切换回该账号再批准')
      if(!approvePending(args.id,active)) throw Error('确认请求已失效')
      return {toast:'已批准，请让助手用同一请求重试'}
    },
    rejectConfirm(ui,args,map){
      const item=readPending().find(entry=>entry.id===args.id)
      const active=activeAccountOf(map)
      if(!item || item.account!==active) throw Error('请切换回该账号再拒绝')
      if(!rejectPending(args.id,active)) throw Error('确认请求已失效')
      return {toast:'已拒绝本次发送'}
    },
    logout(ui,args,map){
      const n=activeAccountOf(map)
      if(args.account!==n || !n) throw Error('当前账号已变化')
      const info=getAccount(map,n)
      const policy=policyOf(info)
      if(policy.readOnly || policy.noManage) throw Error('该账号已开启只读或禁止管理，无法退出')
      ui.confirm={kind:accountBackend(info),target:identity(n,info),id:randomUUID(),until:Date.now()+30000}
    },
    confirm(ui,args,map){
      const c=ui.confirm
      ui.confirm=null
      if(!c || c.id!==args.id || c.until<=Date.now()) throw Error('确认已失效，请重新操作')
      if(c.kind==='guard') {
        const n=c.account
        if(!n || activeAccountOf(map)!==n || identity(n,map.accounts[n])!==c.target) throw Error('账号已变化，请重新操作')
        return clearGuardState(n).then(()=>({toast:'已恢复该账号的操作'}))
      }
      if(c.kind==='install') {
        if(loginUi(map).active) throw Error('请先完成登录')
        startInstallDeps(c.target,c.operation)
        ui.dependencies=true
        return {toast:c.operation==='remove'?'正在卸载':'正在准备安装'}
      }
      const n=activeAccountOf(map)
      busy=c.kind==='api'?'正在向 Telegram 确认退出…':'正在移除本机账号…'
      logoutAccount(n,c.target,runPython).then(()=>{
        ui.manage=false
        ui.note={text:c.kind==='api'?'已退出 API 会话':'已移除本机账号',tone:'good'}
      },e=>{ui.note={text:message(e),tone:'bad'}}).finally(()=>{busy='';update()})
    },
    async switch(ui,args){
      await mutateMap(m=>{
        const n=args.account
        getAccount(m,n)
        m.activeAccount=n;m.lastAccount=n;m.pendingLogout=null
      })
      for(const s of sessions.values()){s.confirm=null;s.edit=null}
      ui.page=0
      return {toast:'已切换当前账号'}
    },
    async openLogin(ui,args,map){
      if(!args.instance || loginUi(map).instance!==args.instance) throw Error('登录页已失效')
      return {link:(await loginStatus()).url}
    },
    async cancelLogin(ui,args,map){
      if(!args.instance || loginUi(map).instance!==args.instance) throw Error('登录任务已变化')
      await cancelLogin(args.instance)
    },
    add(){return open('web')},apiLogin(){return open('api')},
    async enable(){await mutateMap(m=>{m.enabled=true;m.pendingLogout=null})},
    async disable(){
      if(getDepsState({passive:true}).running) throw Error('请先取消或完成安装')
      await mutateMap(m=>{m.enabled=false;m.pendingLogout=null})
      for(const s of sessions.values()){s.confirm=null;s.edit=null;s.manage=false}
      void cancelLogin().catch(()=>{})
    }
  }
  async function open(kind) {
    let timer
    try {
      const result=await Promise.race([beginLogin(kind),new Promise(resolve=>{timer=setTimeout(resolve,350)})])
      return result?{link:result.url}:{toast:'正在启动，稍后点「打开登录页」'}
    } finally {clearTimeout(timer)}
  }

  // Both native entry points share a snapshot and one timer. Idle panels do no work.
  const subscribers=new Set()
  let timer, snapshot
  function update(progressOnly=false) {
    clearTimeout(timer)
    if(!subscribers.size) return
    let next=Infinity
    try {
      const map=progressOnly && snapshot?.map || readPortMap(),login=loginUi(map)
      const deps=map.enabled===false?{}:getDepsState({passive:true})
      let pending=[];try{pending=readPending()}catch{}
      const audit=[...subscribers].some(sub=>sub.ui.audit)?readAudit(8):[]
      snapshot={map,login,deps,pending,audit}
      for(const item of pending) {
        const remaining=Number(item.expiresAt)-Date.now()
        if(remaining>0) next=Math.min(next,remaining)
      }
      if(deps.running) next=Math.min(next,650)
      if(login.active) next=Math.min(next,1000)
    } catch(e) {snapshot={error:message(e)}}
    for(const sub of subscribers) {
      const {ui}=sub
      if(ui.confirm) {
        const remaining=ui.confirm.until-Date.now()
        if(remaining<=0) ui.confirm=null
        else next=Math.min(next,remaining)
      }
      render(sub)
    }
    if(Number.isFinite(next)) {
      const progressOnly=!!snapshot.deps?.running && !snapshot.login.active
      timer=setTimeout(()=>update(progressOnly),next)
      timer.unref?.()
    }
  }
  function render(sub) {
    const {map,login,deps,error,pending=[],audit=[]}=snapshot
    const [header,...controls]=error?[notice(error,'bad'),actions(button('重试','retry','retry'))]:
      panelRows(map,deps,{...sub.ui,busy,prompt:sub.prompt},login,pending,audit)
    // Use separate top-level bindings: the bridge diffs fields, not array elements.
    const data={header:[header],controls}
    const signature=JSON.stringify(data)
    if(signature!==sub.last) {
      sub.emit(data)
      sub.last=signature
    }
  }
  const local=new Set(['manage','dependencies','page','cancel'])
  ctx.dshGo.panel('telegram-web',{
    view:()=>({type:'stack',title:'Telegram 多账号',children:[
      {type:'stack',children:{$:'data.header'}}, {type:'stack',children:{$:'data.controls'}}
    ]}),
    data(scope,emit,caps){
      const sub={ui:state(scope),emit,prompt:caps?.features?.includes('prompt')===true}
      subscribers.add(sub)
      if(subscribers.size===1) panelEvents.on('change',update)
      update()
      return ()=>{
        subscribers.delete(sub)
        if(!subscribers.size) {
          clearTimeout(timer)
          snapshot=null
          panelEvents.off('change',update)
        }
      }
    },
    actions:Object.fromEntries(Object.entries({...handlers,retry(){}}).map(([id,fn])=>[id,async(scope,event)=>{
      const ui=state(scope)
      const lightweight=local.has(id) && snapshot?.map
      try {
        if(busy) throw Error('正在处理账号，请稍候')
        const map=lightweight || readPortMap()
        if(map.enabled===false && id!=='enable') throw Error('插件已停用')
        ui.note=null
        const result=await fn(ui,event?.value||{},map)
        if(lightweight && snapshot?.map) {
          for(const sub of subscribers) if(sub.ui===ui) render(sub)
        } else update()
        return result
      } catch(e){update();return {toast:message(e)}}
    }]))
  })
}
