// SPDX-FileCopyrightText: 2026 zllsyyds
// SPDX-License-Identifier: GPL-3.0-only
// Native Telegram panel and tools. Credentials remain in the local helpers.
import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { BASE } from '../server/runtime.mjs'
import { readPortMap, activeAccountOf, getAccount, accountBackend, normalizeAccount } from './accounts.mjs'
import { requireDeps, pythonExecutable, notifyPanel } from './environment.mjs'
import { beginLogin, loginStatus } from './login.mjs'
import { registerPanel } from './panel.mjs'
import { readPending, policyOf, isMutating, isManaging, guardOf, guardText, setGuard, createPending, consumePending, pendingForAccount, appendAudit, appendDetailedLog, hashArgs, reserveSend, settleSend, withAccountLock, sendLimitsOf, checkSendRate, recordSendRate } from './safety.mjs'

export const name = 'dsh-go-telegram'
const script = file => path.resolve(import.meta.dirname,'../server',file)
const runPython = (args,exec) => runHelper('telegram_api.py',args,exec)
const displayText = value => String(value ?? '').replace(/[\x00-\x1f\u202a-\u202e\u2066-\u2069]/gu, ' ').trim()
const clipText = (value, max = 160) => {
  const chars = Array.from(displayText(value))
  return chars.length > max ? chars.slice(0, max - 1).join('') + '…' : chars.join('')
}

// Shorten only the displayed path. Keep the size and leave room for the caption.
function attachmentHeading(file) {
  const full = path.resolve(String(file))
  let status
  try { status = `${fs.statSync(full).size} 字节` }
  catch { status = '文件不存在' }
  const limit = 100 - Array.from(`文件  · ${status}`).length
  const chars = Array.from(displayText(full))
  let label = chars.join('')
  if (chars.length > limit) {
    const name = Array.from(displayText(path.basename(full)))
    if (name.length > limit) {
      // Keep the identifying prefix and the actual extension, even for compound extensions.
      const left = Math.floor(limit / 2)
      const right = limit - left - 1
      label = name.slice(0, left).join('') + '…' + name.slice(-right).join('')
    } else {
      label = name.length === limit ? name.join('') : '…' + chars.slice(1 - limit).join('')
    }
  }
  return `文件 ${label} · ${status}`
}

export const previewOf = args => {
  const chat = clipText(args.chat || '默认频道', 60)
  const ids = Array.isArray(args.message_ids) && args.message_ids.length ? args.message_ids.join(',') : (args.message_id ?? '')
  if (args.action === 'export_chat') {
    const fmt = String(args.format || 'json').toLowerCase() === 'html' ? 'HTML' : 'JSON'
    const limit = Math.min(Math.max(Number(args.limit) || 200, 1), 1000)
    return clipText(`导出 ${clipText(args.chat, 60)} 为 ${fmt}，最多 ${limit} 条`, 160)
  }
  if (args.action === 'forward') {
    const ids = Array.isArray(args.message_ids) && args.message_ids.length ? args.message_ids.join(',') : (args.message_id ?? '')
    return clipText(`转发 ${clipText(args.chat, 60)} → ${clipText(args.to, 60)}，消息 ${ids}`, 160)
  }
  if (args.action === 'edit') return clipText(`编辑 ${chat} 的消息 ${ids}：${args.text ?? ''}`, 160)
  if (args.action === 'delete') return clipText(`删除 ${chat} 的消息 ${ids}`, 160)
  if (args.action === 'pin' || args.action === 'unpin') return clipText(`${actionLabel(args.action)} ${chat} 的消息 ${ids}`, 160)
  if (['promote', 'demote', 'ban', 'unban', 'kick'].includes(args.action)) {
    return clipText(`${actionLabel(args.action)} ${chat} 的用户 ${args.user ?? args.user_id ?? ''}`, 160)
  }
  if (args.action === 'mute') {
    return clipText(`禁言 ${chat} 的用户 ${args.user ?? args.user_id ?? ''}${args.seconds ? ` ${args.seconds} 秒` : ''}`, 160)
  }
  if (args.action === 'ban_chat_member' || args.action === 'unban_chat_member') {
    return clipText(`${actionLabel(args.action)} ${chat} 的用户 ${args.user_id ?? ''}`, 160)
  }
  if (args.action === 'click') return clipText(`点击 ${args.selector || args.text || '页面元素'}`, 160)
  if (args.action === 'type') return clipText(`在 ${args.selector || args.placeholder || '输入框'} 输入 ${args.text ?? ''}`, 160)
  if (args.action === 'press') return clipText(`按键 ${args.key || 'Enter'}`, 160)
  if (args.action === 'leave') return clipText(`退出 ${chat}`, 160)
  if (args.file) {
    const head = attachmentHeading(args.file)
    const caption = clipText(args.text, 400)
    if (!caption) return head
    const prefix = `${head}；说明：`
    const budget = 160 - Array.from(prefix).length
    const chars = Array.from(caption)
    if (chars.length <= budget) return prefix + caption
    const hint = '…（说明已截断）'
    const keep = Math.max(1, budget - Array.from(hint).length)
    return prefix + chars.slice(0, keep).join('') + hint
  }
  return clipText(args.text) || '（无文本）'
}
function actionLabel(action) {
  return ({
    send:'发送',forward:'转发',export_chat:'导出',edit:'编辑',delete:'删除',pin:'置顶',unpin:'取消置顶',
    promote:'设置管理员',demote:'取消管理员',mute:'禁言',ban:'封禁',unban:'解封',kick:'移出',
    ban_chat_member:'封禁成员',unban_chat_member:'解封成员',leave:'退出',click:'点击',type:'输入',press:'按键',
  })[action] || '管理操作'
}
function auditTarget(args) {
  if (!args || typeof args !== 'object') return ''
  const parts = []
  if (args.chat) parts.push(`聊天 ${clipText(args.chat, 40)}`)
  if (args.to) parts.push(`目标 ${clipText(args.to, 40)}`)
  if (Array.isArray(args.message_ids) && args.message_ids.length) parts.push(`消息 ${args.message_ids.slice(0, 10).join(',')}`)
  else if (args.message_id !== undefined && args.message_id !== null) parts.push(`消息 ${args.message_id}`)
  if (args.user) parts.push(`用户 ${clipText(args.user, 30)}`)
  else if (args.user_id !== undefined && args.user_id !== null) parts.push(`用户 ${args.user_id}`)
  if (args.selector) parts.push(`选择器 ${clipText(args.selector, 50)}`)
  else if (args.placeholder) parts.push(`输入框 ${clipText(args.placeholder, 30)}`)
  else if (args.action === 'click' && args.text) parts.push(`元素 ${clipText(args.text, 30)}`)
  if (args.action === 'press') parts.push(`按键 ${clipText(args.key || 'Enter', 20)}`)
  if (args.emoji) parts.push(`表情 ${clipText(args.emoji, 8)}`)
  if (args.format) parts.push(`格式 ${String(args.format).toUpperCase()}`)
  if (args.limit) parts.push(`数量 ${args.limit}`)
  if (args.seconds) parts.push(`时长 ${args.seconds}s`)
  if (args.file) {
    try { parts.push(`文件 ${clipText(path.basename(String(args.file)), 40)}`) }
    catch { parts.push('文件') }
  }
  return parts.join(' · ')
}
function auditResult(result) {
  if (!result || typeof result !== 'object') return ''
  const parts = []
  const id = result.message_id ?? result.message?.message_id ?? result.message?.id ?? result.messages?.[0]?.id
  if (id !== undefined && id !== null) parts.push(`消息 ${id}`)
  if (result.count !== undefined && result.count !== null) parts.push(`${result.count} 条`)
  if (result.bytes !== undefined && result.bytes !== null) parts.push(`${result.bytes} 字节`)
  if (result.kicked) parts.push('已移出')
  if (result.left) parts.push('已退出')
  if (result.reacted !== undefined && result.reacted !== null) parts.push('已回应')
  if (result.path) parts.push(`文件 ${clipText(path.basename(String(result.path)), 40)}`)
  return parts.join(' · ')
}
const fileSig = args => {
  if(!args.file) return ''
  try { const st=fs.statSync(path.resolve(String(args.file))); return `${st.size}:${st.mtimeMs}` } catch { return 'missing' }
}
export const fileDigest = args => {
  if (!args?.file) return ''
  let fd
  try {
    const full = path.resolve(String(args.file))
    if (!fs.statSync(full).isFile()) return 'missing'
    const hash = createHash('sha256')
    const buffer = Buffer.alloc(1024 * 1024)
    fd = fs.openSync(full, 'r')
    while (true) {
      const read = fs.readSync(fd, buffer, 0, buffer.length, null)
      if (!read) break
      hash.update(buffer.subarray(0, read))
    }
    return hash.digest('hex')
  } catch { return 'missing' }
  finally { if (fd !== undefined) { try { fs.closeSync(fd) } catch {} } }
}
// Streaming version used by the tool path so hashing a large file does not block
// the event loop, panel updates or login timers.
export async function fileDigestAsync(args) {
  if (!args?.file) return ''
  try {
    const full = path.resolve(String(args.file))
    const stat = await fs.promises.stat(full)
    if (!stat.isFile()) return 'missing'
    const hash = createHash('sha256')
    for await (const chunk of fs.createReadStream(full)) hash.update(chunk)
    return hash.digest('hex')
  } catch { return 'missing' }
}
function uploadRoots() {
  const roots = ['/sdcard/Download/DSH-Go', path.join(BASE, 'tg-uploads'), path.join(BASE, 'tg-downloads')]
  roots.push(...String(process.env.DSH_TG_UPLOAD_DIRS || '').split(path.delimiter).filter(Boolean))
  return roots.map(root => { try { return fs.realpathSync(root) } catch { return path.resolve(root) } })
}
function assertUploadPath(args) {
  if (!args?.file) return
  let full
  try { full = fs.realpathSync(path.resolve(String(args.file))) } catch { throw Error('文件不存在或无法读取') }
  const roots = uploadRoots()
  if (!roots.some(root => full === root || full.startsWith(`${root}${path.sep}`))) throw Error('文件不在允许的上传目录')
  let stat
  try { stat = fs.statSync(full) } catch { throw Error('文件不存在或无法读取') }
  if (!stat.isFile()) throw Error('文件不是可发送的普通文件')
}
// Build a bounded native tool card from the tool call and its canonical result.
// Returns { 'dsh-go/view': view } or {} when a card should not be drawn.
export function toolView(tool, args, value) {
  try {
    if (!value || typeof value !== 'object') return {}
    if (value.confirmation_required === true) {
      const label = actionLabel(args?.action)
      return packView({
        type: 'stack', title: `等待确认${label}`, children: [
          { type: 'callout', tone: 'info', text: clipText(value.message || '请在面板批准后重试', 180) },
        ],
      })
    }
    if (value.ok !== true) return {}
    const action = String(args?.action || '')
    if (action === 'send' || action === 'forward') {
      const id = value.message_id || value.message?.id || value.message?.message_id || value.messages?.[0]?.id
      const items = [['目标', clipText(action === 'forward' ? args.to : args.chat, 60)]]
      if (id != null) items.push(['消息 ID', String(id)])
      const children = [{ type: 'keyValue', items }]
      if (action === 'forward') children.push({ type: 'text', text: `来源：${clipText(args.chat, 60)}`, tone: 'muted' })
      if (args.file) children.push({ type: 'text', text: `文件：${clipText(path.basename(String(args.file)), 60)}`, tone: 'muted' })
      return packView({ type: 'stack', title: action === 'forward' ? '已转发' : '已发送', children })
    }
    if (action === 'read' || action === 'search' || action === 'search_all') {
      const messages = Array.isArray(value.messages) ? value.messages : []
      const title = action === 'search_all' ? `全局搜索 · ${messages.length} 条`
        : action === 'search' ? `搜索 · ${messages.length} 条` : `消息 · ${messages.length} 条`
      const children = []
      if (!messages.length) children.push({ type: 'text', text: '没有消息', tone: 'muted' })
      else children.push({ type: 'list', items: messages.slice(0, 8).map(msg => ({
        title: clipText(msg.chat_title ? `${msg.chat_title} · ${msg.sender_name || `#${msg.id}`}` : (msg.sender_name || `#${msg.id}`), 60),
        subtitle: clipText(msg.text || (msg.media_type ? `[${msg.media_type}]` : ''), 120),
      })) })
      if (messages.length > 8) children.push({ type: 'text', text: `另有 ${messages.length - 8} 条未显示`, tone: 'muted' })
      return packView({ type: 'stack', title, children })
    }
    if (action === 'download') {
      return packView({ type: 'stack', title: '附件已下载', children: [
        { type: 'keyValue', items: [
          ['文件', clipText(value.path ? path.basename(String(value.path)) : '附件', 60)],
          ['大小', value.size != null ? `${value.size} 字节` : '—'],
        ] },
        { type: 'text', text: clipText(value.path, 160), tone: 'muted' },
      ] })
    }
    if (action === 'export_chat') {
      return packView({ type: 'stack', title: '聊天已导出', children: [
        { type: 'keyValue', items: [
          ['聊天', clipText(value.chat?.title || args.chat, 60)],
          ['格式', String(value.format || args.format || 'json').toUpperCase()],
          ['消息', String(value.count ?? '—')],
          ['大小', value.bytes != null ? `${value.bytes} 字节` : '—'],
        ] },
        { type: 'text', text: clipText(value.path, 160), tone: 'muted' },
      ] })
    }
    if (action === 'react') {
      return packView({ type: 'stack', title: '已回应', children: [
        { type: 'keyValue', items: [
          ['聊天', clipText(args.chat, 60)],
          ['消息 ID', String(value.reacted ?? args.message_id ?? '—')],
          ['表情', clipText(value.emoji || args.emoji, 16)],
        ] },
      ] })
    }
    if (action === 'unread') {
      const chats = Array.isArray(value.chats) ? value.chats : []
      const countOf = chat => Number(chat.unread ?? chat.count) || 0
      const total = value.total !== undefined && value.total !== null
        ? Number(value.total) || 0
        : chats.reduce((sum, chat) => sum + countOf(chat), 0)
      const children = [{ type: 'metric', label: '未读消息', value: String(total) }]
      if (chats.length) children.push({ type: 'list', items: chats.slice(0, 8).map(chat => ({
        title: clipText(chat.title, 60),
        subtitle: chat.mentions ? `${countOf(chat)} 条 · ${chat.mentions} 次提及` : `${countOf(chat)} 条`,
        trailing: String(countOf(chat)),
      })) })
      else children.push({ type: 'text', text: '没有未读消息', tone: 'muted' })
      return packView({ type: 'stack', title: '未读汇总', children })
    }
    if (action === 'health') {
      const items = [['账号', clipText(value.profile_name || value.username || args.account, 60)]]
      if (value.twofa !== undefined && value.twofa !== null) items.push(['两步验证', value.twofa ? '已开启' : '未开启'])
      if (value.session_updated_at) items.push(['会话更新', clipText(value.session_updated_at, 40)])
      if (value.token_updated_at) items.push(['Token 更新', clipText(value.token_updated_at, 40)])
      return packView({ type: 'stack', title: '账号健康检查', children: [{ type: 'keyValue', items }] })
    }
    if (action === 'status' || action === 'whoami') {
      const items = [['账号', clipText(value.profile_name || value.username || args.account, 60)]]
      if (value.username) items.push(['用户名', '@' + clipText(value.username, 40)])
      if (value.user_id != null) items.push(['用户 ID', String(value.user_id)])
      return packView({ type: 'stack', title: '账号状态', children: [{ type: 'keyValue', items }] })
    }
    if (action === 'chats') {
      const chats = Array.isArray(value.chats) ? value.chats : []
      return packView({ type: 'stack', title: `会话 · ${chats.length} 个`, children: [
        { type: 'list', items: chats.slice(0, 8).map(chat => ({
          title: clipText(chat.title, 60),
          subtitle: clipText(chat.username ? '@' + chat.username : (chat.type || ''), 40),
          trailing: chat.unread ? String(chat.unread) : '',
        })) },
      ] })
    }
    return {}
  } catch {
    return {}
  }
}
function packView(view) {
  try {
    const text = JSON.stringify(view)
    return text.length < 7800 ? { 'dsh-go/view': view } : {}
  } catch {
    return {}
  }
}
export function sendLike(backend, action) {
  return action === 'send' || (backend === 'api' && action === 'forward')
}
const identityOf = info => JSON.stringify([info?.user_id ?? null, info?.checked_at ?? ''])
function needsChat(backend, action) {
  if (backend === 'web') return ['read', 'send'].includes(action)
  if (backend === 'bot') return ['send', 'get_chat', 'get_chat_member', 'get_chat_administrators', 'ban_chat_member', 'unban_chat_member', 'leave', 'react'].includes(action)
  return ['read', 'search', 'send', 'download', 'react', 'admins', 'members', 'chat_info', 'my_rights', 'edit', 'delete', 'pin', 'unpin', 'forward', 'export_chat', 'promote', 'demote', 'mute', 'ban', 'unban', 'kick', 'leave'].includes(action)
}
function enforce(info, backend, action, args) {
  const mutating = isMutating(backend, action, args)
  const managing = isManaging(backend, action)
  const guard = guardOf(info)
  if (guard && action !== 'status' && (mutating || managing)) {
    return { error: 'paused', message: `${guardText(guard)}，请在 Telegram 多账号面板确认后恢复` }
  }
  const policy = policyOf(info)
  if (mutating && policy.readOnly) return { error: 'read_only', message: '该账号已开启只读模式，无法执行此操作' }
  if (managing && policy.noManage) return { error: 'no_manage', message: '该账号已禁止管理操作' }
  return null
}

const helperBackend = file => file === 'telegram_api.py' ? 'api' : file === 'telegram_bot.py' ? 'bot' : 'web'
function runHelper(file,args,exec) {
  const web = file.endsWith('.mjs')
  const started=Date.now()
  const helper=path.basename(file)
  const target=auditTarget(args||{})
  const unsure = sendLike(helperBackend(file), args.action)
    ? `，${args.action === 'forward' ? '转发' : '发送'}结果未确认，请勿重发` : ''
  return new Promise((resolve,reject) => {
    const abort = () => finish(new Error('操作已取消'+unsure))
    if(exec?.signal?.aborted) return reject(new Error('操作已取消'))
    appendDetailedLog({type:'helper',event:'start',file:helper,action:args?.action,account:args?.account,target})
    const child = spawn(web?process.execPath:pythonExecutable(),web?[script(file)]:['-B',script(file),'json'],{
      stdio:['pipe','pipe','pipe'],detached:true,env:{...process.env,PYTHONIOENCODING:'utf-8'}
    })
    const timer = setTimeout(()=>finish(new Error('操作超时'+unsure)),args.file || args.action==='export_chat' ? 300000 : file==='telegram_bot.py'?120000:180000)
    let stdout='',stderr='',settled=false
    function finish(error,result) {
      if(settled) return
      settled=true
      clearTimeout(timer)
      exec?.signal?.removeEventListener('abort',abort)
      if(error) {
        appendDetailedLog({type:'helper',event:'error',file:helper,action:args?.action,account:args?.account,ok:false,error:error.message,stderr,target,durationMs:Date.now()-started})
        if(child.exitCode===null && child.pid) {
          try { process.kill(-child.pid,'SIGTERM') } catch { try { child.kill('SIGTERM') } catch {} }
          const hard=setTimeout(()=>{ if(child.exitCode===null) try { process.kill(-child.pid,'SIGKILL') } catch {} },2000)
          hard.unref?.()
        }
        reject(error)
      } else {
        appendDetailedLog({type:'helper',event:'end',file:helper,action:args?.action,account:args?.account,ok:result?.ok!==false,outcome:result?.outcome,error:result?.error,target,result:auditResult(result),stderr,durationMs:Date.now()-started})
        resolve(result)
      }
    }
    exec?.signal?.addEventListener('abort',abort,{once:true})
    child.on('error',()=>finish(Error('本地服务启动失败，请检查运行环境')))
    child.stdout.setEncoding('utf8')
    child.stdout.on('data',chunk=>{stdout+=chunk})
    child.stderr.setEncoding('utf8')
    child.stderr.on('data',chunk=>{stderr=(stderr+chunk).slice(-8192)})
    child.once('close',code=>{
      if(settled) return
      let data
      try {data=JSON.parse(stdout.trim().split('\n').pop())} catch {}
      if(code!==0 || !data || typeof data!=='object') return finish(Error('本地服务没有返回有效结果'+unsure))
      if(data.ok===false && data.outcome!=='unknown') return finish(Error(data.error||'操作失败'))
      finish(null,data)
    })
    child.stdin.on('error',()=>{})
    child.stdin.end(JSON.stringify(args))
  })
}

async function executeToolInternal(tool,args,exec) {
  const map=readPortMap()
  if(map.enabled===false) throw Error('请先启用 Telegram 插件')
  if(tool==='web') {
    if(args.action==='login_start') return beginLogin('web',args.account)
    if(args.action==='api_login_start') return beginLogin('api')
    if(args.action==='login_status') return loginStatus(args.account || map.pendingLogin || activeAccountOf(map))
  }
  const raw=args.account || activeAccountOf(map)
  if(!raw) throw Error('请先在面板添加账号')
  const account=normalizeAccount(raw)
  const info=getAccount(map,account)
  const backend=accountBackend(info)
  if(tool!==backend && !(tool==='web' && backend==='api' && ['status','read','send','confirm_status'].includes(args.action))) {
    throw Error('当前账号类型不匹配，请先切换账号或工具')
  }
  if(info.logging_in) throw Error('账号正在登录，请完成或取消后再操作')
  if(args.action==='confirm_status') return {ok:true,account,backend,pending:pendingForAccount(account),guard:guardOf(info)}
  const action=String(args.action||'')
  const send=sendLike(backend,action)
  if(map.globalPause===true && (isMutating(backend,action,args)||isManaging(backend,action))) {
    appendAudit({account,backend,action,ok:false,error:'global_pause',target:auditTarget(args)})
    throw Error('插件已全局暂停，请先在面板恢复所有账号')
  }
  const initialDenied=enforce(info,backend,action,args)
  if(initialDenied) {
    appendAudit({account,backend,action,ok:false,error:initialDenied.error,target:auditTarget(args)})
    throw Error(initialDenied.message)
  }
  const initialPolicy=policyOf(info)
  let callArgs={...args,account}
  if(action==='send' && !String(callArgs.chat||'').trim() && initialPolicy.defaultChat) callArgs.chat=initialPolicy.defaultChat
  if(needsChat(backend,action) && !String(callArgs.chat||'').trim()) throw Error('请指定目标聊天 chat')
  if(backend==='api' && action==='forward' && !String(callArgs.to||'').trim()) throw Error('请指定转发目标 to')
  await requireDeps(backend==='api'?'python':backend)
  return await withAccountLock(account, async () => {
    // Re-read and re-check everything inside the account lock. Policy changes made while
    // waiting for the lock, and account switches/logins, must take effect before approval
    // is consumed or the helper runs.
    const latest=readPortMap()
    if(latest.enabled===false) throw Error('请先启用 Telegram 插件')
    const checked=getAccount(latest,account,backend)
    if((!args.account && activeAccountOf(latest)!==account) || checked.user_id!==info.user_id || checked.checked_at!==info.checked_at) {
      throw Error('账号已变化，请重新确认')
    }
    if(checked.logging_in) throw Error('账号正在登录，请完成或取消后再操作')
    if(latest.globalPause===true && (isMutating(backend,action,args)||isManaging(backend,action))) {
      appendAudit({account,backend,action,ok:false,error:'global_pause',target:auditTarget(callArgs)})
      throw Error('插件已全局暂停，请先在面板恢复所有账号')
    }
    const denied=enforce(checked,backend,action,args)
    if(denied) {
      appendAudit({account,backend,action,ok:false,error:denied.error,target:auditTarget(callArgs)})
      throw Error(denied.message)
    }
    const policy=policyOf(checked)
    callArgs={...args,account}
    if(backend==='web' && ['click','type','press'].includes(action)) callArgs.allowComposer=policy.confirmSend!==true
    else delete callArgs.allowComposer
    if(action==='send' && !String(callArgs.chat||'').trim() && policy.defaultChat) callArgs.chat=policy.defaultChat
    if(needsChat(backend,action) && !String(callArgs.chat||'').trim()) throw Error('请指定目标聊天 chat')
    if(backend==='api' && action==='forward' && !String(callArgs.to||'').trim()) throw Error('请指定转发目标 to')
    if(send && callArgs.file) assertUploadPath(callArgs)
    if(send) {
      const rate=checkSendRate(account,sendLimitsOf(checked))
      if(!rate.ok) {
        try { await setGuard(account,{reason:'rate',until:rate.retryAt}) } catch {}
        appendAudit({account,backend,action,ok:false,error:'rate_limit',target:auditTarget(callArgs)})
        notifyPanel()
        const labels={interval:'连续发送间隔不足',hourly:'每小时发送次数已达上限',daily:'每日发送次数已达上限',quiet:'当前处于静默时段'}
        throw Error(`${labels[rate.reason]||'发送频率限制'}，账号已自动暂停，请稍后再试`)
      }
    }
    // Chat export always asks for panel approval before anything is written.
    const exportAction = backend==='api' && action==='export_chat'
    let confirmedFileSha256=null
    const manageAction=isManaging(backend,action)
    const needsApproval=(send && policy.confirmSend) || (manageAction && policy.confirmManage) || exportAction
    const confirmId=String(callArgs.confirm_id||'').trim()
    if(needsApproval || confirmId) {
      if(!confirmId) {
        const pending=createPending({account,backend,action,args:callArgs,summary:{
          chat:callArgs.chat,preview:previewOf(callArgs),fileSig:fileSig(callArgs),
          identity:identityOf(checked),fileSha256:await fileDigestAsync(callArgs),
        }})
        notifyPanel()
        return {ok:false,confirmation_required:true,confirmation_id:pending.id,summary:{account,chat:pending.chat,preview:pending.preview},message:`请在 Telegram 多账号面板批准本次${actionLabel(action)}；批准后会自动执行，无需再带 confirm_id 重试`}
      }
      const consumed=consumePending(confirmId,{
        account,backend,action,args:callArgs,
        fileSig:fileSig(callArgs),identity:identityOf(checked),fileSha256:await fileDigestAsync(callArgs),
      })
      if(!consumed.ok) {
        appendAudit({account,backend,action,ok:false,error:consumed.confirmation_required?'confirm_required':'confirm_rejected',target:auditTarget(callArgs)})
        return consumed
      }
      confirmedFileSha256=consumed.fileSha256||''
      notifyPanel()
      delete callArgs.confirm_id
    } else {
      delete callArgs.confirm_id
    }
    // The digest is added only after the pending confirmation was checked, so it cannot
    // change the hash that the user approved. A confirmed send reuses the approved hash;
    // helpers verify the file against it and reject a swap after approval.
    if(send && callArgs.file) callArgs.file_sha256=confirmedFileSha256!==null?confirmedFileSha256:await fileDigestAsync(callArgs)
    let idempotency=null
    if(send && typeof callArgs.idempotency_key==='string' && callArgs.idempotency_key.trim()) {
      const key=callArgs.idempotency_key.trim()
      if(key.length>128) {
        appendAudit({account,backend,action,ok:false,error:'idempotency_rejected',target:auditTarget(callArgs)})
        throw Error('idempotency_key 过长')
      }
      const hash=hashArgs(callArgs)
      const reservation=reserveSend(account,backend,key,hash)
      if(!reservation.reserved) {
        const duplicate=reservation.duplicate===true
        appendAudit({account,backend,action,ok:reservation.ok===true,outcome:duplicate?'duplicate':reservation.outcome,error:duplicate?'duplicate':'idempotency_rejected',target:auditTarget(callArgs)})
        return reservation
      }
      idempotency={key,hash}
    }
    let result
    try {
      const helper={web:'cli.mjs',api:'telegram_api.py',bot:'telegram_bot.py'}[backend]
      result=await runHelper(helper,callArgs,exec)
    } catch(e) {
      const text=e.message||''
      const unknown=/结果未确认/.test(text) || (send && /超时/.test(text))
      const flood=text.includes('限流')
      if(send && unknown) {
        try { recordSendRate(account) } catch {}
      }
      appendAudit({account,backend,action,ok:false,error:unknown?'unknown':flood?'flood':'failed',target:auditTarget(callArgs)})
      if(unknown) {
        try { await setGuard(account,{reason:'unknown'}) } catch {}
        notifyPanel()
      } else if(flood) {
        const seconds=Number(text.match(/(\d+)/)?.[1])||60
        try { await setGuard(account,{reason:'flood',until:Date.now()+seconds*1000+1000}) } catch {}
        notifyPanel()
      }
      if(idempotency) {
        try { await settleSend(account,backend,idempotency.key,idempotency.hash,{status:unknown?'unknown':'failed'}) } catch {}
      }
      throw e
    }
    const unknownResult=result?.ok===false && (result.outcome==='unknown' || (send && typeof result.error==='string' && /结果未确认/.test(result.error)))
    const manualWebSend=backend==='web' && ['click','type','press'].includes(action) && result?.sent===true
    if(send && (result.ok!==false || unknownResult)) {
      try { recordSendRate(account) } catch {}
    } else if(manualWebSend) {
      try { recordSendRate(account) } catch {}
      const rate=checkSendRate(account,sendLimitsOf(checked))
      if(!rate.ok) {
        try { await setGuard(account,{reason:'rate',until:rate.retryAt}) } catch {}
        notifyPanel()
      }
    }
    appendAudit({account,backend,action,ok:result.ok!==false,outcome:result.outcome,error:result.error?(unknownResult?'unknown':result.error.includes('限流')?'flood':'failed'):undefined,target:auditTarget(callArgs),result:auditResult(result)})
    if(unknownResult) {
      try { await setGuard(account,{reason:'unknown'}) } catch {}
      notifyPanel()
    } else if(typeof result.error==='string' && result.error.includes('限流')) {
      const seconds=Number(result.error.match(/(\d+)/)?.[1])||60
      try { await setGuard(account,{reason:'flood',until:Date.now()+seconds*1000+1000}) } catch {}
      notifyPanel()
    }
    if(idempotency) {
      const record=result.ok===false && unknownResult ? {status:'unknown'} : result.ok ? {status:'sent',result:{message_id:result.message_id||result.message?.id||result.message?.message_id||result.messages?.[0]?.id||null,chat:result.chat||callArgs.chat}} : {status:'failed'}
      try { await settleSend(account,backend,idempotency.key,idempotency.hash,record) }
      catch {
        try { await setGuard(account,{reason:'unknown'}) } catch {}
        notifyPanel()
        throw Error('发送结果已返回，但幂等记录保存失败，请手动核实，不要重发')
      }
    }
    return result
  })
}

async function executeTool(tool,args,exec) {
  const started=Date.now()
  const action=String(args?.action ?? '')
  const target=auditTarget(args||{})
  appendDetailedLog({type:'tool',event:'start',tool,action,account:args?.account,backend:tool,target})
  try {
    const result=await executeToolInternal(tool,args,exec)
    appendDetailedLog({type:'tool',event:'end',tool,action,account:result?.account||args?.account,backend:result?.backend||tool,ok:result?.ok!==false,outcome:result?.confirmation_required?'confirmation_required':result?.outcome,error:result?.error,message:result?.confirmation_required?'等待面板确认':undefined,target,result:auditResult(result),durationMs:Date.now()-started})
    return result
  } catch(e) {
    appendDetailedLog({type:'tool',event:'error',tool,action,account:args?.account,backend:tool,ok:false,error:e?.message||String(e),target,durationMs:Date.now()-started})
    throw e
  }
}

async function runApprovedPending(id) {
  const item=readPending().find(entry=>entry.id===id)
  if(!item) throw Error('确认请求已失效')
  if(!item.args || typeof item.args!=='object' || Array.isArray(item.args)) throw Error('确认记录缺少原始参数，请重新发起')
  const tool=item.backend==='web'?'web':item.backend==='api'?'api':'bot'
  return executeTool(tool,{...item.args,account:item.account,confirm_id:item.id},undefined)
}

function registerTools(ctx) {
  ctx.tools.register({
    name: 'telegram_web',
    description:
      '使用本机 Chromium 操作 Telegram 网页版，也支持路由 API 账号的 status/read/send。'
      + '账号默认使用面板当前账号；action=login_start 启动网页登录，action=api_login_start 启动 API 登录。'
      + '支持 status、read、goto、send、click、type、press、screenshot、confirm_status；API 账号仅支持 status、read、send、confirm_status。'
      + 'read/send 须明确指定 chat；结果未确认时不得自动重发。支持只读模式、发送前确认、禁止管理、管理操作前确认、操作记录和异常暂停。'
      + '凭据和验证码只保存在本机，不要在聊天里向用户索要。',
    parameters: {
      type: 'object',
      additionalProperties: false,
      required: ['action'],
      properties: {
        action: {
          type: 'string',
          enum: ['login_start', 'api_login_start', 'login_status', 'status', 'read', 'goto', 'send', 'click', 'type', 'press', 'screenshot', 'confirm_status'],
          description: '要执行的 Telegram 操作。',
        },
        account: { type: 'string', description: '账号标识，默认当前账号。' },
        chat: { type: 'string', description: '聊天/频道用户名或数字 ID。' },
        text: { type: 'string', description: '要发送或输入的文字。' },
        url: { type: 'string', description: '要打开的 web.telegram.org/a/ 页面地址。' },
        selector: { type: 'string', description: 'Click/type 使用的 CSS 选择器。' },
        placeholder: { type: 'string', description: 'Type 时按 placeholder 查找输入框。' },
        exact: { type: 'boolean', description: 'Click 按文字查找时是否精确匹配。' },
        replace: { type: 'boolean', description: 'Type 时是否覆盖输入框原内容。' },
        submit: { type: 'boolean', description: 'Type 后是否按 Enter。' },
        key: { type: 'string', description: 'Press 的按键，例如 Enter、Escape。' },
        path: { type: 'string', description: 'Screenshot 的保存路径。' },
        limit: { type: 'integer', description: 'Read 返回的最大数量或字符数。' },
        confirm_id: { type: 'string', description: '发送前确认 ID；面板批准后会自动执行，通常无需再传入。' },
        idempotency_key: { type: 'string', description: '发送幂等键；相同键和内容不会重复发送。' },
      },
    },
    output: {
      schema: { type: 'object', additionalProperties: true },
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value, null, 2).slice(0, 14000) }],
      presentationMeta: (args, value) => toolView('web', args, value),
    },
    execute(args, exec) {
      return executeTool('web',args,exec)
    },
  })

  ctx.tools.register({
    name: 'telegram_api',
    description:
      '使用 Telethon API 操作已登录的 Telegram API 账号，支持状态、会话、未读汇总、读取、全局搜索、聊天导出、发送、媒体、编辑、删除、置顶、转发、回应、下载、成员、管理员权限、退出群组/频道和账号健康检查。'
      + '支持只读模式、发送前确认、禁止管理、管理操作前确认、操作记录和异常暂停；转发也受发送前确认和幂等约束；promote 未指定的权限默认不授予；账号默认使用面板当前账号。'
      + '聊天导出始终需要先在面板批准，文件只写入 /sdcard/Download/DSH-Go 或插件导出目录。'
      + 'api_id/api_hash、验证码和两步验证密码由用户在本地 API 登录页输入，不要在聊天里索要。',
    parameters: {
      type: 'object',
      additionalProperties: false,
      required: ['action'],
      properties: {
        action: {
          type: 'string',
          enum: ['status', 'whoami', 'health', 'chats', 'unread', 'read', 'search', 'search_all', 'export_chat', 'send', 'edit', 'delete', 'pin', 'unpin', 'forward', 'members', 'admins', 'chat_info', 'my_rights', 'promote', 'demote', 'mute', 'ban', 'unban', 'kick', 'leave', 'react', 'download', 'confirm_status'],
          description: '要执行的 Telegram API 操作。',
        },
        account: { type: 'string', description: 'API 账号标识，默认当前账号。' },
        chat: { type: 'string', description: '聊天/频道，例如 @channel 或 -1001234567890；export_chat 为导出目标。' },
        limit: { type: 'integer', description: '列表或读取数量；默认 20，最大 100；export_chat 默认 200、最大 1000。' },
        chats: { type: 'integer', description: 'search_all 扫描的最近会话数量，默认 20，最大 50。' },
        format: { type: 'string', enum: ['json', 'html'], description: 'export_chat 的导出格式，默认 json。' },
        message_id: { type: 'integer', description: '单条消息 ID。' },
        message_ids: { type: 'array', items: { type: 'integer' }, description: '多条消息 ID。' },
        text: { type: 'string', description: '要发送或编辑的文本。' },
        file: { type: 'string', description: '要发送的本地文件绝对路径，必须位于 /sdcard/Download/DSH-Go、tg-uploads 或 tg-downloads 内。' },
        voice_note: { type: 'boolean', description: '是否作为语音消息发送。' },
        reply_to: { type: 'integer', description: '回复的消息 ID。' },
        query: { type: 'string', description: '搜索关键词（search）。' },
        emoji: { type: 'string', description: '表情回应（react），例如 👍。' },
        path: { type: 'string', description: '下载目录或导出目录，必须位于 /sdcard/Download/DSH-Go 或插件目录内。' },
        file_id: { type: 'string', description: '机器人附件 file_id（download）。' },
        confirm_id: { type: 'string', description: '发送前确认 ID；面板批准后会自动执行，通常无需再传入。' },
        idempotency_key: { type: 'string', description: '发送幂等键；相同键和内容不会重复发送。' },
        to: { type: 'string', description: 'forward 的目标聊天。' },
        user: { type: 'string', description: '目标用户的 ID 或 username。' },
        seconds: { type: 'integer', description: 'mute 的临时禁言秒数；不填为长期。' },
        change_info: { type: 'boolean' },
        post_messages: { type: 'boolean' },
        edit_messages: { type: 'boolean' },
        delete_messages: { type: 'boolean' },
        ban_users: { type: 'boolean' },
        invite_users: { type: 'boolean' },
        pin_messages: { type: 'boolean' },
        add_admins: { type: 'boolean' },
        manage_call: { type: 'boolean' },
        anonymous: { type: 'boolean' },
      },
    },
    output: {
      schema: { type: 'object', additionalProperties: true },
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value, null, 2).slice(0, 14000) }],
      presentationMeta: (args, value) => toolView('api', args, value),
    },
    execute(args, exec) {
      return executeTool('api',args,exec)
    },
  })
  ctx.tools.register({
    name: 'telegram_bot',
    description:
      '使用 Telegram Bot API 操作已登录的机器人账号，支持状态、健康检查、未读汇总、发送消息和媒体、读取更新、读取会话、读取管理员、读取/封禁/解封成员、退出群组/频道、回应和下载附件。'
      + '支持只读模式、发送前确认、禁止管理、管理操作前确认、操作记录和异常暂停；本地文件必须位于允许的上传目录；账号默认使用面板当前账号。'
      + '机器人 Token 只保存在本机，不要在聊天里索要。',
    parameters: {
      type: 'object',
      additionalProperties: false,
      required: ['action'],
      properties: {
        action: {
          type: 'string',
          enum: ['status', 'health', 'unread', 'send', 'get_updates', 'get_chat', 'get_chat_member', 'get_chat_administrators', 'ban_chat_member', 'unban_chat_member', 'leave', 'react', 'download', 'confirm_status'],
          description: '要执行的 Telegram Bot 操作。',
        },
        account: { type: 'string', description: '机器人账号标识，默认当前账号。' },
        chat: { type: 'string', description: '聊天/频道 ID 或 @username。' },
        message_id: { type: 'integer', description: '目标消息 ID（react）。' },
        text: { type: 'string', description: '要发送的文本。' },
        file: { type: 'string', description: '要发送的本地文件绝对路径，必须位于 /sdcard/Download/DSH-Go、tg-uploads 或 tg-downloads 内。' },
        limit: { type: 'integer', description: 'get_updates 的最大条数。' },
        offset: { type: 'integer', description: 'get_updates 的 offset。' },
        user_id: { type: 'integer', description: '目标用户 ID。' },
        parse_mode: { type: 'string', description: '文本解析模式，如 HTML 或 Markdown。' },
        disable_notification: { type: 'boolean', description: '是否静默发送。' },
        reply_to: { type: 'integer', description: '回复的消息 ID。' },
        emoji: { type: 'string', description: '表情回应（react），例如 👍。' },
        file_id: { type: 'string', description: '附件 file_id（download）。' },
        path: { type: 'string', description: '下载目录，必须位于允许的下载目录内。' },
        confirm_id: { type: 'string', description: '发送前确认 ID；面板批准后会自动执行，通常无需再传入。' },
        idempotency_key: { type: 'string', description: '发送幂等键；相同键和内容不会重复发送。' },
      },
    },
    output: {
      schema: { type: 'object', additionalProperties: true },
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value, null, 2).slice(0, 14000) }],
      presentationMeta: (args, value) => toolView('bot', args, value),
    },
    execute(args, exec) {
      return executeTool('bot',args,exec)
    },
  })
}

function registerNative(ctx) {
  registerPanel(ctx, runPython, (args, exec) => runHelper('telegram_bot.py', args, exec), runApprovedPending)
}

export function apply(ctx) {
  ctx.inject(['tools'], (ctx) => registerTools(ctx))
  ctx.inject(['dshGo'], (ctx) => registerNative(ctx))
}
