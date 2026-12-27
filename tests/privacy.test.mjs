// SPDX-FileCopyrightText: 2026 zllsyyds
// SPDX-License-Identifier: GPL-3.0-only
// 使用虚构路径验证 Git 忽略规则和 npm 包清单，无需任何账号或令牌。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync, existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const cwd = fileURLToPath(new URL('../', import.meta.url));
const paths = [
  'telegram_api.json', 'local/telegram_api.json', 'tg-exports/chat.json',
  'server/tg-exports/history.txt', 'telegram-backup-20260101.json',
  'tg-api-accounts/user.session', 'tg-bot-accounts/bot.json', '.npmrc', '.env',
  'telegram-detailed-log-20261227.jsonl', '.tg-import-123/0', '.telegram_api.json.123',
  'tg-web-accounts.json.lock/pid', 'tg-account-123.lock/pid', '.tg-bot-chats.json.xyz',
  'tg-bot-chats.json.removing-test', '.tls-456/key'
];

test('private files are excluded from source control', {skip: !existsSync(cwd + '.git')}, () => {
  const ignored = execFileSync('git', ['-c', 'core.excludesFile=/dev/null', 'check-ignore', '--no-index', '--stdin'],
    {cwd, encoding:'utf8', input:paths.join('\n')+'\n'});
  assert.deepEqual(ignored.trim().split('\n'), paths);
});

test('package metadata and npm archive contain no local account data', () => {
  const pkg = JSON.parse(readFileSync(cwd+'package.json', 'utf8'));
  assert.doesNotMatch(JSON.stringify([pkg.author,pkg.contributors,pkg.maintainers]), /[^\s]+@[^\s]+/);
  const [archive] = JSON.parse(execFileSync('npm', ['pack','--dry-run','--ignore-scripts','--json'],
    {cwd, encoding:'utf8'}));
  for (const file of archive.files) {
    assert.doesNotMatch(file.path, /(^|\/)(telegram_api\.json|tg-exports|telegram-detailed-log-.*\.jsonl|telegram-backup-.*\.json|tg-.*-accounts|\.npmrc|\.env|.*\.session.*|.*\.api\.json)(\/|$)/);
  }
});
