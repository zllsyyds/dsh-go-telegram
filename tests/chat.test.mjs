// SPDX-FileCopyrightText: 2026 zllsyyds
// SPDX-License-Identifier: GPL-3.0-only
import assert from 'node:assert/strict'
import test from 'node:test'
import { HOME_URL, parseChat, performChat } from '../server/chat.mjs'
import { withPage } from '../server/cli.mjs'

const fast = { timeout: 0, settle: 0 }
const send = { action: 'send', chat: '42', text: 'hello' }

// Run the actual page.evaluate callback against a small offline DOM double.
function node(attrs = {}) {
  return {
    attrs, textContent: '', children: {},
    getClientRects: () => [1], closest: () => null, matches: () => false,
    getAttribute(key) { return this.attrs[key] ?? null },
    querySelectorAll(selector) { return this.children[selector] || [] },
    querySelector(selector) { return this.querySelectorAll(selector)[0] || null },
  }
}

function message(id, text, { own = true, status = '.icon-message-succeeded' } = {}) {
  const msg = node({ 'data-message-id': String(id) })
  msg.matches = selector => own && selector === '.own'
  const body = node()
  body.textContent = text
  body.cloneNode = () => body
  msg.children['.text-content'] = [body]
  const badge = node()
  badge.querySelector = selector => selector.split(', ').includes(status) ? node() : null
  msg.children['.MessageOutgoingStatus'] = [badge]
  return msg
}

function fixture() {
  const doc = node(), middle = node(), header = node(), list = node({ 'data-chat-id': '42' })
  const editor = node(), button = node(), messages = [message(10, 'hello')]
  const state = { doc, middle, header, list, messages, editor, button, clicks: 0, inserts: 0 }
  doc.location = { origin: 'https://web.telegram.org', pathname: '/a/', hash: '#42' }
  doc.children['#MiddleColumn'] = [middle]
  doc.children.body = [{ innerText: 'unrelated personal messages' }]
  middle.children['.MiddleHeader'] = [header]
  middle.children['.MessageList'] = [list]
  middle.children['#editable-message-text[contenteditable="true"]'] = [editor]
  middle.children['button.send.main-button, button[aria-label="Send Message"]'] = [button]
  list.children['.Message.message-list-item'] = messages
  editor.focus = () => { doc.activeElement = editor }
  doc.execCommand = (command, _showUI, text) => {
    assert.equal(command, 'insertText')
    state.inserts++
    editor.innerText = editor.textContent = text
    return true
  }
  button.click = () => {
    state.clicks++
    editor.innerText = editor.textContent = ''
    state.onClick?.()
  }
  state.page = { evaluate(fn, arg) { state.before?.(arg.stage); return fn(arg, doc) } }
  return state
}

test('chat accepts only explicit, canonical peer routes', () => {
  assert.equal(parseChat('Alice_1').hash, '#@alice_1')
  assert.equal(parseChat(`${HOME_URL}#-100123`).id, '-100123')
  for (const bad of [undefined, '', true, ['Alice'], 'Alice Smith', 'https://other.test/a/#42', '#42', '42?foo', '@Alice/123', '0']) {
    assert.throws(() => parseChat(bad), /chat/)
  }
})

test('read needs a verified peer even with no editor; excludes sidebar and draft', async () => {
  const s = fixture()
  delete s.middle.children['#editable-message-text[contenteditable="true"]']
  s.header.attrs['data-username'] = 'Alice'
  s.messages.push(message(11, 'world', { own: false }))
  const result = await performChat(s.page, { action: 'read', chat: '@alice', limit: 5 }, fast)
  assert.deepEqual(result, { ok: true, action: 'read', chat: '@alice', text: 'world' })
  await assert.rejects(performChat(s.page, { action: 'read', chat: '@ali' }, fast), /核实/)
  await assert.rejects(performChat(s.page, { action: 'read' }, fast), /chat/)
})

test('URL alone, stale DOM, ambiguous panes, and pre-existing drafts never authorize insertion', async () => {
  for (const change of [
    s => { delete s.list.attrs['data-chat-id'] },
    s => { s.header.attrs['data-peer-id'] = '777' },
    s => { s.doc.location.hash = '#777' },
    s => { s.doc.location.origin = 'https://other.test' },
    s => { s.middle.children['.MessageList'].push(node()) },
    s => { s.editor.textContent = ' ' },
    s => { s.editor.children['img, video, [contenteditable="false"], .custom-emoji'] = [node()] },
    s => { s.middle.children['.ComposerEmbeddedMessage, .Composer .reply-preview, .Composer .edit-message, .Composer .attachment-preview'] = [node()] },
    s => { s.before = stage => { if (stage === 'insert') s.editor.textContent = 'late draft' } },
  ]) {
    const s = fixture()
    change(s)
    await assert.rejects(performChat(s.page, send, fast), /核实|草稿/)
    assert.equal(s.inserts, 0)
    assert.equal(s.clicks, 0)
  }
})

test('rechecks peer and exact composer text immediately before dispatch', async () => {
  for (const change of [s => { s.list.attrs['data-chat-id'] = '777' }, s => { s.editor.innerText += 'draft' }, s => { s.button.disabled = true }]) {
    const s = fixture()
    s.before = stage => { if (stage === 'submit') change(s) }
    const result = await performChat(s.page, send, fast)
    assert.equal(result.outcome, 'not_sent')
    assert.equal(s.clicks, 0)
  }
})

test('requires a new matching acknowledged outgoing message; never echoes surrounding text', async () => {
  const s = fixture()
  s.onClick = () => s.messages.push(message(11, 'hello'))
  const result = await performChat(s.page, send, fast)
  assert.deepEqual(result, { ok: true, action: 'send', chat: '42', outcome: 'sent', message_id: '11' })
  assert.equal(s.clicks, 1)
})

test('older, unrelated, pending, failed and lost receipts are unknown, never retried', async () => {
  for (const receipt of [
    () => {},
    s => s.messages.push(message(9, 'hello')),
    s => s.messages.push(message(11, 'hello', { own: false })),
    s => s.messages.push(message(11, 'other')),
    s => s.messages.push(message(11, 'hello', { status: '.icon-message-pending' })),
    s => s.messages.push(message(11, 'hello', { status: '.icon-message-failed' })),
    s => { s.doc.location.hash = '#777'; s.messages.push(message(11, 'hello')) },
    () => { throw new Error('connection lost') },
  ]) {
    const s = fixture()
    s.onClick = () => receipt(s)
    const result = await performChat(s.page, send, fast)
    assert.equal(result.ok, false)
    assert.equal(result.outcome, 'unknown')
    assert.equal(result.retryable, false)
    assert.match(result.error, /结果未确认，请手动核实，不要重发/)
    assert.equal(s.clicks, 1)
  }
})

test('persistent browser context closes once even if page creation, navigation or operation fails', async () => {
  for (const failAt of ['newPage', 'goto', 'operate', 'success']) {
    let closed = 0
    const check = stage => { if (stage === failAt) throw new Error(stage) }
    const context = {
      pages: () => [], close: async () => { closed++ },
      async newPage() {
        check('newPage')
        return { goto: async () => check('goto'), waitForSelector: async () => {}, url: () => HOME_URL }
      },
    }
    const chromium = { launchPersistentContext: async () => context }
    const operation = withPage(chromium, 'unused', '', async () => { check('operate'); return 'done' })
    if (failAt === 'success') assert.equal(await operation, 'done')
    else await assert.rejects(operation, new RegExp(failAt))
    assert.equal(closed, 1)
  }
})
