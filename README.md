# dsh-go-telegram

这是一个 **DSH Go 原生插件**（`dshGo` 清单 + 原生面板/工具），不是 Cordis 模块或网页插件。

同时支持 Telegram 网页版登录和 Telegram API 登录。

## 功能

- 网页版账号：Playwright + Chromium，支持扫码、手机号 + 验证码 + 两步验证
- API 账号：Telethon，使用 `api_id` / `api_hash` + 手机号验证码 + 两步验证
- 机器人账号：Telegram Bot API，使用 BotFather Token 登录
- 多账号：每个账号独立 profile / session
- 账号管理：查看、切换、添加、退出
- 账号级安全：只读模式、禁止管理操作、发送前确认
- 操作记录：本地记录动作、结果和时间，不记录消息正文或凭据
- 异常暂停：遇到 Telegram 限流或发送结果未确认时自动暂停，面板确认后恢复
- 发送幂等：可选 `idempotency_key`，相同键和内容不会重复发送
- 默认发送频道：省略 `chat` 的发送可使用账号默认频道
- 消息增强：API 搜索、媒体发送、表情回应、附件下载、管理员查询；机器人媒体发送、回应、管理员查询和附件下载
- 插件停用/启用
- 自动读取 Telegram 显示名称，不要求用户填写账号名
- 工具：`telegram_web`、`telegram_api`、`telegram_bot`

## 面板

只有一个原生面板：

- **Telegram 多账号**：当前账号置顶，点其他账号切换。网页、API 和机器人可分别使用，新增账号不会替换已选账号。账号管理中可退出、移除本机账号或停用插件。
- 登录启动较慢时，稍后点击「打开登录页」。同一时间只启动一个登录服务，完成约 30 秒或闲置约 10 分钟后自动关闭。
- 账号管理中的「只读模式」「禁止管理」「发送前确认」按当前账号独立保存；「默认频道」仅用于省略 `chat` 的发送。
- 开启发送前确认后，发送工具会返回待确认请求，在面板点击「批准」后，用同一请求和 `confirm_id` 重试；3 分钟未批准会自动过期。
- 账号因限流或结果未确认暂停时，面板显示「恢复账号」。结果未确认时请先手动核实，再恢复。
- 「操作记录」按需展开，显示最近 8 条动作和结果；空闲时不读取、不轮询。

- 账号管理 → 账号备注：支持原生弹窗的客户端可设置 24 字以内的本地显示名，留空清除，不修改 Telegram 资料或工具使用的账号标识。
- 运行依赖 → 查看占用：按需统计插件目录。网页和 API 分开下载安装，机器人只需要具备标准库的 Python。
- Chromium 下载可在同一进程内暂停、继续，暂停 10 分钟后取消；不支持重启续传。能观测到临时压缩包时显示大小和写入速度，百分比表示安装阶段。
- 修复会重新下载并验证；卸载仅删除本版创建的专用环境，不删除账号或共享依赖。旧环境仍可用时，卸载后可能继续显示已就绪。

## 环境要求

- DSH Go（本机引擎或可运行 Node/Python 的主机）
- Node.js 24+
- 网页版需要 Playwright 及对应版本的 Chromium headless shell。
- API 用户需要 Python 3、Telethon 和 qrcode；机器人仅需 Python 3 标准库。
- 本机 HTTPS 登录页需要 OpenSSL 生成自签名证书，不回退到明文 HTTP。
- 面板会检查已有环境。若提示缺少依赖，点击「下载依赖」并确认。插件不会自动安装系统软件；系统库缺失时请自行检查主机环境。

## 安装到 DSH Go

```sh
dsh plugin --profile web add /path/to/dsh-go-telegram
```

## 登录方式

### 网页版

面板 → 网页登录 → 本机 HTTPS 登录页 → 用另一台已登录设备扫码，或切换到手机号登录。

网页工具 `read` 和 `send` 需要明确的 `chat` 用户名或数字 ID，必须能核实页面和目标一致。已有草稿时不提交。出现「结果未确认」请先手动核实，不要重发。

### API

面板 → Telegram 多账号 → API / 机器人登录 → 用户 API 登录 → 输入 `api_id`、`api_hash`、手机号、验证码和两步验证密码。

`api_id` / `api_hash` 从 https://my.telegram.org 获取。凭据只保存在本机。

### 机器人

面板 → Telegram 多账号 → API / 机器人登录 → 机器人 Token 登录 → 输入 BotFather 提供的 Token。机器人账号通过 Telegram Bot API 操作，支持状态、发送消息、读取更新和群成员管理。

## 后端能力

| 能力 | 网页 | API | 机器人 |
| --- | --- | --- | --- |
| 读取和发送文本 | 支持 | 支持 | 支持 |
| 搜索聊天记录 | 不支持 | `search` | 不支持 |
| 发送图片、视频、文件和语音 | 不支持 | `send` 的 `file`、`voice_note` | `send` 的 `file` |
| 下载附件 | 不支持 | `download`（`message_id`） | `download`（`file_id`） |
| 回复消息 | 不支持 | `send` 的 `reply_to` | `send` 的 `reply_to` |
| 表情回应 | 不支持 | `react` | `react` |
| 管理员查询 | 不支持 | `admins` | `get_chat_administrators` |
| 默认发送频道 | 支持 | 支持 | 支持 |
| 只读、禁止管理、发送确认、审计、异常暂停 | 支持 | 支持 | 支持 |

网页版继续只保留已验证的文本读取、发送和页面操作；媒体、搜索、回应和下载请使用 API 或机器人账号。机器人发送文件上限 50 MB。下载默认保存到 `tg-downloads/`，自定义目录必须位于 `/sdcard/Download/DSH-Go` 或插件下载目录内。

## 数据位置

默认数据目录：

```text
/root/.config/ksu-adb-control/
```

- 账号映射：`tg-web-accounts.json`
- 网页 profile：`tg-web-accounts/<账号>/`
- API session：`tg-api-accounts/<账号>.session`
- 机器人 Token：`tg-bot-accounts/<账号>.json`
- API 凭据：`tg-api-accounts/<账号>.api.json`，旧账号兼容 `telegram_api.json`。
- 本地 HTTPS 证书：`tg-web-cert.pem` / `tg-web-key.pem`
- 待确认发送：`tg-pending-confirm.json`（3 分钟过期，权限 600）
- 操作记录：`tg-audit.jsonl`（只记录账号、动作、结果和时间）
- 发送幂等记录：`tg-send-ledger.json`（保留 24 小时）
- 附件下载：`tg-downloads/`

## 说明

- 本地登录页使用自签名 HTTPS 证书，请核对是本次面板打开的 `https://127.0.0.1` 页面。不要在外部网页提交登录资料。
- 网页或机器人账号仅移除本机 profile 或 Token，不撤销远端授权。API 账号通过 Telethon `log_out` 退出，未确认成功不主动移除本机资料。退出和移除均需在 30 秒内二次确认，切换账号后确认失效。
- 「停用插件」是插件内的暂停开关，不是卸载；工具、登录和切换会暂停，面板仍可重新启用。
- 只读模式禁止发送和修改；禁止管理额外禁止编辑、删除、置顶、转发、踢人、禁言等管理动作；发送前确认需要先在面板批准。审计日志不保存消息正文、文件路径或凭据。
- 发送时传 `idempotency_key` 可防止重复发送；相同键但内容不同会被拒绝。上次结果未确认时，同一键不会自动重发。
- 当前环境访问 Telegram Web 需要可用网络（必要时开启 VPN）。

## 许可证

MIT License


## 运行依赖

插件本体不包含 Chromium 和 Python 依赖。首次使用时，在 Telegram 多账号面板点击「下载依赖」，插件会把依赖安装到：

```text
/root/.config/ksu-adb-control/tg-deps/
```

包含 Playwright、Chromium headless shell、telethon、qrcode。安装前会由用户手动确认，不会在安装插件时自动下载。

完整更新记录见 [CHANGELOG.md](CHANGELOG.md)。
