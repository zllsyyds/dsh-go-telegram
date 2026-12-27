// SPDX-FileCopyrightText: 2026 zllsyyds
// SPDX-License-Identifier: GPL-3.0-only
import fs from 'node:fs'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import { createRequire } from 'node:module'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'

export const BASE = process.env.DSH_TG_BASE || '/root/.config/ksu-adb-control'
export const DEPS_DIR = process.env.DSH_TG_DEPS || path.join(BASE, 'tg-deps')
const MIRRORS_FILE = path.join(BASE, 'tg-deps-mirrors.json')
export const DEFAULT_DEPENDENCY_MIRRORS = Object.freeze({
  npmRegistry: 'https://registry.npmmirror.com',
  pipIndexUrl: 'https://pypi.tuna.tsinghua.edu.cn/simple',
  playwrightHost: 'https://npmmirror.com/mirrors/playwright',
})
function cleanMirror(value) {
  const text = typeof value === 'string' ? value.trim() : ''
  if (!text) return ''
  if (text.length > 300) throw Error('下载源地址过长')
  let url
  try { url = new URL(text) } catch { throw Error('下载源地址格式不正确') }
  if (!['http:', 'https:'].includes(url.protocol)) throw Error('下载源地址必须是 http 或 https')
  return text
}
export function readDepsMirrors() {
  try {
    const raw = JSON.parse(fs.readFileSync(MIRRORS_FILE, 'utf8')) || {}
    const pick = value => { try { return cleanMirror(value) } catch { return '' } }
    return {
      npmRegistry: pick(raw.npmRegistry),
      pipIndexUrl: pick(raw.pipIndexUrl),
      playwrightHost: pick(raw.playwrightHost),
    }
  } catch {
    return { npmRegistry: '', pipIndexUrl: '', playwrightHost: '' }
  }
}
export function writeDepsMirrors(value) {
  const clean = {
    npmRegistry: cleanMirror(value?.npmRegistry),
    pipIndexUrl: cleanMirror(value?.pipIndexUrl),
    playwrightHost: cleanMirror(value?.playwrightHost),
  }
  fs.mkdirSync(BASE, { recursive: true, mode: 0o700 })
  const tmp = `${MIRRORS_FILE}.${process.pid}.${randomUUID()}.tmp`
  try {
    fs.writeFileSync(tmp, JSON.stringify(clean, null, 2), { mode: 0o600 })
    fs.renameSync(tmp, MIRRORS_FILE)
  } finally {
    try { fs.unlinkSync(tmp) } catch {}
  }
  return clean
}
export function effectiveDepsMirrors() {
  const configured = readDepsMirrors()
  return {
    npmRegistry: configured.npmRegistry || DEFAULT_DEPENDENCY_MIRRORS.npmRegistry,
    pipIndexUrl: configured.pipIndexUrl || DEFAULT_DEPENDENCY_MIRRORS.pipIndexUrl,
    playwrightHost: configured.playwrightHost || DEFAULT_DEPENDENCY_MIRRORS.playwrightHost,
  }
}
export function managedDir(kind) {
  if (!['web','api'].includes(kind)) throw Error('未知运行环境')
  return path.resolve(DEPS_DIR,`telegram-${kind}-v1`)
}
export function owned(kind) {
  const dir=managedDir(kind)
  try {
    const marker=path.join(dir,'.telegram-runtime')
    return fs.lstatSync(dir).isDirectory() && fs.lstatSync(marker).isFile() &&
      fs.readFileSync(marker,'utf8')===`dsh-go-telegram/${kind}/1`
  } catch {return false}
}
const plugin = path.dirname(import.meta.dirname)
const exec = promisify(execFile)
const libs = path.join(DEPS_DIR, 'libs')
function libPath() {
  return [fs.existsSync(libs) && libs, process.env.LD_LIBRARY_PATH].filter(Boolean).join(':')
}

// The revision in the installed Playwright package, not just a cache directory,
// determines which shell the default headless launch will actually run.
export function findBrowser(only) {
  const roots=only?[only]:[...(owned('web')?[managedDir('web')]:[]),DEPS_DIR,path.join(BASE,'tg-web-browser'),plugin]
  for (const root of roots) {
    try {
      const req = createRequire(path.join(root, 'package.json'))
      const entry = req.resolve('playwright')
      const core = path.dirname(createRequire(entry).resolve('playwright-core/package.json'))
      const { browsers } = JSON.parse(fs.readFileSync(path.join(core, 'browsers.json'), 'utf8'))
      const rev = browsers.find(b => b.name === 'chromium-headless-shell')?.revision
      if (!rev) continue
      const dirs = only || root===managedDir('web') ? [path.join(root,'browsers')] : [process.env.PLAYWRIGHT_BROWSERS_PATH, path.join(DEPS_DIR, 'browsers'),
        path.join(process.env.XDG_CACHE_HOME || path.join(process.env.HOME || '/root', '.cache'), 'ms-playwright')]
      for (let dir of dirs.filter(Boolean)) {
        if (dir === '0') dir = path.join(core, '.local-browsers')
        const base = path.join(dir, `chromium_headless_shell-${rev}`)
        for (const rel of [`chrome-headless-shell-linux-${process.arch === 'arm64' ? 'arm64' : 'x64'}/chrome-headless-shell`, 'chrome-linux/headless_shell', 'chrome-headless-shell-linux64/chrome-headless-shell']) {
          const exe = path.join(base, rel)
          try { fs.accessSync(exe, fs.constants.X_OK) } catch { continue }
          if (fs.statSync(exe).isFile()) return { req, dir, exe }
        }
      }
    } catch { /* try the legacy or packaged installation */ }
  }
}

export function loadChromium() {
  const found = findBrowser()
  if (!found) throw new Error('找不到匹配的 Chromium，请检查网页运行环境')
  process.env.PLAYWRIGHT_BROWSERS_PATH = found.dir
  if (libPath()) process.env.LD_LIBRARY_PATH = libPath()
  return found.req('playwright').chromium
}

const options = { timeout: 6000, maxBuffer: 16384, windowsHide: true }
export async function checkPython(only) {
  const candidates = only?[only]:[process.env.DSH_TG_PYTHON, owned('api') && path.join(managedDir('api'),'venv/bin/python'), path.join(DEPS_DIR,'venv/bin/python'),
    path.join(BASE,'tg-venv/bin/python'), path.join(plugin,'.venv/bin/python'), 'python3']
  let bot = null
  for (const cmd of new Set(candidates.filter(Boolean))) {
    try {
      const { stdout } = await exec(cmd, ['-B','-c', 'import ssl, sqlite3; print("bot",flush=True)\ntry: import telethon,qrcode\nexcept ImportError: pass\nelse: print("api")'], options)
      if (stdout.includes('api')) return { python: true, bot: true, executable: cmd }
      if (stdout.includes('bot')) bot ||= cmd
    } catch { /* incomplete or missing interpreter */ }
  }
  return { python: false, bot: !!bot, executable: bot || 'python3' }
}
export async function checkWeb(only) {
  const browser = findBrowser(only)
  if (!browser) return { web: false }
  try {
    await exec(browser.exe, ['--version'], { ...options, env: { ...process.env, LD_LIBRARY_PATH: libPath() } })
    return { web: true }
  } catch { return { web: false, warning: 'Chromium 无法启动，请检查系统库和执行权限' } }
}
export async function probeRuntime() {
  const [web, python] = await Promise.all([checkWeb(), checkPython()])
  return { ...web, ...python, installed: web.web && python.python, checking: false }
}
