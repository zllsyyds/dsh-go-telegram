# Telegram accounts for DSH Go

[中文](README.md) · [Releases](https://github.com/zllsyyds/dsh-go-telegram/releases) · [npm](https://www.npmjs.com/package/dsh-go-telegram) · [Security](https://github.com/zllsyyds/dsh-go-telegram/security/policy)

Manage Telegram Web profiles, API user sessions and Bot API accounts in one native DSH Go panel. Select an account before using a tool. Each account has its own session, permissions, sending limits and default chat.

<img src="https://raw.githubusercontent.com/zllsyyds/dsh-go-telegram/main/docs/panel-safety.png" alt="Account list and safety controls" width="310"> <img src="https://raw.githubusercontent.com/zllsyyds/dsh-go-telegram/main/docs/panel-backup.png" alt="Backup check with an incomplete bot account" width="310">

These previews render the plugin’s panel data with sample accounts. The host controls the final layout and icons. The panel uses Chinese labels.

## Install

Use a DSH Go host with Node.js 24+, Python 3 and OpenSSL. Download both files from the same release, then run these commands in an empty directory.

```sh
sha256sum -c dsh-go-telegram-1.7.5.tgz.sha256
tar -xzf dsh-go-telegram-1.7.5.tgz
dsh plugin --profile web add ./package
```

Open **Telegram 多账号** and install any missing dependencies from **运行依赖**. When ready, **运行依赖** moves to **管理设置 → 备份与维护**. The installer asks before downloading. Web uses Playwright and Chromium. New and repaired user API environments require Python 3.10+ with venv and pip to install Telethon and qrcode. Working installations can be reused. Bots use the Python standard library. The login page runs on a local HTTPS server with a self-signed certificate.

## Accounts and permissions

- Tap the current account to switch. Once an account exists, open **添加账号** to sign in again. Choose **网页登录** to sign in by QR code or phone. Use **API / 机器人** for your own API ID and hash or a BotFather token.
- Select **管理设置 → 权限与安全** to set read-only mode, confirmations, quiet hours or limits per account. Review requests in the panel before approving them. Pending requests expire after three minutes.
- **紧急暂停所有账号** stops sending and management across accounts and clears pending requests. Check an uncertain delivery in Telegram before trying again.
- Use **会话管理** for health checks and the activity log. Web, API and bots expose different actions. Web needs an explicit, verifiable chat target for reading and sending.

## Moving to another device

1. On the old device, open **管理设置 → 备份与维护 → 检查备份资料**. Resolve incomplete accounts before exporting. Local checks cannot tell whether Telegram has revoked a session.
2. Choose **导出账号备份**, enter a strong password twice and keep it separate from the encrypted file. The default export location is `/sdcard/Download/DSH-Go`. The password cannot be recovered.
3. Use **导入账号备份** on the new device. Existing accounts with the same name are preserved. Incomplete entries are reported separately. Confirm that the expected accounts work before erasing the old device.

Legacy API accounts using a shared `telegram_api.json` now carry the required pair in their individual encrypted entries. Credentials supplied only through environment variables are not copied. Re-export on the old device or sign in again if an earlier backup omitted credentials. No account check sends credentials to a remote service.

## Development

Run `npm ci --ignore-scripts`, `node --test tests/*.test.mjs`, `python3 -m unittest discover -s tests` and `python3 scripts/verify_release.py`. Run `python3 scripts/check_licenses.py` to check SPDX headers, third-party notices and a temporary npm pack. This leaves existing archives intact. Add `--source` after packing a release and `--online` after publishing to compare the GitHub and npm artifacts. Never commit real account data or backups.

Copyright (c) 2026 zllsyyds. Licensed under [GPL-3.0-only](LICENSE) since 1.7.0. Earlier releases through 1.6.1 remain under MIT. See [copyright and history](COPYRIGHT.md) and [third-party notices](THIRD_PARTY_NOTICES.md).
