# dsh-go-telegram

这是一个 **DSH Go 原生插件**（`dshGo` 清单 + 原生面板/工具），不是 Cordis 模块或网页插件。

同时支持 Telegram 网页版登录和 Telegram API 登录。

## 功能

- 网页版账号：Playwright + Chromium，支持扫码、手机号 + 验证码 + 两步验证
- API 账号：Telethon，使用 `api_id` / `api_hash` + 手机号验证码 + 两步验证
- 机器人账号：Telegram Bot API，使用 BotFather Token 登录
- 多账号：每个账号独立 profile / session
- 账号管理面板：查看、切换、添加、退出
- 插件停用/启用
- 自动读取 Telegram 显示名称，不要求用户填写账号名
- 工具：`telegram_web`、`telegram_api`、`telegram_bot`

## 面板

- **Telegram 网页版**：账号列表、切换、添加网页账号、打开登录页
- **Telegram 账号管理**：添加网页账号、API / 机器人登录、退出当前账号、停用插件

## 环境要求

- DSH Go（本机引擎或可运行 Node/Python 的主机）
- Node.js 24+
- Playwright 及 Chromium
- Python 3
- Telethon
- OpenSSL（首次启动本地 HTTPS 登录页时用于生成自签名证书）

```sh
npm install
npx playwright install chromium
python3 -m pip install -r server/requirements.txt
```

如果环境里已有 Playwright，也可以直接使用；插件会优先读取本机已有的 Playwright 安装。

## 安装到 DSH Go

```sh
dsh plugin --profile web add /path/to/ksuadb-telegram-web
```

## 登录方式

### 网页版

面板 → 添加网页账号 → 自动打开本地 HTTPS 登录页 → 扫码或手机号登录。

### API

面板 → Telegram 账号管理 → API / 机器人登录 → 用户 API 登录 → 输入 `api_id`、`api_hash`、手机号、验证码和两步验证密码。

`api_id` / `api_hash` 从 https://my.telegram.org 获取。凭据只保存在本机。

### 机器人

面板 → Telegram 账号管理 → API / 机器人登录 → 机器人 Token 登录 → 输入 BotFather 提供的 Token。机器人账号通过 Telegram Bot API 操作，支持状态、发送消息、读取更新和群成员管理。

## 数据位置

默认数据目录：

```text
/root/.config/ksu-adb-control/
```

- 账号映射：`tg-web-accounts.json`
- 网页 profile：`tg-web-accounts/<账号>/`
- API session：`tg-api-accounts/<账号>.session`
- 机器人 Token：`tg-bot-accounts/<账号>.json`
- API 凭据：`telegram_api.json`
- 本地 HTTPS 证书：`tg-web-cert.pem` / `tg-web-key.pem`

## 说明

- 本地登录页使用自签名 HTTPS 证书，首次在浏览器打开需要点「高级 → 继续前往」。
- 网页账号退出会删除本地 profile，不会主动撤销 Telegram 服务器上的其他设备会话。
- API 账号退出会调用 Telethon `log_out` 撤销当前 API 会话。
- 「停用插件」是插件内的暂停开关，不是卸载；工具、登录和切换会暂停，面板仍可重新启用。
- 当前环境访问 Telegram Web 需要可用网络（必要时开启 VPN）。

## 许可证

MIT License
