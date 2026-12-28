// SPDX-FileCopyrightText: 2026 zllsyyds
// SPDX-License-Identifier: GPL-3.0-only
import fs from 'node:fs'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import { BASE, writeDepsMirrors } from '../server/runtime.mjs'
import { readPortMap, mutateMap, getAccount, accountBackend, activeAccountOf, isTempAccount, API_FILE_SUFFIXES } from './accounts.mjs'
import { getDepsState, startInstallDeps, requireDeps, refreshDeps, panelEvents, controlInstall, measureStorage, stopOrphanInstall } from './environment.mjs'
import { beginLogin, loginUi, cancelLogin, loginQr as fetchLoginQr } from './login.mjs'
import { readPending, approvePending, revokeApproval, rejectPending, isPendingApproved, readAudit, appendDetailedLog, readDetailedLogText, policyOf, clearGuard as clearGuardState, guardOf, guardText, withAccountLock, clearPending, sendLimitsOf, sendRateUsage, MAX_SEND_QUOTA, parseQuietHours, isManaging } from './safety.mjs'
import { checkBackupAccounts, exportBackup, importBackup, readBackupStatus } from './backup.mjs'
import { parseChat } from '../server/chat.mjs'

const pageSize=6
const presets={
  standard:{readOnly:false,confirmSend:true,noManage:false,confirmManage:false},
  cautious:{readOnly:false,confirmSend:true,noManage:false,confirmManage:true},
  readonly:{readOnly:true,confirmSend:true,noManage:true,confirmManage:true},
}
const switches=[
  ['readOnly','只读模式','toggleReadOnly','read'],
  ['confirmSend','发送前确认','toggleConfirmSend','check'],
  ['noManage','禁止管理','toggleNoManage','settings'],
  ['confirmManage','管理操作前确认','toggleConfirmManage','check'],
]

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
const pendingIdentity=info=>JSON.stringify([info?.user_id ?? null,info?.checked_at ?? ''])
const message=e=>e.code?'本地操作失败，请检查存储和权限':clip(e.message || '操作失败',39)
const clockText=ms=>{
  const d=new Date(ms), now=new Date(), pad=n=>String(n).padStart(2,'0')
  const date=d.toDateString()===now.toDateString()?'':`${pad(d.getMonth()+1)}-${pad(d.getDate())} `
  return `${date}${pad(d.getHours())}:${pad(d.getMinutes())}`
}
const sizeText=bytes=>{
  const n=Number(bytes)||0
  if(n>=1048576) return `${(n/1048576).toFixed(1)} MB`
  if(n>=1024) return `${Math.round(n/1024)} KB`
  return `${n} B`
}
const passwordStrength=value=>{
  const text=String(value||'')
  const length=Array.from(text).length
  const classes=[/[a-z]/,/[A-Z]/,/\d/,/[^a-zA-Z0-9]/].filter(re=>re.test(text)).length
  if(length>=12&&classes>=3) return '强'
  if(length>=8&&classes>=2) return '中'
  return '弱'
}
const requirePrompt=ui=>{ if(ui?.prompt===false) throw Error('当前 App 不支持弹窗输入，请更新 App') }
const auditActions={
  send:'发送',read:'读取',edit:'编辑',delete:'删除',pin:'置顶',unpin:'取消置顶',forward:'转发',
  promote:'设置管理员',demote:'取消管理员',mute:'禁言',ban:'封禁',unban:'解封',kick:'移出',
  ban_chat_member:'封禁成员',unban_chat_member:'解封成员',leave:'退出',react:'回应',download:'下载',
  export_chat:'导出聊天',search:'搜索',search_all:'全局搜索',chats:'会话列表',unread:'未读汇总',
  status:'状态',whoami:'账号信息',health:'健康检查',members:'成员列表',admins:'管理员列表',
  chat_info:'会话信息',my_rights:'我的权限',get_updates:'读取更新',get_chat:'读取会话',
  get_chat_member:'读取成员',get_chat_administrators:'读取管理员',click:'点击',type:'输入',press:'按键',
  goto:'打开页面',screenshot:'截图',confirm_status:'确认状态',
}
const auditActionName=action=>auditActions[action]||action||'操作'
const auditStatus=entry=>{
  if(entry.ok) return '成功'
  if(entry.outcome==='unknown') return '结果未确认'
  if(entry.outcome==='duplicate') return '重复跳过'
  return ({
    read_only:'只读拦截',no_manage:'禁止管理',paused:'已暂停',flood:'限流',unknown:'结果未确认',
    confirm_required:'等待确认',confirm_rejected:'确认未通过',idempotency_rejected:'幂等拒绝',
    duplicate:'重复跳过',failed:'失败',rate_limit:'频率限制',global_pause:'全局暂停',
  })[entry.error]||'失败'
}
// Native panel handlers must return within 3 seconds. Run potentially slow
// work for a short grace period, then detach it and let the panel update when
// it finishes instead of timing out and contributing to plugin degradation.
function fastOutcome(promise, ms=800) {
  return new Promise(resolve=>{
    let done=false
    const timer=setTimeout(()=>{ if(done) return; done=true; resolve({timeout:true}) },ms)
    Promise.resolve(promise).then(value=>{
      if(done) return
      done=true
      clearTimeout(timer)
      resolve({value})
    },error=>{
      if(done) return
      done=true
      clearTimeout(timer)
      resolve({error})
    })
  })
}
const mirrorSummary=mirrors=>{
  const m=mirrors||{}
  const parts=[]
  if(m.npmRegistry) parts.push('npm')
  if(m.pipIndexUrl) parts.push('pip')
  if(m.playwrightHost) parts.push('Chromium')
  return parts.length?`下载源：自定义（${parts.join('、')}）`:'下载源：内置'
}
function healthRows(rows,health){
  const d=health.data||{}
  if(d.local){
    rows.push(text(`健康检查：${d.profile?'本机 profile 存在':'本机 profile 缺失'}`))
    rows.push(text(`${d.logged_in?'已登录':'未登录'}${d.checked_at?' · 上次登录 '+String(d.checked_at).slice(0,10):''}`,true))
    return
  }
  rows.push(text(`健康检查：${clip(d.profile_name||d.username||health.account,28)}`))
  const bits=[]
  if(d.twofa===true) bits.push('两步验证已开启')
  else if(d.twofa===false) bits.push('两步验证未开启')
  if(d.session_updated_at) bits.push('会话 '+String(d.session_updated_at).slice(0,10))
  if(d.token_updated_at) bits.push('Token '+String(d.token_updated_at).slice(0,10))
  if(d.can_join_groups!==undefined) bits.push(d.can_join_groups?'可加入群组':'不可加入群组')
  rows.push(text(bits.join(' · ')||'状态正常',true))
  if(d.rights){
    const keys=Object.entries(d.rights).filter(([,v])=>v===true).map(([k])=>k)
    rows.push(text(keys.length?`权限：${keys.slice(0,6).join('、')}`:'权限：无额外权限',true))
  }
  if(Object.hasOwn(d,'webhook')){
    const w=d.webhook
    if(!w) rows.push(text('webhook 状态未知',true))
    else {
      const url=String(w.url||'').trim()
      const parts=[url?'webhook 已开启':'未设置 webhook']
      parts.push(`待处理更新 ${Number(w.pending_update_count)||0}`)
      rows.push(text(parts.join(' · '),true))
      if(w.last_error_message){
        const error=String(w.last_error_message).replace(/https?:\/\/\S+/g,'[URL]')
        const when=Number.isFinite(Number(w.last_error_date))?` · ${clockText(Number(w.last_error_date)*1000)}`:''
        rows.push(text(`webhook 最近错误：${clip(error,36)}${when}`,true))
      }
    }
  }
}
function unreadRows(rows,unread){
  const d=unread.data||{}
  const chats=Array.isArray(d.chats)?d.chats:[]
  const countOf=c=>Number(c.unread ?? c.count)||0
  const total=Number.isFinite(Number(d.total))?Number(d.total):chats.reduce((sum,c)=>sum+countOf(c),0)
  rows.push(text(`未读汇总：${total} 条`))
  if(!chats.length) rows.push(text('没有未读消息',true))
  else rows.push({type:'list',items:chats.slice(0,6).map(c=>({
    title:clip(c.title,24),
    subtitle:c.mentions?`${countOf(c)} 条 · ${c.mentions} 次提及`:`${countOf(c)} 条`,
    trailing:String(countOf(c)),
  }))})
}

function backupRows(report) {
  if(!report) return []
  const {label,total,issues}=report
  const count=issues.length
  const rows=[{type:'metric',label,value:count?`${count} 项需处理`:`${total} 个账号`,
    caption:count?'补齐资料后重新备份，原设备请保留。':'仅检查本机资料，登录状态需联网确认。',tone:count?'warn':'good'}]
  if(count) {
    const start=report.start||0
    rows.push({type:'list',items:issues.slice(start,start+4).map(({account,reason})=>({
      title:clip(account,40),subtitle:reason,icon:'warning'
    }))})
    const nav=[]
    if(start>0) nav.push(button('上一组','backupPage','list',{start:start-4}))
    if(start+4<count) nav.push(button('下一组','backupPage','list',{start:start+4}))
    if(nav.length) rows.push(actions(...nav))
  }
  return rows
}

// Show requests across accounts even when the account picker is filtered.
// Keep the approval controls beside the exact request, within the host view budget.
function confirmationRows(rows,map,pending,ui) {
  const running=ui.running || new Map()
  const requests=[...running.values(),...pending.filter(item=>!running.has(item.id))]
  const start=Math.min(Math.max(0,ui.requestStart||0),Math.max(0,Math.floor((requests.length-1)/3)*3))
  for(const item of requests.slice(start,start+3)) {
    const executing=running.has(item.id)
    const approved=isPendingApproved(item)
    const label=title(map,item.account)
    const account=label===item.account?label:label+'（'+clip(item.account,40)+'）'
    const target=item.action==='forward'?item.args?.to:item.chat
    const state=executing?'正在执行':approved?'已批准，等待执行':'待确认'
    rows.push(notice(state+' · '+auditActionName(item.action)+' · '+account+(target?' → '+clip(target,80):''),'info'))
    rows.push(text(clip(item.preview||'发送消息',160)))
    if(executing) continue
    const args={id:item.id}
    rows.push(actions(...(approved?[button('撤销批准','rejectConfirm','clear',args)]:
      [button('拒绝','rejectConfirm','clear',args),button('批准','approveConfirm','check',args,true)])))
  }
  if(requests.length>3) {
    rows.push(text('请求 '+(start+1)+'–'+Math.min(start+3,requests.length)+' / '+requests.length,true))
    const nav=[]
    if(start) nav.push(button('上一组','requestPage','list',{start:start-3}))
    if(start+3<requests.length) nav.push(button('下一组','requestPage','list',{start:start+3}))
    rows.push(actions(...nav))
  }
}

export function panelRows(map,deps,ui,login,pending=[],audit=[]) {
  if(map.enabled===false) return [...(ui.note?[notice(ui.note.text,ui.note.tone)]:[]),...backupRows(ui.backupReport),notice('已停用。登录、账号切换和工具调用已暂停。'),actions(button('启用插件','enable','power',null,true))]
  const current=activeAccountOf(map)
  const allNames=Object.keys(map.accounts).filter(n=>!isTempAccount(n) && !map.accounts[n].temp)
  const rows=[]
  const expanded=ui.accounts && allNames.length>1
  if(!ui.busy && !map.globalPause) confirmationRows(rows,map,pending,ui)
  const searchEnabled=expanded && ui.prompt!==false && allNames.length>3
  const accountQuery=searchEnabled?String(ui.accountQuery||'').trim():''
  const queryLower=accountQuery.toLowerCase()
  const matches=n=>{
    if(!queryLower) return true
    const info=map.accounts[n]||{}
    return [n,info.local_note,info.profile_name,info.username,info.username && '@'+info.username]
      .some(value=>String(value||'').toLowerCase().includes(queryLower))
  }
  const visibleCurrent=current && matches(current)?current:''
  if(current && !visibleCurrent) rows.push(text('当前账号 · '+title(map,current)+'（'+clip(current,40)+'）',true))
  const names=expanded?allNames.filter(n=>n!==visibleCurrent && matches(n)):[]
  const duplicates=new Set(), seen=new Set()
  for(const n of allNames) {
    const label=title(map,n)
    if(seen.has(label)) duplicates.add(label)
    seen.add(label)
  }
  const page=Math.min(Math.max(ui.page || 0,0),Math.max(0,Math.ceil(names.length/pageSize)-1))
  if(expanded) {
    const searchButtons=[button('收起账号','accounts','collapse')]
    if(searchEnabled) searchButtons.push(button('搜索账号','searchAccounts','search'))
    if(accountQuery) searchButtons.push(button('清除搜索','clearAccountSearch','clear'))
    rows.push(actions(...searchButtons))
    if(accountQuery) rows.push(text(`筛选：${clip(accountQuery,24)}`,true))
  }
  if(visibleCurrent || names.length) {
    const items=[...(visibleCurrent?[visibleCurrent]:[]),...names.slice(page*pageSize,(page+1)*pageSize)].map(n=>{
      const info=map.accounts[n], backend=accountBackend(info), name=title(map,n)
      const details=[labels[backend],info.logging_in?'登录中':info.logged_in?'已登录':'未登录']
      const policy=policyOf(info)
      if(policy.readOnly) details.push('只读')
      if(policy.confirmSend) details.push('发送确认')
      if(policy.noManage) details.push('禁止管理')
      if(policy.confirmManage) details.push('管理确认')
      const limits=sendLimitsOf(info)
      if(limits.maxPerHour||limits.maxPerDay||limits.minIntervalSec||limits.quietHours) details.push('限频')
      if(guardOf(info)) details.push('已暂停')
      if(info.local_note || duplicates.has(name)) details.unshift(n)
      else if(info.username && name!==`@${info.username}`) details.push('@'+clip(info.username,24))
      const item={title:name,icon:icons[backend],subtitle:clip(details.join(' · '),80),trailing:n===current?'✓ 当前':info.logging_in?'登录中':'切换'}
      if(n===current && allNames.length>1 && !ui.busy) {
        item.trailing=expanded?'✓ 当前':'切换 ▾'
        if(!expanded) item.action='accounts'
      }
      if(n!==current && !ui.busy && !info.logging_in) item.action={id:'switch',args:{account:n}}
      return item
    })
    rows.push({type:'list',items})
    if(names.length>pageSize) rows.push(text(`第 ${page+1} / ${Math.ceil(names.length/pageSize)} 页 · 共 ${names.length+Number(Boolean(visibleCurrent))} 个账号`,true))
    if(names.length>pageSize) rows.push(actions(...[
      page>0 && button('上一页','page','list',{page:page-1}),
      (page+1)*pageSize<names.length && button('下一页','page','list',{page:page+1})
    ].filter(Boolean)))
  } else if(accountQuery && allNames.length) rows.push(text('没有匹配账号',true))
  else if(!allNames.length) rows.push(text('还没有账号'),text('选择登录方式，添加第一个 Telegram 账号。',true))
  else rows.push(text('没有匹配账号',true))
  if(map.globalPause===true) {
    rows.push({type:'metric',label:'全局状态',value:'已暂停',tone:'bad',caption:'发送和管理已停止，待确认已清空'})
    rows.push(actions(button('恢复所有账号','toggleGlobalPause','power',{paused:false},true)))
  } else rows.push(actions(button('紧急暂停所有账号','toggleGlobalPause','warning',{paused:true})))
  const currentInfo=current?map.accounts[current]:null
  const guard=currentInfo?guardOf(currentInfo):null
  if(guard) {
    rows.push(notice(`账号已暂停：${guardText(guard)}。请先手动核实，再恢复。`,'bad'))
    rows.push(actions(button('恢复账号','clearGuard','check',{account:current})))
  }
  if(ui.busy) return [...rows,notice(ui.busy,'info')]
  if(ui.note) rows.push(notice(ui.note.text,ui.note.tone))
  if(ui.confirm && ui.confirm.until>Date.now()) {
    const c=ui.confirm
    const currentTarget=current?identity(current,map.accounts[current]):''
    const visible=c.kind==='install' || (c.kind==='guard'?current && c.account===current && c.target===currentTarget:current && c.target===currentTarget)
    if(visible) {
      const description=c.kind==='install'?c.description || '安装所选依赖？':
        c.kind==='guard'?'确认已手动核实并恢复该账号？恢复只解除暂停，不会自动重发。':
        `${c.kind==='api'?'退出 Telegram API 会话并移除本机资料':'仅移除本机账号，不撤销服务器授权'}：${title(map,current)}（${current}）`
      rows.push(notice(description))
      rows.push(actions(button('取消','cancel','clear'),button(c.kind==='install'?(c.operation==='remove'?'确认卸载':'确认安装'):c.kind==='guard'?'确认恢复':c.kind==='api'?'确认退出':'确认移除','confirm','check',{id:c.id})))
      return rows
    }
  }
  if(login.active) {
    const loginIsWeb=login.account && map.accounts[login.account] ? accountBackend(map.accounts[login.account])==='web' : false
    rows.push(text(login.ready?'登录页已就绪，完成后这里会自动更新。':'正在启动本机登录页…'))
    if(login.ready) {
      const qrOpen=ui.qr && ui.qr.instance===login.instance && ui.qr.src
      const loginButtons=[button('打开登录页','openLogin','external',{instance:login.instance},true)]
      if(loginIsWeb) loginButtons.push(button(qrOpen?'刷新二维码':'显示二维码','loginQr','qr',{instance:login.instance}))
      loginButtons.push(button('取消登录','cancelLogin','clear',{instance:login.instance}))
      rows.push(actions(...loginButtons))
      if(loginIsWeb && qrOpen) {
        rows.push({type:'image',src:ui.qr.src,alt:'Telegram 登录二维码',aspect:1})
        rows.push(text(ui.qr.error?`二维码刷新失败：${clip(ui.qr.error,32)}`:'用 Telegram 扫码登录；二维码约 15 秒刷新一次。',true))
      } else if(loginIsWeb && ui.qr && ui.qr.instance===login.instance && ui.qr.error) {
        rows.push(text(`二维码获取失败：${clip(ui.qr.error,32)}`,true))
      }
    }
  } else if(login.stale) {
    rows.push(notice('上次登录已中断，登录状态仍占用该账号。','warn'))
    rows.push(actions(button('清理登录状态','cancelLogin','clear',{instance:login.instance})))
  } else {
    if(login.error) rows.push(notice(login.error,'bad'))
    const choices=[]
    if(deps.web) choices.push(button('网页登录','add','telegram',null,!current))
    if(deps.bot) choices.push(button(deps.python?'API / 机器人':'机器人登录','apiLogin','bot',null,!current && !deps.web))
    if(current && choices.length) rows.push(actions(button(ui.adding?'收起登录':'添加账号','addAccount',ui.adding?'collapse':'add')))
    if(choices.length && (!current || ui.adding)) rows.push(actions(...choices))
  }
  const showDeps=ui.dependencies || deps.running || !deps.installed || deps.warning ||
    ['error','cancelled'].includes(deps.status?.state)
  if(showDeps) dependencyRows(rows,deps,ui)
  if(ui.manage) {
    const section=!current && ui.manageSection?'data':ui.manageSection
    const show=name=>section===undefined || section===name
    if(current) rows.push(actions(
      button('账号管理','manageSection','user',{section:'account'},section==='account'),
      button('权限与安全','manageSection','check',{section:'safety'},section==='safety')
    ))
    if(current) rows.push(actions(
      button('会话管理','manageSection','wrench',{section:'tools'},section==='tools'),
      button('备份与维护','manageSection','storage',{section:'data'},section==='data')
    ))
    if(current && show('account')) {
      if(currentInfo.default_chat) rows.push(text('默认频道 · '+clip(currentInfo.default_chat,80),true))
      const pickerOpen=ui.chatPicker && ui.chatPicker.account===current && ui.chatPicker.identity===identity(current,currentInfo)
      const accountButtons=[]
      if(ui.prompt!==false) accountButtons.push(button('账号备注','remark','edit',{account:current}),button('默认频道','setDefaultChat','telegram',{account:current}))
      if(accountBackend(currentInfo)!=='web') accountButtons.push(button(pickerOpen?'收起最近会话':'最近会话','recentChats','chats',{account:current}))
      if(accountButtons.length) rows.push(actions(...accountButtons))
      if(pickerOpen) {
        const query=String(ui.chatPicker.query||'').trim()
        const queryLower=query.toLowerCase()
        const allChats=Array.isArray(ui.chatPicker.chats)?ui.chatPicker.chats:[]
        const filtered=queryLower?allChats.filter(chat=>`${chat.title||''} ${chat.username||''} ${chat.id??''}`.toLowerCase().includes(queryLower)):allChats
        const limit=Math.max(6,Math.min(50,Number(ui.chatPicker.limit)||6))
        if(ui.chatPicker.loading) rows.push(text('正在读取最近会话…',true))
        else if(ui.chatPicker.error) rows.push(notice(clip(`读取会话失败：${ui.chatPicker.error}`,40),'warn'))
        else if(!allChats.length) rows.push(text('没有最近会话',true))
        else if(!filtered.length) rows.push(text('没有匹配的会话',true))
        else rows.push({type:'list',items:filtered.slice(0,limit).map(chat=>{
          const username=String(chat.username||'').replace(/^@/,'')
          const target=username?`@${username}`:String(chat.id)
          const typeLabels={Channel:'频道',Chat:'群组',User:'私聊',supergroup:'超级群',group:'群组',channel:'频道',private:'私聊'}
          const typeLabel=typeLabels[chat.type]||'会话'
          const defaultChat=String(currentInfo.default_chat||'').trim()
          const isDefault=defaultChat && defaultChat.toLowerCase()===target.toLowerCase()
          return {title:clip(chat.title||target,24),subtitle:clip(`${typeLabel} · ${target}`,36),trailing:isDefault?'✓ 默认':'设为默认',action:{id:'pickDefaultChat',args:{account:current,target}}}
        })})
        if(!ui.chatPicker.loading && ui.chatPicker.warning) rows.push(text(clip(ui.chatPicker.warning,80),true))
        if(query) rows.push(text(`筛选：${clip(query,24)}`,true))
        const pickerActions=[]
        if(ui.prompt!==false) pickerActions.push(button('搜索','searchChats','search',{account:current}))
        if(query) pickerActions.push(button('清除搜索','clearChatSearch','clear',{account:current}))
        pickerActions.push(button('刷新','recentChats','refresh',{account:current,refresh:true}))
        rows.push(actions(...pickerActions))
        const extraActions=[]
        if(filtered.length>limit) extraActions.push(button('更多','moreChats','more',{account:current}))
        if(currentInfo.default_chat) extraActions.push(button('复制默认 ID','copyDefaultChat','copy',{account:current}))
        if(accountBackend(currentInfo)==='bot') extraActions.push(button('手动添加会话','addBotChat','add',{account:current}))
        if(extraActions.length) rows.push(actions(...extraActions))
      }
    }
    if(current && show('safety')) {
      const policy=policyOf(currentInfo)
      const presetButton=(key,label,icon)=>{
        const active=Object.entries(presets[key]).every(([k,v])=>policy[k]===v)
        return button((active?'✓ ':'')+label,'presetPolicy',icon,{account:current,preset:key},active)
      }
      rows.push(actions(presetButton('standard','标准','check'),presetButton('cautious','谨慎','warning'),presetButton('readonly','只读','read')))
      rows.push({type:'list',items:switches.map(([key,label,id,icon])=>({
        title:label,icon,trailing:policy[key]?'✓ 已开':'已关',
        action:{id,args:{account:current,enabled:!policy[key]}}
      }))})
      if(ui.prompt!==false) rows.push(actions(
        button('发送频率','rateLimit','clock',{account:current}),
        button('静默时段','quietHours','clock',{account:current})
      ))
      const limits=sendLimitsOf(currentInfo)
      if(limits.maxPerHour||limits.maxPerDay||limits.minIntervalSec||limits.quietHours) {
        const usage=sendRateUsage(current,limits)
        const limitParts=[]
        if(limits.maxPerHour) limitParts.push(`本小时 ${usage.hourCount}/${limits.maxPerHour}`)
        if(limits.maxPerDay) limitParts.push(`今天 ${usage.dayCount}/${limits.maxPerDay}`)
        if(limits.minIntervalSec) limitParts.push(`间隔 ${limits.minIntervalSec}s`)
        if(limits.quietHours) limitParts.push(`静默 ${limits.quietHours}`)
        if(usage.retryAt) limitParts.push(`下次恢复 ${clockText(usage.retryAt)}`)
        rows.push(text(`发送限制：${limitParts.join(' · ')}`,true))
      }
    }
    if(current && show('tools')) {
      const healthOpen=ui.health && ui.health.account===current && ui.health.identity===identity(current,currentInfo)
      const unreadOpen=ui.unread && ui.unread.account===current && ui.unread.identity===identity(current,currentInfo)
      const unreadSupported=accountBackend(currentInfo)!=='web'
      rows.push(actions(
        button(healthOpen?'收起健康检查':'健康检查','health','check',{account:current}),
        ...(unreadSupported?[button(unreadOpen?'收起未读汇总':'未读汇总','unread','bell',{account:current})]:[])
      ))
      if(!unreadSupported) rows.push(text('未读汇总仅支持 API / 机器人账号',true))
      if(healthOpen) {
        if(ui.health.error) rows.push(notice(clip(ui.health.error,40),'warn'))
        else healthRows(rows,ui.health)
      }
      if(unreadOpen) {
        if(ui.unread.error) rows.push(notice(clip(ui.unread.error,40),'warn'))
        else unreadRows(rows,ui.unread)
      }
      rows.push(actions(button(ui.audit?'收起记录':'操作记录','audit','list')))
      if(ui.audit) {
        const filter=ui.auditFilter||'all'
        rows.push(actions(
          button('全部','auditFilter','list',{filter:'all'},filter==='all'),
          button('失败','auditFilter','warning',{filter:'failed'},filter==='failed'),
          button('发送','auditFilter','send',{filter:'send'},filter==='send'),
          button('管理','auditFilter','settings',{filter:'manage'},filter==='manage')
        ))
        const filteredAudit=audit.filter(entry=>{
          if(filter==='failed') return !entry.ok
          if(filter==='send') return ['send','forward'].includes(entry.action)
          if(filter==='manage') return isManaging(entry.backend,entry.action)
          return true
        })
        const limit=Math.max(8,Math.min(50,Number(ui.auditLimit)||8))
        if(!filteredAudit.length) rows.push(text('没有匹配的操作记录',true))
        else rows.push({type:'list',items:filteredAudit.slice(0,limit).map(entry=>{
          const target=entry.target?clip(entry.target,36):''
          const result=entry.result?clip(entry.result,20):''
          return {
            title:clip(`${entry.time} · ${auditActionName(entry.action)} · ${auditStatus(entry)}`,60),
            subtitle:clip(`${title(map,entry.account)||entry.account}${target?` · ${target}`:''}${result?` · ${result}`:''}`,72),
            icon:entry.ok?'check':'warning',
          }
        })})
        if(filteredAudit.length>limit) rows.push(actions(button('更多记录','moreAudit','more')))
      }
    }
    if(show('data')) {
      if(!showDeps) dependencyRows(rows,deps,ui)
      rows.push(actions(button('检查备份资料','backupCheck','check',null,true)))
      rows.push(...backupRows(ui.backupReport))
      const backup=readBackupStatus()
      if(backup) {
        const when=Number.isFinite(Date.parse(backup.createdAt))?clockText(Date.parse(backup.createdAt)):'时间未知'
        const parts=[when,sizeText(backup.bytes),backup.accounts>0?`${backup.accounts} 个账号`:'账号数未知']
        if(backup.exists===false) parts.push('文件已不存在')
        rows.push(text(`最近备份：${parts.join(' · ')}`,true))
        if(Number.isFinite(Date.parse(backup.createdAt)) && Date.now()-Date.parse(backup.createdAt)>7*86400000) {
          rows.push(text('上次备份超过 7 天，建议重新导出。',true))
        }
      } else rows.push(text('最近备份：尚未导出账号备份',true))
      const items=[]
      if(current && !login.active && !currentInfo?.logging_in) items.push(button(accountBackend(map.accounts[current])==='api'?'退出当前账号':'移除本机账号','logout','remove',{account:current}))
      items.push(button('停用插件','disable','power'))
      if(ui.prompt!==false) rows.push(actions(button('导出账号备份','exportBackup','save',null),button('导入账号备份','importBackup','archive',null)))
      rows.push(actions(button('导出详细日志','exportDetailedLog','save')))
      rows.push(actions(...items))
    }
    rows.push(actions(button('收起管理','manage','collapse')))
  } else rows.push(actions(button('管理设置','manage','expand')))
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
    } else if(!deps.job && st.operation!=='remove') {
      rows.push(notice('安装进程已失去面板连接，仍可能在后台运行。','warn'))
      rows.push(actions(button('停止安装','stopOrphan','stop')))
    }
    return
  }
  if(deps.checking) return rows.push(text('正在检查运行依赖…',true))
  const failed=st.state==='error'
  const label=deps.warning?'检查运行依赖':failed?(st.operation==='remove'?'卸载未完成':'重试下载'):deps.installed?'运行依赖':'下载依赖'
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
  rows.push(text(mirrorSummary(deps.mirrors),true))
  rows.push(actions(button('重新检查','check','refresh'),button(deps.measuring?'统计中…':'查看占用','storage','storage')))
  if(ui.prompt!==false) rows.push(actions(button('下载源设置','mirrors','settings')))
}

export async function logoutAccount(n,target,runPython) {
  return withAccountLock(n, async () => {
    const validate=m=>{
      const info=getAccount(m,n)
      if(activeAccountOf(m)!==n || identity(n,info)!==target || m.pendingLogin===n) throw Error('账号已变化，请重新确认')
      if(info.logging_in===true) throw Error('账号正在登录，请先完成或取消登录')
      if(guardOf(info)) throw Error('账号已暂停，请先手动核实并恢复后再退出')
      return accountBackend(info)
    }
    const kind=validate(readPortMap())
    if(kind==='api') {
      await requireDeps('python')
      validate(readPortMap())
      const result=await runPython({action:'logout',account:n})
      if(result?.logged_out!==true || result.account!==n) throw Error('服务端退出未确认，已保留本机资料')
    }
    const files=kind==='api'?API_FILE_SUFFIXES.map(ext=>path.join(BASE,'tg-api-accounts',n+ext)):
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
      if(kind==='bot') {
        // The next bot may reuse this local name. Keep every other bot's cache.
        const cache=path.join(BASE,'tg-bot-chats.json')
        if(fs.existsSync(cache)) {
          let chats
          try { chats=JSON.parse(fs.readFileSync(cache,'utf8')) } catch {}
          if(chats && Object.hasOwn(chats,n)) {
            const tmp=cache+'.removing-'+randomUUID()
            fs.renameSync(cache,tmp)
            rollback(()=>fs.renameSync(tmp,cache))
            staged.push(tmp)
            delete chats[n]
            fs.writeFileSync(cache,JSON.stringify(chats),{flag:'wx',mode:0o600})
          }
        }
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
  })
}

export function registerPanel(ctx,runPython,runBot,runApproved) {
  const sessions=new Map()
  const running=new Map()
  let busy=''
  const state=scope=>{
    const key=scope?.sessionId || 'features'
    if(!sessions.has(key)) {
      if(sessions.size>=64) {
        let evicted=false
        for(const [oldKey,value] of sessions) {
          if(![...subscribers].some(sub=>sub.ui===value)) { sessions.delete(oldKey); evicted=true; break }
        }
        if(!evicted) sessions.delete(sessions.keys().next().value)
      }
      sessions.set(key,{})
    }
    return sessions.get(key)
  }
  const handlers={
    accounts(ui){
      ui.accounts=!ui.accounts
      ui.page=0
      ui.accountQuery=''
      ui.adding=false
    },
    requestPage(ui,args){ui.requestStart=Number.isSafeInteger(args.start)?Math.max(0,args.start):0},
    addAccount(ui){
      ui.adding=!ui.adding
      ui.accounts=false
      ui.manage=false
      ui.confirm=null
    },
    manage(ui,args,map){
      ui.adding=false
      ui.accounts=false
      ui.manage=!ui.manage
      if(!ui.manage) ui.backupReport=null
      ui.dependencies=false
      ui.confirm=null
      if(ui.manage && (!ui.manageSection || !activeAccountOf(map))) ui.manageSection=activeAccountOf(map)?'account':'data'
    },
    manageSection(ui,args){
      ui.manageSection=ui.manageSection===args.section?null:args.section
      if(ui.manageSection!=='data') ui.backupReport=null
      ui.confirm=null
    },
    dependencies(ui){ui.dependencies=!ui.dependencies;ui.manage=false;ui.confirm=null},
    audit(ui){ui.audit=!ui.audit;ui.manage=true;ui.manageSection='tools'},
    auditFilter(ui,args){
      if(!['all','failed','send','manage'].includes(args.filter)) throw Error('未知操作记录筛选')
      ui.audit=true
      ui.auditFilter=args.filter
      ui.auditLimit=8
      ui.manage=true
      ui.manageSection='tools'
    },
    moreAudit(ui){
      ui.auditLimit=Math.min(50,Math.max(8,Number(ui.auditLimit)||8)+8)
      return {toast:`已显示 ${ui.auditLimit} 条记录`}
    },
    page(ui,args){ui.page=Number.isInteger(args.page)?args.page:0},
    cancel(ui){ui.confirm=null},
    searchAccounts(ui){
      requirePrompt(ui)
      const field='acctq'+randomUUID().replaceAll('-','').slice(0,16)
      ui.edit={kind:'accountSearch',field,until:Date.now()+300000}
      return {type:'prompt',action:'saveAccountSearch',title:'搜索账号',description:'按账号标识、备注、显示名或用户名筛选',submitLabel:'搜索',
        fields:[{name:field,label:'关键词',type:'text',maxLength:40,default:String(ui.accountQuery||''),placeholder:'例如 备注或 @username'}]}
    },
    async saveAccountSearch(ui,args){
      const edit=ui.edit
      const values=args.values || args.fields || args
      const raw=values[edit?.field]
      if(args.submitted===false || args.status==='cancelled') return
      if(!edit || edit.kind!=='accountSearch' || edit.until<Date.now()) throw Error('搜索已失效，请重新打开')
      if(raw!==undefined && raw!==null && typeof raw!=='string') throw Error('搜索关键词无效')
      ui.edit=null
      ui.accounts=true
      ui.accountQuery=raw===undefined || raw===null ? '' : raw.trim()
      ui.page=0
      return {toast:ui.accountQuery?'已筛选账号':'已清除搜索'}
    },
    clearAccountSearch(ui){
      ui.accountQuery=''
      ui.page=0
      return {toast:'已清除账号搜索'}
    },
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
      requirePrompt(ui)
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
      if(args.submitted===false || args.status==='cancelled') return
      if(!edit || edit.kind!=='remark' || edit.until<Date.now()) throw Error('备注已失效，请重新编辑')
      const value=raw===undefined || raw===null ? '' : raw
      if(typeof value!=='string') throw Error('备注内容无效')
      ui.edit=null
      if(Array.from(value).length>24) throw Error('备注最多 24 个字')
      const note=clip(value,24)
      await mutateMap(m=>{
        const info=getAccount(m,edit.n)
        if(m.enabled===false || activeAccountOf(m)!==edit.n || identity(edit.n,info)!==edit.target) throw Error('账号已变化')
        if(note) info.local_note=note
        else delete info.local_note
      })
      return {toast:note?'备注已保存':'备注已清除'}
    },
    setDefaultChat(ui,args,map){
      requirePrompt(ui)
      const n=activeAccountOf(map)
      if(!n || args.account!==n) throw Error('当前账号已变化')
      const info=getAccount(map,n)
      const field='chat'+randomUUID().replaceAll('-','').slice(0,16)
      ui.edit={kind:'defaultChat',field,n,target:identity(n,info),until:Date.now()+300000}
      return {type:'prompt',action:'saveDefaultChat',title:'默认发送频道',description:'仅用于省略 chat 的发送；也可用「最近会话」选择；留空清除',submitLabel:'保存',
        fields:[{name:field,label:'聊天用户名或数字 ID',type:'text',maxLength:80,default:info.default_chat || '',placeholder:'例如 @channel 或 -1001234567890'}]}
    },
    async saveDefaultChat(ui,args){
      const edit=ui.edit
      const values=args.values || args.fields || args
      const raw=values[edit?.field]
      if(args.submitted===false || args.status==='cancelled') return
      if(!edit || edit.kind!=='defaultChat' || edit.until<Date.now()) throw Error('设置已失效，请重新编辑')
      const value=raw===undefined || raw===null ? '' : raw
      if(typeof value!=='string') throw Error('设置内容无效')
      ui.edit=null
      let canonical=''
      if(value.trim()) {
        const target=parseChat(value.trim())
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
    async recentChats(ui,args,map){
      const n=activeAccountOf(map)
      if(!n || args.account!==n) throw Error('当前账号已变化')
      const info=getAccount(map,n)
      const id=identity(n,info)
      const backend=accountBackend(info)
      if(backend==='web') throw Error('网页版暂不支持读取最近会话')
      const refresh=args.refresh===true
      if(ui.chatPicker && ui.chatPicker.account===n && ui.chatPicker.identity===id) {
        if(!refresh) {
          ui.chatPicker=null
          return {toast:'已收起最近会话'}
        }
        if(ui.chatPicker.loading) return {toast:'正在读取最近会话'}
        ui.chatPicker={...ui.chatPicker,loading:true,error:'',warning:''}
      } else {
        ui.chatPicker={account:n,identity:id,loading:true,chats:[],error:'',warning:'',query:'',limit:6}
      }
      const run=backend==='api'?runPython:runBot
      if(typeof run!=='function') throw Error('当前运行环境不支持读取最近会话')
      const work=withAccountLock(n,async()=>{
        const latest=readPortMap()
        const checked=getAccount(latest,n,backend)
        if(activeAccountOf(latest)!==n || identity(n,checked)!==id) throw Error('账号已变化，请重试')
        const result=await run({action:'chats',account:n,limit:30})
        if(!result?.ok) throw Error(result?.error||'读取最近会话失败')
        return {
          chats:Array.isArray(result.chats)?result.chats:[],
          warning:typeof result.warning==='string'?result.warning:'',
        }
      })
      const fail=e=>{
        if(ui.chatPicker && ui.chatPicker.account===n && ui.chatPicker.identity===id) {
          ui.chatPicker={...ui.chatPicker,loading:false,error:message(e)}
        }
      }
      const first=await fastOutcome(work,800)
      if(first.timeout) {
        work.then(value=>{
          if(ui.chatPicker && ui.chatPicker.account===n && ui.chatPicker.identity===id) {
            ui.chatPicker={...ui.chatPicker,loading:false,chats:value.chats,error:'',warning:value.warning}
          }
        },e=>{ fail(e) }).finally(()=>update())
        return {toast:'正在读取最近会话'}
      }
      if(first.error) {
        fail(first.error)
        throw first.error
      }
      ui.chatPicker={...ui.chatPicker,loading:false,chats:first.value.chats,error:'',warning:first.value.warning}
      return {toast:first.value.chats.length?'最近会话已读取':'没有最近会话'}
    },
    searchChats(ui,args,map){
      requirePrompt(ui)
      const n=activeAccountOf(map)
      if(!n || args.account!==n) throw Error('当前账号已变化')
      const info=getAccount(map,n)
      if(!ui.chatPicker || ui.chatPicker.account!==n || ui.chatPicker.identity!==identity(n,info)) throw Error('请先打开最近会话')
      const field='chatq'+randomUUID().replaceAll('-','').slice(0,16)
      ui.edit={kind:'chatSearch',field,n,target:identity(n,info),until:Date.now()+300000}
      return {type:'prompt',action:'saveChatSearch',title:'搜索最近会话',description:'按标题、用户名或 ID 筛选',submitLabel:'搜索',
        fields:[{name:field,label:'关键词',type:'text',maxLength:60,default:String(ui.chatPicker.query||''),placeholder:'例如 频道名、@username 或 -100...'}]}
    },
    async saveChatSearch(ui,args){
      const edit=ui.edit
      const values=args.values || args.fields || args
      const raw=values[edit?.field]
      if(args.submitted===false || args.status==='cancelled') return
      if(!edit || edit.kind!=='chatSearch' || edit.until<Date.now()) throw Error('搜索已失效，请重新打开')
      if(raw!==undefined && raw!==null && typeof raw!=='string') throw Error('搜索关键词无效')
      ui.edit=null
      const latest=readPortMap()
      const info=getAccount(latest,edit.n)
      if(latest.enabled===false || activeAccountOf(latest)!==edit.n || identity(edit.n,info)!==edit.target) throw Error('账号已变化')
      if(!ui.chatPicker || ui.chatPicker.account!==edit.n || ui.chatPicker.identity!==edit.target) throw Error('最近会话已关闭')
      const query=raw===undefined || raw===null ? '' : raw.trim()
      ui.chatPicker={...ui.chatPicker,query,limit:6}
      return {toast:query?'已筛选最近会话':'已清除搜索'}
    },
    clearChatSearch(ui,args,map){
      const n=activeAccountOf(map)
      if(!n || args.account!==n) throw Error('当前账号已变化')
      if(!ui.chatPicker || ui.chatPicker.account!==n) throw Error('请先打开最近会话')
      ui.chatPicker={...ui.chatPicker,query:'',limit:6}
      return {toast:'已清除搜索'}
    },
    moreChats(ui,args,map){
      const n=activeAccountOf(map)
      if(!n || args.account!==n) throw Error('当前账号已变化')
      if(!ui.chatPicker || ui.chatPicker.account!==n) throw Error('请先打开最近会话')
      const limit=Math.min(50,Math.max(6,Number(ui.chatPicker.limit)||6)+6)
      ui.chatPicker={...ui.chatPicker,limit}
      return {toast:`已显示 ${limit} 条会话`}
    },
    copyDefaultChat(ui,args,map){
      const n=activeAccountOf(map)
      if(!n || args.account!==n) throw Error('当前账号已变化')
      const info=getAccount(map,n)
      const target=String(info.default_chat||'').trim()
      if(!target) throw Error('尚未设置默认频道')
      return {copy:target,toast:'已复制默认频道 ID'}
    },
    async pickDefaultChat(ui,args,map){
      const n=activeAccountOf(map)
      if(!n || args.account!==n) throw Error('当前账号已变化')
      const raw=String(args.target||'').trim()
      if(!raw) throw Error('会话目标无效')
      const info=getAccount(map,n)
      const target=parseChat(raw)
      const canonical=target.id||'@'+target.username
      await mutateMap(m=>{
        const current=getAccount(m,n)
        if(m.enabled===false || activeAccountOf(m)!==n || identity(n,current)!==identity(n,info)) throw Error('账号已变化')
        current.default_chat=canonical
      })
      ui.chatPicker=null
      ui.health=null
      ui.unread=null
      return {toast:`默认频道已设为 ${clip(raw,30)}`}
    },
    addBotChat(ui,args,map){
      requirePrompt(ui)
      const n=activeAccountOf(map)
      if(!n || args.account!==n) throw Error('当前账号已变化')
      const info=getAccount(map,n)
      if(accountBackend(info)!=='bot') throw Error('仅机器人账号支持手动添加会话')
      const field='botchat'+randomUUID().replaceAll('-','').slice(0,16)
      ui.edit={kind:'botChat',field,n,target:identity(n,info),until:Date.now()+300000}
      return {type:'prompt',action:'saveBotChat',title:'添加最近会话',description:'机器人 webhook 下可手动添加已知会话',submitLabel:'添加',
        fields:[{name:field,label:'会话 ID 或 @用户名',type:'text',maxLength:80,default:'',placeholder:'例如 -1001234567890 或 @channel'}]}
    },
    async saveBotChat(ui,args){
      const edit=ui.edit
      const values=args.values || args.fields || args
      const raw=values[edit?.field]
      if(args.submitted===false || args.status==='cancelled') return
      if(!edit || edit.kind!=='botChat' || edit.until<Date.now()) throw Error('添加会话已失效，请重新编辑')
      if(raw!==undefined && raw!==null && typeof raw!=='string') throw Error('会话目标无效')
      const value=raw===undefined || raw===null ? '' : raw.trim()
      if(!value) throw Error('请填写会话 ID 或 @用户名')
      ui.edit=null
      const latest=readPortMap()
      const info=getAccount(latest,edit.n,'bot')
      if(latest.enabled===false || activeAccountOf(latest)!==edit.n || identity(edit.n,info)!==edit.target) throw Error('账号已变化')
      if(typeof runBot!=='function') throw Error('当前运行环境不支持添加会话')
      const result=await runBot({action:'remember_chat',account:edit.n,chat:value})
      if(!result?.ok) throw Error(result?.error||'添加会话失败')
      ui.chatPicker=null
      return await handlers.recentChats(ui,{account:edit.n},readPortMap())
    },
    // Bind each row to its displayed account and desired state. A delayed tap
    // must never flip a different account or undo a previous tap.
    ...Object.fromEntries(switches.map(([key,label,id])=>[id,async(ui,args,map)=>{
      const n=activeAccountOf(map)
      if(!n) throw Error('请先添加账号')
      if(args.account!==undefined && args.account!==n) throw Error('账号已变化，请重试')
      const state=typeof args.enabled==='boolean'?args.enabled:!policyOf(map.accounts[n])[key]
      await mutateMap(m=>{
        if(m.enabled===false || activeAccountOf(m)!==n) throw Error('账号已变化，请重试')
        const info=getAccount(m,n)
        info.policy={...info.policy,[key]:state}
      })
      appendDetailedLog({type:'policy',event:'toggle',account:n,action:key,ok:true,result:state?'开启':'关闭'})
      return {toast:'已'+(state?'开启':'关闭')+label}
    }])),
    async presetPolicy(ui,args,map){
      const n=activeAccountOf(map)
      if(!n || args.account!==n) throw Error('当前账号已变化')
      const preset=Object.hasOwn(presets,args.preset) && presets[args.preset]
      if(!preset) throw Error('未知安全策略')
      await mutateMap(m=>{
        const info=getAccount(m,n)
        if(m.enabled===false || activeAccountOf(m)!==n) throw Error('账号已变化')
        const policy=info.policy&&typeof info.policy==='object'?info.policy:{}
        info.policy={...policy,...preset}
      })
      appendDetailedLog({type:'policy',event:'preset',account:n,action:args.preset,ok:true})
      ui.edit=null
      const labels={standard:'标准',cautious:'谨慎',readonly:'只读'}
      return {toast:`已应用${labels[args.preset]}策略`}
    },
    async toggleGlobalPause(ui,args,map){
      let state=false
      await mutateMap(m=>{
        state=typeof args.paused==='boolean'?args.paused:!m.globalPause
        if(state===!!m.globalPause) throw Error('全局状态已更新')
        m.globalPause=state
      })
      if(state) {
        try { clearPending() } catch {}
        for(const s of sessions.values()) {
          s.confirm=null
          s.edit=null
        }
      }
      appendDetailedLog({type:'policy',event:'globalPause',ok:true,result:state?'开启':'关闭'})
      return {toast:state?'已紧急暂停所有账号，待确认已清空':'已恢复所有账号'}
    },
    rateLimit(ui,args,map){
      requirePrompt(ui)
      const n=activeAccountOf(map)
      if(!n || args.account!==n) throw Error('当前账号已变化')
      const info=getAccount(map,n)
      const limits=sendLimitsOf(info)
      const hour='rlh'+randomUUID().replaceAll('-','').slice(0,16)
      const day='rld'+randomUUID().replaceAll('-','').slice(0,16)
      const interval='rli'+randomUUID().replaceAll('-','').slice(0,16)
      ui.edit={kind:'rateLimit',fields:{hour,day,interval},n,target:identity(n,info),until:Date.now()+300000}
      return {type:'prompt',action:'saveRateLimit',title:'发送频率限制',description:'0 表示不限；超过后账号自动暂停',submitLabel:'保存',
        fields:[
          {name:hour,label:'每小时上限（0=不限）',type:'number',min:0,max:MAX_SEND_QUOTA,default:limits.maxPerHour},
          {name:day,label:'每天上限（0=不限）',type:'number',min:0,max:MAX_SEND_QUOTA,default:limits.maxPerDay},
          {name:interval,label:'最小间隔秒（0=不限）',type:'number',min:0,max:86400,default:limits.minIntervalSec},
        ]}
    },
    async saveRateLimit(ui,args){
      const edit=ui.edit
      const values=args.values || args.fields || args
      if(args.submitted===false || args.status==='cancelled') return
      if(!edit || edit.kind!=='rateLimit' || edit.until<Date.now()) throw Error('频率设置已失效，请重新编辑')
      ui.edit=null
      const num=(value,max)=>{
        if(value===undefined || value===null || value==='') return 0
        const n=Number(value)
        if(!Number.isInteger(n) || n<0 || n>max) throw Error('频率数值无效')
        return n
      }
      const maxPerHour=num(values[edit.fields.hour],MAX_SEND_QUOTA)
      const maxPerDay=num(values[edit.fields.day],MAX_SEND_QUOTA)
      const minIntervalSec=num(values[edit.fields.interval],86400)
      await mutateMap(m=>{
        const info=getAccount(m,edit.n)
        if(m.enabled===false || activeAccountOf(m)!==edit.n || identity(edit.n,info)!==edit.target) throw Error('账号已变化')
        const policy=info.policy&&typeof info.policy==='object'?info.policy:{}
        info.policy={...policy,maxPerHour,maxPerDay,minIntervalSec}
      })
      return {toast:maxPerHour||maxPerDay||minIntervalSec?'发送频率限制已保存':'发送频率限制已清除'}
    },
    quietHours(ui,args,map){
      requirePrompt(ui)
      const n=activeAccountOf(map)
      if(!n || args.account!==n) throw Error('当前账号已变化')
      const info=getAccount(map,n)
      const limits=sendLimitsOf(info)
      const field='quiet'+randomUUID().replaceAll('-','').slice(0,16)
      ui.edit={kind:'quietHours',field,n,target:identity(n,info),until:Date.now()+300000}
      return {type:'prompt',action:'saveQuietHours',title:'静默时段',description:'该时段内不发送；留空清除（格式 HH:MM-HH:MM）',submitLabel:'保存',
        fields:[{name:field,label:'静默时段',type:'text',maxLength:20,default:limits.quietHours,placeholder:'例如 23:00-07:00'}]}
    },
    async saveQuietHours(ui,args){
      const edit=ui.edit
      const values=args.values || args.fields || args
      const raw=values[edit?.field]
      if(args.submitted===false || args.status==='cancelled') return
      if(!edit || edit.kind!=='quietHours' || edit.until<Date.now()) throw Error('静默设置已失效，请重新编辑')
      if(raw!==undefined && raw!==null && typeof raw!=='string') throw Error('静默时段无效')
      const value=raw===undefined || raw===null ? '' : raw.trim()
      if(value && !parseQuietHours(value)) throw Error('请填写 HH:MM-HH:MM 格式，例如 23:00-07:00')
      ui.edit=null
      const quiet=value ? parseQuietHours(value).text : ''
      await mutateMap(m=>{
        const info=getAccount(m,edit.n)
        if(m.enabled===false || activeAccountOf(m)!==edit.n || identity(edit.n,info)!==edit.target) throw Error('账号已变化')
        const policy=info.policy&&typeof info.policy==='object'?info.policy:{}
        const next={...policy}
        if(quiet) next.quietHours=quiet
        else delete next.quietHours
        info.policy=next
      })
      return {toast:quiet?'静默时段已保存':'静默时段已清除'}
    },
    async clearGuard(ui,args,map){
      const n=args.account || activeAccountOf(map)
      if(!n) throw Error('没有账号')
      const info=getAccount(map,n)
      const guard=guardOf(info)
      if(!guard) throw Error('账号未处于暂停状态')
      ui.confirm={kind:'guard',account:n,target:identity(n,info),guardAt:guard.at,guardReason:guard.reason,guardUntil:guard.until,id:randomUUID(),until:Date.now()+30000}
    },
    async approveConfirm(ui,args,map){
      const item=readPending().find(entry=>entry.id===args.id)
      if(!item) throw Error('确认请求已失效')
      const info=map.accounts[item.account]
      if(item.identity && (!info || item.identity!==pendingIdentity(info))) throw Error('账号已变化，请重新发起')
      if(running.has(args.id) || isPendingApproved(item)) throw Error('该请求已批准')
      if(!approvePending(args.id)) throw Error('确认请求已失效')
      appendDetailedLog({type:'confirm',event:'approved',account:item.account,backend:item.backend,action:item.action,ok:true,target:item.chat?`聊天 ${item.chat}`:'',confirmation_id:item.id})
      if(typeof runApproved!=='function') return {toast:'已批准，请让助手用同一请求重试'}
      const describe=result=>{
        const id=result?.message_id ?? result?.message?.message_id ?? result?.message?.id ?? result?.messages?.[0]?.id
        if(item.action==='export_chat') return '已批准并导出'
        if(item.action==='send' || item.action==='forward') return id?`已批准并发送（消息 ${id}）`:'已批准并发送'
        return '已批准并执行'
      }
      // Both fast and detached completions must use the same receipt.
      // A transport timeout may have delivered the message. Never claim success
      // or suggest resending when Telegram could not confirm the outcome.
      const finish=(result,error)=>{
        if(error || result?.confirmation_required) {
          try { revokeApproval(item.id) } catch {}
          ui.note={text:error?'执行失败：'+message(error):'确认未被识别，请重新批准',tone:'bad'}
        } else if(result?.outcome==='unknown' || /结果未确认/.test(result?.error||'')) {
          ui.note={text:'结果未确认，请先在 Telegram 核实，勿重复操作',tone:'warn'}
        } else if(!result || result.ok===false) {
          ui.note={text:'执行失败，请检查操作记录',tone:'bad'}
        } else ui.note={text:describe(result),tone:'good'}
        return {toast:ui.note.text}
      }
      running.set(item.id,item)
      const work=Promise.resolve().then(()=>runApproved(item.id))
        .then(result=>finish(result),error=>finish(null,error))
        .finally(()=>running.delete(item.id))
      update()
      const first=await fastOutcome(work,800)
      if(first.timeout) {
        work.then(()=>update(),()=>update())
        return {toast:'已批准，正在执行'}
      }
      if(first.error) throw first.error
      return first.value
    },
    rejectConfirm(ui,args,map){
      if(running.has(args.id)) throw Error('正在执行，无法撤销')
      const item=readPending().find(entry=>entry.id===args.id)
      if(!item) throw Error('确认请求已失效')
      const info=map.accounts[item.account]
      if(item.identity && (!info || item.identity!==pendingIdentity(info))) throw Error('账号已变化，请重新发起')
      if(!rejectPending(args.id)) throw Error('确认请求已失效')
      appendDetailedLog({type:'confirm',event:'rejected',account:item.account,backend:item.backend,action:item.action,ok:true,target:item.chat?`聊天 ${item.chat}`:'',confirmation_id:item.id})
      return {toast:'已拒绝本次操作'}
    },
    logout(ui,args,map){
      const n=activeAccountOf(map)
      if(args.account!==n || !n) throw Error('当前账号已变化')
      const info=getAccount(map,n)
      const policy=policyOf(info)
      if(policy.readOnly || policy.noManage) throw Error('该账号已开启只读或禁止管理，无法退出')
      if(info.logging_in===true) throw Error('账号正在登录，请先完成或取消登录')
      if(guardOf(info)) throw Error('账号已暂停，请先手动核实并恢复后再退出')
      ui.confirm={kind:accountBackend(info),target:identity(n,info),id:randomUUID(),until:Date.now()+30000}
    },
    confirm(ui,args,map){
      const c=ui.confirm
      ui.confirm=null
      if(!c || c.id!==args.id || c.until<=Date.now()) throw Error('确认已失效，请重新操作')
      if(c.kind==='guard') {
        const n=c.account
        if(!n || activeAccountOf(map)!==n || identity(n,map.accounts[n])!==c.target) throw Error('账号已变化，请重新操作')
        const guard=guardOf(map.accounts[n])
        if(!guard || guard.at!==c.guardAt || guard.reason!==c.guardReason || guard.until!==c.guardUntil) throw Error('账号暂停状态已变化，请重新确认')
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
        const info=getAccount(m,n)
        if(info.logging_in===true) throw Error('该账号正在登录，请先完成或取消')
        m.activeAccount=n;m.lastAccount=n;m.pendingLogout=null
      })
      for(const s of sessions.values()){s.confirm=null;s.edit=null}
      for(const s of subscribers){s.ui.health=null;s.ui.unread=null;s.ui.healthBusy=null;s.ui.unreadBusy=null;s.ui.chatPicker=null}
      ui.page=0
      ui.accounts=false
      ui.accountQuery=''
      appendDetailedLog({type:'account',event:'switch',account:args.account,ok:true})
      // The selected row already updates; avoid rapid account switches
      // filling the toast throttle and surfacing as a plugin health issue.
    },
    async openLogin(ui,args,map){
      const current=loginUi(map)
      if(!args.instance || current.instance!==args.instance) throw Error('登录页已失效')
      const info=map.accounts[current.account]
      if(!info || !Number.isInteger(info.port)) throw Error('登录页已关闭或登录已完成')
      return {link:`https://127.0.0.1:${info.port}/?token=${encodeURIComponent(current.instance)}`}
    },
    async cancelLogin(ui,args,map){
      if(!args.instance || loginUi(map).instance!==args.instance) throw Error('登录任务已变化')
      ui.qr=null
      const work=cancelLogin(args.instance)
      const first=await fastOutcome(work,800)
      if(first.timeout) {
        ui.note={text:'正在取消登录…',tone:'info'}
        work.then(()=>{ui.note=null},e=>{ui.note={text:message(e),tone:'bad'}}).finally(()=>update())
        return {toast:'正在取消登录'}
      }
      if(first.error) throw first.error
      return {toast:'已取消登录'}
    },
    async stopOrphan(){
      if(!stopOrphanInstall()) throw Error('没有可停止的安装任务')
      return {toast:'已请求停止后台安装'}
    },
    async health(ui,args,map){
      const n=activeAccountOf(map)
      if(!n || args.account && args.account!==n) throw Error('当前账号已变化')
      const info=getAccount(map,n)
      const id=identity(n,info)
      ui.manage=true
      ui.manageSection='tools'
      if(ui.health && ui.health.account===n && ui.health.identity===id) {
        ui.health=null
        return {toast:'已收起健康检查'}
      }
      if(ui.healthBusy===id) return {toast:'健康检查进行中'}
      const backend=accountBackend(info)
      let work
      if(backend==='web') {
        const dir=path.join(BASE,'tg-web-accounts',n)
        let profile=false, updated=''
        try { const st=fs.statSync(dir); profile=st.isDirectory(); updated=new Date(st.mtimeMs).toISOString() } catch {}
        work=Promise.resolve({backend:'web',local:true,profile,logged_in:info.logged_in===true,checked_at:info.checked_at||'',profile_updated_at:updated})
      } else {
        const run=backend==='api'?runPython:runBot
        if(typeof run!=='function') throw Error('当前运行环境不支持健康检查')
        work=withAccountLock(n,async()=>{
          const latest=readPortMap()
          const checked=getAccount(latest,n,backend)
          if(activeAccountOf(latest)!==n || identity(n,checked)!==identity(n,info)) throw Error('账号已变化，请重试')
          const runArgs={action:'health',account:n}
          if(backend==='api' && info.default_chat) runArgs.chat=info.default_chat
          const result=await run(runArgs)
          if(!result?.ok) throw Error(result?.error||'健康检查失败')
          return result
        })
      }
      ui.healthBusy=id
      const first=await fastOutcome(work,800)
      if(first.timeout) {
        ui.note={text:'正在检查健康…',tone:'info'}
        work.then(data=>{
          if(ui.healthBusy!==id) return
          ui.health={account:n,identity:id,at:Date.now(),data}
          ui.note=null
        },e=>{
          if(ui.healthBusy!==id) return
          ui.note={text:message(e),tone:'bad'}
        }).finally(()=>{ if(ui.healthBusy===id) ui.healthBusy=null; update() })
        return {toast:'正在检查健康'}
      }
      ui.healthBusy=null
      if(first.error) throw first.error
      ui.health={account:n,identity:id,at:Date.now(),data:first.value}
      return {toast:'健康检查完成'}
    },
    async unread(ui,args,map){
      const n=activeAccountOf(map)
      if(!n || args.account && args.account!==n) throw Error('当前账号已变化')
      const info=getAccount(map,n)
      const id=identity(n,info)
      ui.manage=true
      ui.manageSection='tools'
      if(ui.unread && ui.unread.account===n && ui.unread.identity===id) {
        ui.unread=null
        return {toast:'已收起未读汇总'}
      }
      if(ui.unreadBusy===id) return {toast:'未读汇总读取中'}
      const backend=accountBackend(info)
      if(backend==='web') throw Error('网页版不支持未读汇总，请使用 API 或机器人账号')
      const run=backend==='api'?runPython:runBot
      if(typeof run!=='function') throw Error('当前运行环境不支持未读汇总')
      const work=withAccountLock(n,async()=>{
        const latest=readPortMap()
        const checked=getAccount(latest,n,backend)
        if(activeAccountOf(latest)!==n || identity(n,checked)!==identity(n,info)) throw Error('账号已变化，请重试')
        const result=await run({action:'unread',account:n,limit:20})
        if(!result?.ok) throw Error(result?.error||'读取未读失败')
        return result
      })
      ui.unreadBusy=id
      const first=await fastOutcome(work,800)
      if(first.timeout) {
        ui.note={text:'正在读取未读…',tone:'info'}
        work.then(data=>{
          if(ui.unreadBusy!==id) return
          ui.unread={account:n,identity:id,at:Date.now(),data}
          ui.note=null
        },e=>{
          if(ui.unreadBusy!==id) return
          ui.note={text:message(e),tone:'bad'}
        }).finally(()=>{ if(ui.unreadBusy===id) ui.unreadBusy=null; update() })
        return {toast:'正在读取未读'}
      }
      ui.unreadBusy=null
      if(first.error) throw first.error
      ui.unread={account:n,identity:id,at:Date.now(),data:first.value}
      return {toast:'未读汇总已更新'}
    },
    async loginQr(ui,args,map){
      if(!args.instance || loginUi(map).instance!==args.instance) throw Error('登录页已失效')
      if(accountBackend(map.accounts[loginUi(map).account])!=='web') throw Error('当前登录方式不支持二维码显示')
      if(qrBusy) return {toast:'正在获取二维码'}
      void refreshQr(ui,args.instance)
      return {toast:'正在获取二维码'}
    },
    async backupCheck(ui,args,map){
      const result=await checkBackupAccounts(map)
      ui.manage=true
      ui.manageSection='data'
      ui.backupReport={label:'本机资料检查',...result}
      return {toast:result.issues.length?`${result.issues.length} 个账号资料不全`:'本机资料检查完成'}
    },
    backupPage(ui,{start}){
      if(ui.backupReport && Number.isInteger(start) && start>=0 && start<ui.backupReport.issues.length) ui.backupReport.start=start
    },
    async exportBackup(ui,args,map){
      requirePrompt(ui)
      const check=await checkBackupAccounts(map)
      if(!check.total) throw Error('没有可导出的账号')
      ui.backupReport={label:'导出前检查',...check}
      const warning=check.issues.length?`${check.issues.length} 个账号资料不全，恢复时会跳过。`:''
      const pass='bkpass'+randomUUID().replaceAll('-','').slice(0,16)
      const confirm='bkconfirm'+randomUUID().replaceAll('-','').slice(0,16)
      const dir='bkdir'+randomUUID().replaceAll('-','').slice(0,16)
      ui.edit={kind:'backupExport',fields:{pass,confirm,dir},until:Date.now()+300000}
      return {type:'prompt',action:'saveBackupExport',title:'导出账号备份',description:warning+'加密保存账号、会话及 Token。密码至少 6 个字符，需两次输入，忘记无法恢复。',submitLabel:'导出',
        fields:[
          {name:pass,label:'备份密码',type:'text',maxLength:64,placeholder:'至少 6 个字符'},
          {name:confirm,label:'确认密码',type:'text',maxLength:64,placeholder:'再次输入备份密码'},
          {name:dir,label:'保存目录（可留空）',type:'text',maxLength:200,default:'',placeholder:'默认 /sdcard/Download/DSH-Go'},
        ]}
    },
    async saveBackupExport(ui,args){
      const edit=ui.edit
      const values=args.values || args.fields || args
      if(args.submitted===false || args.status==='cancelled') return
      if(!edit || edit.kind!=='backupExport' || edit.until<Date.now()) throw Error('备份设置已失效，请重新操作')
      ui.edit=null
      const pass=values[edit.fields.pass]
      const confirm=values[edit.fields.confirm]
      const dir=String(values[edit.fields.dir]||'').trim()
      if(typeof pass!=='string' || Array.from(pass).length<6) throw Error('备份密码至少 6 个字符')
      if(typeof confirm!=='string' || !confirm) throw Error('请再次输入备份密码')
      if(confirm!==pass) throw Error('两次输入的备份密码不一致')
      const strength=passwordStrength(pass)
      const done=result=>{
        const count=result.issues.length
        ui.backupReport={label:'导出资料检查',total:result.accounts,issues:result.issues}
        const warning=count?` · ${count} 个账号资料不全`:''
        ui.note={text:`备份已导出（密码强度：${strength}）${warning}：${result.path}`,tone:count||strength==='弱'?'warn':'good'}
        return {toast:`备份已导出 · 密码强度${strength}${warning}`}
      }
      const work=exportBackup(pass,dir?{directory:dir}:{})
      const first=await fastOutcome(work,800)
      if(first.timeout) {
        ui.note={text:`正在导出账号备份…（密码强度：${strength}）`,tone:'info'}
        work.then(done,e=>{ui.note={text:message(e),tone:'bad'}}).finally(()=>update())
        return {toast:'正在导出备份'}
      }
      if(first.error) throw first.error
      return done(first.value)
    },
    importBackup(ui){
      requirePrompt(ui)
      const pass='bkpass'+randomUUID().replaceAll('-','').slice(0,16)
      const file='bkfile'+randomUUID().replaceAll('-','').slice(0,16)
      ui.edit={kind:'backupImport',fields:{pass,file},until:Date.now()+300000}
      return {type:'prompt',action:'saveBackupImport',title:'导入账号备份',description:'输入备份文件路径和密码。已存在的同名账号会跳过，不会覆盖。',submitLabel:'导入',
        fields:[
          {name:file,label:'备份文件路径',type:'text',maxLength:300,placeholder:'DSH-Go/telegram-backup-….json'},
          {name:pass,label:'备份密码',type:'text',maxLength:64,placeholder:'导出时设置的密码'},
        ]}
    },
    async saveBackupImport(ui,args){
      const edit=ui.edit
      const values=args.values || args.fields || args
      if(args.submitted===false || args.status==='cancelled') return
      if(!edit || edit.kind!=='backupImport' || edit.until<Date.now()) throw Error('备份设置已失效，请重新操作')
      ui.edit=null
      const file=String(values[edit.fields.file]||'').trim()
      const pass=values[edit.fields.pass]
      if(!file) throw Error('请填写备份文件路径')
      if(typeof pass!=='string' || !pass) throw Error('请输入备份密码')
      const work=importBackup(pass,file)
      const first=await fastOutcome(work,800)
      const done=result=>{
        const count=result.issues.length
        const skipped=result.skipped.length
        ui.backupReport={label:'恢复资料检查',total:result.added.length,issues:result.issues}
        ui.note={text:`已导入 ${result.added.length} 个账号${skipped?`，跳过已存在的 ${skipped} 个`:''}${count?`，${count} 个资料异常`:''}`,tone:count?'warn':'good'}
        return {toast:count?`备份导入完成 · ${count} 个资料异常`:'备份导入完成'}
      }
      if(first.timeout) {
        ui.note={text:'正在导入账号备份…',tone:'info'}
        work.then(done,e=>{ui.note={text:message(e),tone:'bad'}}).finally(()=>update())
        return {toast:'正在导入备份'}
      }
      if(first.error) throw first.error
      return done(first.value)
    },
    async exportDetailedLog(ui){
      const work=(async()=>{
        const d=new Date()
        const pad=n=>String(n).padStart(2,'0')
        const stamp=`${d.getFullYear()}${pad(d.getMonth()+1)}${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}-${String(d.getMilliseconds()).padStart(3,'0')}`
        const dir=process.env.DSH_TG_LOG_DIR?path.resolve(process.env.DSH_TG_LOG_DIR):'/sdcard/Download/DSH-Go'
        await fs.promises.mkdir(dir,{recursive:true,mode:0o700})
        const name=`telegram-detailed-log-${stamp}.jsonl`
        const file=path.join(dir,name)
        let version=''
        try { version=JSON.parse(fs.readFileSync(path.join(import.meta.dirname,'..','package.json'),'utf8')).version } catch {}
        appendDetailedLog({type:'export',event:'start',ok:true,version,message:'导出详细日志'})
        let content=readDetailedLogText()
        if(!content.trim()) content=JSON.stringify({at:Date.now(),type:'export',event:'empty',message:'暂无详细日志'})+'\n'
        await fs.promises.writeFile(file,content,{mode:0o600,flag:'wx'})
        appendDetailedLog({type:'export',event:'end',ok:true,target:`文件 ${name}`,result:'已导出'})
        return file
      })()
      const first=await fastOutcome(work,800)
      if(first.timeout) {
        ui.note={text:'正在导出详细日志…',tone:'info'}
        work.then(file=>{ui.note={text:`详细日志已导出：${file}`,tone:'good'}},e=>{ui.note={text:message(e),tone:'bad'}}).finally(()=>update())
        return {toast:'正在导出详细日志'}
      }
      if(first.error) throw first.error
      ui.note={text:`详细日志已导出：${first.value}`,tone:'good'}
      return {toast:'详细日志已导出'}
    },
    mirrors(ui){
      requirePrompt(ui)
      const current=(getDepsState({passive:true}).mirrors)||{}
      const npm='mirnpm'+randomUUID().replaceAll('-','').slice(0,16)
      const pip='mirpip'+randomUUID().replaceAll('-','').slice(0,16)
      const pw='mirpw'+randomUUID().replaceAll('-','').slice(0,16)
      ui.edit={kind:'mirrors',fields:{npm,pip,pw},until:Date.now()+300000}
      return {type:'prompt',action:'saveMirrors',title:'依赖下载源',description:'留空使用内置下载源；地址需以 http:// 或 https:// 开头。',submitLabel:'保存',
        fields:[
          {name:npm,label:'npm 镜像（可选）',type:'text',maxLength:200,default:current.npmRegistry||'',placeholder:'https://registry.npmmirror.com'},
          {name:pip,label:'pip 镜像（可选）',type:'text',maxLength:200,default:current.pipIndexUrl||'',placeholder:'https://pypi.tuna.tsinghua.edu.cn/simple'},
          {name:pw,label:'Playwright 下载源（可选）',type:'text',maxLength:200,default:current.playwrightHost||'',placeholder:'https://npmmirror.com/mirrors/playwright'},
        ]}
    },
    async saveMirrors(ui,args){
      const edit=ui.edit
      const values=args.values || args.fields || args
      if(args.submitted===false || args.status==='cancelled') return
      if(!edit || edit.kind!=='mirrors' || edit.until<Date.now()) throw Error('设置已失效，请重新编辑')
      ui.edit=null
      const raw={
        npmRegistry:values[edit.fields.npm]??'',
        pipIndexUrl:values[edit.fields.pip]??'',
        playwrightHost:values[edit.fields.pw]??'',
      }
      for(const value of Object.values(raw)) if(typeof value!=='string') throw Error('设置内容无效')
      const saved=writeDepsMirrors(raw)
      const parts=[]
      if(saved.npmRegistry) parts.push('npm')
      if(saved.pipIndexUrl) parts.push('pip')
      if(saved.playwrightHost) parts.push('Chromium')
      return {toast:parts.length?'下载源已保存':'已恢复内置下载源'}
    },
    add(ui){ui.adding=false;return open('web')},apiLogin(ui){ui.adding=false;return open('api')},
    async enable(){await mutateMap(m=>{m.enabled=true;m.pendingLogout=null})},
    async disable(){
      if(getDepsState({passive:true}).running) throw Error('请先取消或完成安装')
      await mutateMap(m=>{m.enabled=false;m.pendingLogout=null})
      for(const s of sessions.values()){s.confirm=null;s.edit=null;s.manage=false;s.chatPicker=null}
      void cancelLogin().catch(()=>{})
    }
  }
  async function open(kind) {
    let timer
    try {
      const result=await Promise.race([beginLogin(kind),new Promise(resolve=>{timer=setTimeout(resolve,350)})])
      return result?.url?{link:result.url}:{toast:'正在启动，稍后点「打开登录页」'}
    } finally {clearTimeout(timer)}
  }

  // Both native entry points share a snapshot and one timer. Idle panels do no work.
  const subscribers=new Set()
  let timer, snapshot
  let qrBusy=false
  async function refreshQr(ui,instance) {
    if(qrBusy) return
    qrBusy=true
    try {
      const result=await fetchLoginQr(instance)
      if(!ui.qr || ui.qr.instance===instance) {
        if(result.qr && result.qr.length<=65536) ui.qr={src:result.qr,instance,at:Date.now()}
        else ui.qr={...(ui.qr||{}),instance,at:Date.now(),error:'二维码过大，请打开登录页'}
      }
    } catch(e) {
      if(!ui.qr || ui.qr.instance===instance) ui.qr={...(ui.qr||{}),instance,at:Date.now(),error:message(e)}
    } finally {
      qrBusy=false
      update()
    }
  }
  function update(progressOnly=false) {
    clearTimeout(timer)
    if(!subscribers.size) return
    let next=Infinity
    try {
      const map=progressOnly && snapshot?.map || readPortMap(),login=loginUi(map)
      const deps=map.enabled===false?{}:getDepsState({passive:true})
      let pending=[];try{pending=readPending()}catch{}
      const audit=[...subscribers].some(sub=>sub.ui.audit)?readAudit(50):[]
      snapshot={map,login,deps,pending,audit}
      for(const item of pending) {
        const remaining=Number(item.expiresAt)-Date.now()
        if(remaining>0) next=Math.min(next,remaining)
      }
      if(deps.running) next=Math.min(next,650)
      if(login.active) next=Math.min(next,1000)
    } catch(e) {snapshot={error:message(e)}}
    const liveLogin=snapshot?.login
    for(const sub of subscribers) {
      const {ui}=sub
      if(ui.qr && (!liveLogin?.active || ui.qr.instance!==liveLogin.instance)) ui.qr=null
      if(ui.qr && liveLogin?.active && ui.qr.instance===liveLogin.instance) {
        next=Math.min(next,15000)
        if(Date.now()-(ui.qr.at||0)>=15000) void refreshQr(ui,liveLogin.instance)
      }
      if(ui.confirm) {
        const remaining=ui.confirm.until-Date.now()
        if(remaining<=0) ui.confirm=null
        else next=Math.min(next,remaining)
      }
      try { render(sub) } catch { /* keep other panels and timers alive */ }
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
      panelRows(map,deps,{...sub.ui,busy,running,prompt:sub.prompt},login,pending,audit)
    // Use separate top-level bindings: the bridge diffs fields, not array elements.
    const data={header:[header],controls}
    const signature=JSON.stringify(data)
    if(signature!==sub.last) {
      sub.emit(data)
      sub.last=signature
    }
  }
  const local=new Set(['manage','dependencies','page','cancel','accounts','addAccount','requestPage'])
  ctx.dshGo.panel('telegram-web',{
    view:()=>({type:'stack',title:'Telegram 多账号',children:[
      {type:'stack',children:{$:'data.header'}}, {type:'stack',children:{$:'data.controls'}}
    ]}),
    data(scope,emit,caps){
      const ui=state(scope)
      if(Array.isArray(caps?.features)) ui.prompt=caps.features.includes('prompt')
      const sub={ui,emit,prompt:ui.prompt}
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
        if(map.enabled===false && id!=='enable' && id!=='backupPage') throw Error('插件已停用')
        ui.note=null
        const result=await fn(ui,event?.value||{},map)
        if(lightweight && snapshot?.map) {
          for(const sub of subscribers) if(sub.ui===ui) render(sub)
        } else update()
        return result
      } catch(e){appendDetailedLog({type:'panel',event:'error',action:id,ok:false,error:e?.message||String(e)});update();return {toast:message(e)}}
    }]))
  })
}
