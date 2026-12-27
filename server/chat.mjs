// SPDX-FileCopyrightText: 2026 zllsyyds
// SPDX-License-Identifier: GPL-3.0-only
import { setTimeout as delay } from 'node:timers/promises'

export const HOME_URL = 'https://web.telegram.org/a/'

export function parseChat(chat) {
  if (typeof chat !== 'string' && !Number.isSafeInteger(chat)) throw new Error('请明确指定 chat')
  let value = String(chat ?? '').trim()
  if (value.startsWith(`${HOME_URL}#`)) value = value.slice(HOME_URL.length + 1)
  if (/^-?[1-9]\d{0,19}$/.test(value)) return { id: value, hash: `#${value}` }
  if (/^@?[a-z][a-z0-9_]{0,31}$/i.test(value)) {
    const username = value.replace(/^@/, '').toLowerCase()
    return { username, hash: `#@${username}` }
  }
  throw new Error('请用 chat 指定明确的 Telegram 用户名或数字 ID')
}

// Runs inside the page. Keep each identity check and its DOM operation in a
// single JS turn: no locator re-resolution or keystrokes aimed at a new focus.
function chatStep({ target, stage, text, limit, before }, doc = document) {
  const visible = el => el.getClientRects().length && !el.closest('[hidden], [aria-hidden="true"]')
  const all = (root, selector) => Array.from(root.querySelectorAll(selector)).filter(visible)
  const only = (root, selector) => {
    const nodes = all(root, selector)
    return nodes.length === 1 ? nodes[0] : null
  }
  const mismatch = { loading: true, error: '未能核实当前聊天与 chat 一致，已停止操作' }
  const { origin, pathname, hash } = doc.location
  if (origin !== 'https://web.telegram.org' || pathname !== '/a/') return mismatch
  const middle = only(doc, '#MiddleColumn')
  const header = middle && only(middle, '.MiddleHeader')
  const list = middle && only(middle, '.MessageList')
  if (!header || !list) return mismatch

  // Never use a display name, the sidebar, arbitrary message links, or the URL
  // alone as proof. A username deep link can redirect to a numeric peer hash.
  const ids = new Set()
  const names = new Set()
  const peers = [middle, list, header, ...all(header, '.ChatInfo, .ChatInfo .Avatar, .ChatInfo [data-username], .ChatInfo .username')]
  for (const el of peers) {
    for (const key of ['data-chat-id', 'data-peer-id']) {
      const id = el.getAttribute(key)
      if (id) ids.add(id)
    }
    const name = el.getAttribute('data-username') || (el.matches('.username') && el.textContent.trim())
    if (name) names.add(name.replace(/^@/, '').toLowerCase())
  }
  const [id] = ids
  if (ids.size > 1 || names.size > 1 || (before && before.id !== id)) return mismatch
  if (target.id) {
    if (id !== target.id || hash !== target.hash) return mismatch
  } else {
    if (!names.has(target.username)) return mismatch
    if (hash.toLowerCase() !== target.hash && !(id && /^-?[1-9]\d*$/.test(id) && hash === `#${id}`)) return mismatch
  }

  const messages = () => all(list, '.Message.message-list-item')
  function content(message) {
    const body = message.querySelector('.text-content')
    if (!body) return ''
    const copy = body.cloneNode(true)
    for (const el of copy.querySelectorAll('.MessageMeta, .RepliedMessage, .message-time')) el.remove()
    for (const br of copy.querySelectorAll('br')) br.replaceWith('\n')
    for (const emoji of copy.querySelectorAll('img.emoji[alt]')) emoji.replaceWith(emoji.alt)
    return copy.textContent.replace(/\r\n?/g, '\n')
  }
  if (stage === 'read') {
    return { text: messages().map(content).filter(Boolean).join('\n').slice(-limit) }
  }
  const editor = only(middle, '#editable-message-text[contenteditable="true"]')
  if (!editor) return { loading: true, error: '当前聊天没有唯一可用的消息输入框' }
  const empty = !editor.textContent && !editor.querySelector('img, video, [contenteditable="false"], .custom-emoji')
  const messageId = el => el.getAttribute('data-message-id') || el.id?.match(/^message(-?\d+)$/)?.[1]
  if (stage === 'confirm') {
    if (!empty) return { pending: true }
    for (const message of messages()) {
      const mid = messageId(message)
      if (!/^[1-9]\d*$/.test(mid) || BigInt(mid) <= BigInt(before.lastId)) continue
      if (!message.matches('.own') || content(message) !== text) continue
      const status = message.querySelector('.MessageOutgoingStatus')
      if (!status || status.querySelector('.icon-message-pending, .icon-message-failed, .icon-clock')) continue
      if (status.querySelector('.icon-message-succeeded, .icon-message-read, .icon-check, .icon-checks')) return { message_id: mid }
    }
    return { pending: true }
  }
  if (all(middle, '.ComposerEmbeddedMessage, .Composer .reply-preview, .Composer .edit-message, .Composer .attachment-preview').length) {
    return { error: '当前会话有回复、编辑或附件草稿，已停止操作' }
  }
  if (stage === 'ready' || stage === 'insert') {
    if (!empty) return { error: '当前会话已有草稿，未覆盖或发送' }
    if (stage === 'ready') return { id }
    editor.focus()
    if (doc.activeElement !== editor || doc.location.hash !== hash || editor.textContent || !doc.execCommand('insertText', false, text)) {
      return { error: '未能安全输入消息，未提交，请检查草稿' }
    }
    return { id }
  }
  if (stage !== 'submit' || editor.innerText.replace(/\r\n?/g, '\n') !== text) {
    return { error: '输入框内容与待发消息不符，未提交，请检查草稿' }
  }
  const send = only(middle, 'button.send.main-button, button[aria-label="Send Message"]')
  if (!send || send.disabled || send.getAttribute('aria-disabled') === 'true') return { error: '没有唯一可用的发送按钮，未提交，请检查草稿' }
  let lastId = 0n
  for (const message of messages()) {
    const mid = messageId(message)
    if (/^[1-9]\d*$/.test(mid) && BigInt(mid) > lastId) lastId = BigInt(mid)
  }
  send.click()
  return { id, lastId: String(lastId) }
}

export async function performChat(page, action, { timeout = 8000, settle = 350 } = {}) {
  const target = parseChat(action.chat)
  const info = { action: action.action, chat: target.hash.slice(1) }
  const text = String(action.text ?? '').replace(/\r\n?/g, '\n')
  const limit = Math.min(12000, Math.max(1, Math.trunc(Number(action.limit) || 12000)))
  const step = (stage, before) => page.evaluate(chatStep, { target, stage, before, text, limit })
  async function wait(stage, before) {
    const deadline = Date.now() + timeout
    while (true) {
      const result = await step(stage, before)
      if ((!result.loading && !result.pending) || Date.now() >= deadline || (stage === 'confirm' && result.error)) return result
      await delay(200)
    }
  }
  if (action.action === 'read') {
    const result = await wait('read')
    if (result.error) throw new Error(result.error)
    return { ok: true, ...info, text: result.text }
  }
  if (action.action !== 'send' || !text.trim()) throw new Error('发送消息需要非空 text')
  const ready = await wait('ready')
  if (ready.error) throw new Error(ready.error)
  await delay(settle)
  const inserted = await step('insert', ready)
  if (inserted.error) throw new Error(inserted.error)
  await delay(settle)
  const unknown = { ok: false, ...info, outcome: 'unknown', retryable: false, error: '结果未确认，请手动核实，不要重发' }
  try {
    const before = await step('submit', ready)
    if (before.error) return { ok: false, ...info, outcome: 'not_sent', error: before.error }
    const receipt = await wait('confirm', before)
    if (!receipt.message_id) return unknown
    return { ok: true, ...info, outcome: 'sent', message_id: receipt.message_id }
  } catch {
    // Dispatch may already have happened even if Playwright lost its connection.
    return unknown
  }
}
