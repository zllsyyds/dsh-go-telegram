// Native Telegram panel and tools. Credentials remain in the local helpers.
import { spawn } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { readPortMap, activeAccountOf, getAccount, accountBackend, normalizeAccount } from './accounts.mjs'
import { requireDeps, pythonExecutable, notifyPanel } from './environment.mjs'
import { beginLogin, loginStatus } from './login.mjs'
import { registerPanel } from './panel.mjs'
import { policyOf, isMutating, isManaging, guardOf, guardText, setGuard, createPending, consumePending, pendingForAccount, appendAudit, hashArgs, reserveSend, settleSend, withAccountLock } from './safety.mjs'

export const name = 'dsh-go-telegram'
const script = file => path.resolve(import.meta.dirname,'../server',file)
const runPython = (args,exec) => runHelper('telegram_api.py',args,exec)
const previewOf = args => {
  if(args.file) {
    const full=path.resolve(String(args.file))
    let size=''
    try { size=` · ${fs.statSync(full).size} 字节` } catch {}
    return `文件 ${full}${size}`
  }
  return String(args.text||'').replace(/[\x00-\x1f\u202a-\u202e\u2066-\u2069]/gu,' ').replace(/\s+/g,' ').trim() || '（无文本）'
}
const fileSig = args => {
  if(!args.file) return ''
  try { const st=fs.statSync(path.resolve(String(args.file))); return `${st.size}:${st.mtimeMs}` } catch { return 'missing' }
}
function needsChat(backend, action) {
  if (backend === 'web') return ['read', 'send'].includes(action)
  if (backend === 'bot') return ['send', 'get_chat', 'get_chat_member', 'get_chat_administrators', 'ban_chat_member', 'unban_chat_member', 'react'].includes(action)
  return ['read', 'search', 'send', 'download', 'react', 'admins', 'members', 'chat_info', 'my_rights', 'edit', 'delete', 'pin', 'unpin', 'forward', 'promote', 'demote', 'mute', 'ban', 'unban', 'kick'].includes(action)
}

function runHelper(file,args,exec) {
  const web = file.endsWith('.mjs')
  const unsure = args.action==='send' ? '，发送结果未确认，请勿重发' : ''
  return new Promise((resolve,reject) => {
    const abort = () => finish(new Error('操作已取消'+unsure))
    if(exec?.signal?.aborted) return reject(new Error('操作已取消'))
    const child = spawn(web?process.execPath:pythonExecutable(),web?[script(file)]:['-B',script(file),'json'],{
      stdio:['pipe','pipe','ignore'],detached:true,env:{...process.env,PYTHONIOENCODING:'utf-8'}
    })
    const timer = setTimeout(()=>finish(new Error('操作超时'+unsure)),args.file?300000:file==='telegram_bot.py'?120000:180000)
    let stdout='',settled=false
    function finish(error,result) {
      if(settled) return
      settled=true
      clearTimeout(timer)
      exec?.signal?.removeEventListener('abort',abort)
      if(error) {
        if(child.exitCode===null && child.pid) {
          try { process.kill(-child.pid,'SIGTERM') } catch { try { child.kill('SIGTERM') } catch {} }
          const hard=setTimeout(()=>{ if(child.exitCode===null) try { process.kill(-child.pid,'SIGKILL') } catch {} },2000)
          hard.unref?.()
        }
        reject(error)
      } else resolve(result)
    }
    exec?.signal?.addEventListener('abort',abort,{once:true})
    child.on('error',()=>finish(Error('本地服务启动失败，请检查运行环境')))
    child.stdout.setEncoding('utf8')
    child.stdout.on('data',chunk=>{stdout+=chunk})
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

async function executeTool(tool,args,exec) {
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
  if(tool!==backend && !(tool==='web' && backend==='api' && ['status','read','send','confirm_status'].includes(args.action)) &&
      !(backend==='bot' && ['status','send','confirm_status'].includes(args.action))) throw Error('当前账号类型不匹配，请先切换账号或工具')
  if(args.action==='confirm_status') return {ok:true,account,backend,pending:pendingForAccount(account),guard:guardOf(info)}
  const mutating=isMutating(backend,args.action,args)
  const managing=isManaging(backend,args.action)
  const guard=guardOf(info)
  if(guard && args.action!=='status' && (mutating || managing)) {
    appendAudit({account,backend,action:args.action,ok:false,error:'paused'})
    throw Error(`${guardText(guard)}，请在 Telegram 多账号面板确认后恢复`)
  }
  const policy=policyOf(info)
  if(mutating && policy.readOnly) {
    appendAudit({account,backend,action:args.action,ok:false,error:'read_only'})
    throw Error('该账号已开启只读模式，无法执行此操作')
  }
  if(managing && policy.noManage) {
    appendAudit({account,backend,action:args.action,ok:false,error:'no_manage'})
    throw Error('该账号已禁止管理操作')
  }
  let callArgs={...args,account}
  if(args.action==='send' && !String(callArgs.chat||'').trim() && policy.defaultChat) callArgs.chat=policy.defaultChat
  if(needsChat(backend,args.action) && !String(callArgs.chat||'').trim()) throw Error('请指定目标聊天 chat')
  if(args.action==='send' && policy.confirmSend) {
    if(!callArgs.confirm_id) {
      const pending=createPending({account,backend,action:'send',args:callArgs,summary:{chat:callArgs.chat,preview:previewOf(callArgs),fileSig:fileSig(callArgs)}})
      notifyPanel()
      return {ok:false,confirmation_required:true,confirmation_id:pending.id,summary:{account,chat:pending.chat,preview:pending.preview},message:'请在 Telegram 多账号面板批准本次发送，然后用相同参数加 confirm_id 重试'}
    }
    const activeAccount=activeAccountOf(map)
    if(activeAccount!==account) throw Error('请切换回发起确认的账号')
    const consumed=consumePending(callArgs.confirm_id,{account,backend,action:'send',args:callArgs,activeAccount,fileSig:fileSig(callArgs)})
    if(!consumed.ok) return consumed
    notifyPanel()
    delete callArgs.confirm_id
  }
  await requireDeps(backend==='api'?'python':backend)
  const latest=readPortMap()
  const checked=getAccount(latest,account,backend)
  if((!args.account && activeAccountOf(latest)!==account) || checked.user_id!==info.user_id || checked.checked_at!==info.checked_at) throw Error('账号已变化，请重新确认')
  const latestPolicy=policyOf(checked)
  const latestGuard=guardOf(checked)
  if(latestGuard && args.action!=='status' && (mutating || managing)) throw Error(`${guardText(latestGuard)}，请在 Telegram 多账号面板确认后恢复`)
  if(mutating && latestPolicy.readOnly) throw Error('该账号已开启只读模式，无法执行此操作')
  if(managing && latestPolicy.noManage) throw Error('该账号已禁止管理操作')
  if(args.action==='send' && latestPolicy.confirmSend && !args.confirm_id) throw Error('已开启发送前确认，请重新发起')
  let idempotency=null
  if(args.action==='send' && typeof callArgs.idempotency_key==='string' && callArgs.idempotency_key.trim()) {
    const key=callArgs.idempotency_key.trim()
    if(key.length>128) throw Error('idempotency_key 过长')
    const hash=hashArgs(callArgs)
    const reservation=reserveSend(account,backend,key,hash)
    if(!reservation.reserved) return reservation
    idempotency={key,hash}
  }
  let result
  try {
    const helper={web:'cli.mjs',api:'telegram_api.py',bot:'telegram_bot.py'}[backend]
    const run=()=>runHelper(helper,callArgs,exec)
    result=await (mutating?withAccountLock(account,run):run())
  } catch(e) {
    const text=e.message||''
    const unknown=/结果未确认/.test(text) || (args.action==='send' && /超时/.test(text))
    const flood=text.includes('限流')
    appendAudit({account,backend,action:args.action,ok:false,error:unknown?'unknown':flood?'flood':'failed'})
    if(unknown) {await setGuard(account,{reason:'unknown'});notifyPanel()}
    else if(flood) {
      const seconds=Number(text.match(/(\d+)/)?.[1])||60
      await setGuard(account,{reason:'flood',until:Date.now()+seconds*1000+1000})
      notifyPanel()
    }
    if(idempotency) {
      try { settleSend(account,backend,idempotency.key,idempotency.hash,{status:unknown?'unknown':'failed'}) } catch {}
    }
    throw e
  }
  appendAudit({account,backend,action:args.action,ok:result.ok!==false,outcome:result.outcome,error:result.error?(result.outcome==='unknown'?'unknown':result.error.includes('限流')?'flood':'failed'):undefined})
  if(result.ok===false && result.outcome==='unknown') {await setGuard(account,{reason:'unknown'});notifyPanel()}
  else if(typeof result.error==='string' && result.error.includes('限流')) {
    const seconds=Number(result.error.match(/(\d+)/)?.[1])||60
    await setGuard(account,{reason:'flood',until:Date.now()+seconds*1000+1000})
    notifyPanel()
  }
  if(idempotency) {
    const record=result.ok===false && result.outcome==='unknown' ? {status:'unknown'} : result.ok ? {status:'sent',result:{message_id:result.message_id||result.message?.id||result.message?.message_id||null,chat:result.chat||callArgs.chat}} : {status:'failed'}
    try { settleSend(account,backend,idempotency.key,idempotency.hash,record) }
    catch {
      await setGuard(account,{reason:'unknown'});notifyPanel()
      throw Error('发送结果已返回，但幂等记录保存失败，请手动核实，不要重发')
    }
  }
  return result
}

function registerTools(ctx) {
  ctx.tools.register({
    name: 'telegram_web',
    description:
      '使用本机 Chromium 操作 Telegram 网页版，也支持路由 API 账号的 status/read/send。'
      + '账号默认使用面板当前账号；action=login_start 启动网页登录，action=api_login_start 启动 API 登录。'
      + '支持 status、read、goto、send、click、type、press、screenshot、confirm_status；API 账号仅支持 status、read、send、confirm_status。'
      + 'read/send 须明确指定 chat；结果未确认时不得自动重发。支持只读模式、发送前确认、操作记录和异常暂停。'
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
        confirm_id: { type: 'string', description: '发送前确认通过后，用同一请求和确认 ID 重试。' },
        idempotency_key: { type: 'string', description: '发送幂等键；相同键和内容不会重复发送。' },
      },
    },
    output: {
      schema: { type: 'object', additionalProperties: true },
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value, null, 2).slice(0, 14000) }],
    },
    execute(args, exec) {
      return executeTool('web',args,exec)
    },
  })

  ctx.tools.register({
    name: 'telegram_api',
    description:
      '使用 Telethon API 操作已登录的 Telegram API 账号，支持状态、会话、读取、搜索、发送、媒体、编辑、删除、置顶、转发、回应、下载、成员和管理员权限。'
      + '支持只读模式、发送前确认、操作记录和异常暂停；账号默认使用面板当前账号。'
      + 'api_id/api_hash、验证码和两步验证密码由用户在本地 API 登录页输入，不要在聊天里索要。',
    parameters: {
      type: 'object',
      additionalProperties: false,
      required: ['action'],
      properties: {
        action: {
          type: 'string',
          enum: ['status', 'whoami', 'chats', 'read', 'search', 'send', 'edit', 'delete', 'pin', 'unpin', 'forward', 'members', 'admins', 'chat_info', 'my_rights', 'promote', 'demote', 'mute', 'ban', 'unban', 'kick', 'react', 'download', 'confirm_status'],
          description: '要执行的 Telegram API 操作。',
        },
        account: { type: 'string', description: 'API 账号标识，默认当前账号。' },
        chat: { type: 'string', description: '聊天/频道，例如 @channel 或 -1001234567890。' },
        limit: { type: 'integer', description: '列表或读取数量；默认 20，最大 100。' },
        message_id: { type: 'integer', description: '单条消息 ID。' },
        message_ids: { type: 'array', items: { type: 'integer' }, description: '多条消息 ID。' },
        text: { type: 'string', description: '要发送或编辑的文本。' },
        file: { type: 'string', description: '要发送的本地文件绝对路径。' },
        voice_note: { type: 'boolean', description: '是否作为语音消息发送。' },
        reply_to: { type: 'integer', description: '回复的消息 ID。' },
        query: { type: 'string', description: '搜索关键词（search）。' },
        emoji: { type: 'string', description: '表情回应（react），例如 👍。' },
        path: { type: 'string', description: '下载目录，必须位于允许的下载目录内。' },
        file_id: { type: 'string', description: '机器人附件 file_id（download）。' },
        confirm_id: { type: 'string', description: '发送前确认通过后，用同一请求和确认 ID 重试。' },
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
    },
    execute(args, exec) {
      return executeTool('api',args,exec)
    },
  })
  ctx.tools.register({
    name: 'telegram_bot',
    description:
      '使用 Telegram Bot API 操作已登录的机器人账号，支持状态、发送消息和媒体、读取更新、读取会话、读取管理员、读取/封禁/解封成员、回应和下载附件。'
      + '支持只读模式、发送前确认、操作记录和异常暂停；账号默认使用面板当前账号。'
      + '机器人 Token 只保存在本机，不要在聊天里索要。',
    parameters: {
      type: 'object',
      additionalProperties: false,
      required: ['action'],
      properties: {
        action: {
          type: 'string',
          enum: ['status', 'send', 'get_updates', 'get_chat', 'get_chat_member', 'get_chat_administrators', 'ban_chat_member', 'unban_chat_member', 'react', 'download', 'confirm_status'],
          description: '要执行的 Telegram Bot 操作。',
        },
        account: { type: 'string', description: '机器人账号标识，默认当前账号。' },
        chat: { type: 'string', description: '聊天/频道 ID 或 @username。' },
        text: { type: 'string', description: '要发送的文本。' },
        file: { type: 'string', description: '要发送的本地文件绝对路径。' },
        limit: { type: 'integer', description: 'get_updates 的最大条数。' },
        offset: { type: 'integer', description: 'get_updates 的 offset。' },
        user_id: { type: 'integer', description: '目标用户 ID。' },
        parse_mode: { type: 'string', description: '文本解析模式，如 HTML 或 Markdown。' },
        disable_notification: { type: 'boolean', description: '是否静默发送。' },
        reply_to: { type: 'integer', description: '回复的消息 ID。' },
        emoji: { type: 'string', description: '表情回应（react），例如 👍。' },
        file_id: { type: 'string', description: '附件 file_id（download）。' },
        path: { type: 'string', description: '下载目录，必须位于允许的下载目录内。' },
        confirm_id: { type: 'string', description: '发送前确认通过后，用同一请求和确认 ID 重试。' },
        idempotency_key: { type: 'string', description: '发送幂等键；相同键和内容不会重复发送。' },
      },
    },
    output: {
      schema: { type: 'object', additionalProperties: true },
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value, null, 2).slice(0, 14000) }],
    },
    execute(args, exec) {
      return executeTool('bot',args,exec)
    },
  })
}

function registerNative(ctx) {
  registerPanel(ctx, runPython)
}

export function apply(ctx) {
  ctx.inject(['tools'], (ctx) => registerTools(ctx))
  ctx.inject(['dshGo'], (ctx) => registerNative(ctx))
}
