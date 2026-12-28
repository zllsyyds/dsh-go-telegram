# dsh-go-telegram

[![CI](https://github.com/zllsyyds/dsh-go-telegram/actions/workflows/ci.yml/badge.svg?branch=main)](https://github.com/zllsyyds/dsh-go-telegram/actions/workflows/ci.yml) [![npm](https://img.shields.io/npm/v/dsh-go-telegram)](https://www.npmjs.com/package/dsh-go-telegram) [![Downloads](https://img.shields.io/npm/dm/dsh-go-telegram)](https://www.npmjs.com/package/dsh-go-telegram) [![License](https://img.shields.io/github/license/zllsyyds/dsh-go-telegram)](https://github.com/zllsyyds/dsh-go-telegram/blob/main/LICENSE)

[English](https://github.com/zllsyyds/dsh-go-telegram/blob/main/README.en.md) · [更新记录](https://github.com/zllsyyds/dsh-go-telegram/releases)

这是一个 **DSH Go 原生插件**（`dshGo` 清单 + 原生面板/工具），不是 Cordis 模块或网页插件。

支持 Telegram 网页账号、API 用户和机器人。每个账号单独保存登录资料、权限和发送限制。

## 功能

- 网页版账号：Playwright + Chromium，支持扫码、手机号 + 验证码 + 两步验证
- API 账号：Telethon，使用 `api_id` / `api_hash` + 手机号验证码 + 两步验证
- 机器人账号：Telegram Bot API，使用 BotFather Token 登录
- 多账号：每个账号独立 profile / session
- 账号管理：查看、切换、添加、退出
- 账号级安全：只读模式、禁止管理操作、发送前确认、管理操作前确认
- 全局紧急暂停：一键暂停所有账号的发送和管理，并清空待确认请求
- 发送频率限制：按账号限制每小时/每天发送数、最小间隔和静默时段，触发后自动暂停并提示；网页版 click/type/press 产生新的己方消息时也会计数
- 网页版输入框/发送按钮：关闭发送前确认时可用 click/type/press 操作并计入频率；开启发送前确认时仍禁止，避免绕过确认
- 操作记录：本地记录动作、结果和时间，不记录消息正文或凭据
- 异常暂停：遇到 Telegram 限流或发送结果未确认时自动暂停，面板确认后恢复
- 发送幂等：可选 `idempotency_key`，相同键和内容不会重复发送
- 默认发送频道：省略 `chat` 的发送可使用账号默认频道；API / 机器人可从最近会话中直接选择
- 消息增强：API 搜索、媒体发送、表情回应、附件下载、管理员查询、退出群组/频道；机器人媒体发送、回应、管理员查询、退出群组/频道和附件下载
- 全局搜索与聊天导出：API 跨最近会话搜索；聊天导出为 JSON 或 HTML，导出前需要在面板确认
- 未读汇总：API 最近会话未读数，机器人待处理更新，按需手动读取
- 账号健康检查：会话状态、两步验证、更新时间、聊天权限或网页 profile 状态
- 原生结果卡片：发送、搜索、下载、导出、未读和健康检查结果显示为 DSH Go 卡片
- 账号加密备份：可导出/导入加密备份（账号、profile、API 会话凭据、机器人 Token）
- 面板二维码：登录时可直接在面板显示并自动刷新二维码
- 下载源设置：内置 npm / pip / Playwright 下载源，可自定义覆盖
- 插件停用/启用
- 自动读取 Telegram 显示名称，不要求用户填写账号名
- 工具：`telegram_web`、`telegram_api`、`telegram_bot`

## 面板

<img src="https://raw.githubusercontent.com/zllsyyds/dsh-go-telegram/main/docs/panel-safety.png" width="310" alt="账号与发送策略"> <img src="https://raw.githubusercontent.com/zllsyyds/dsh-go-telegram/main/docs/panel-backup.png" width="310" alt="备份前检查">

上图用插件实际输出的面板数据和示例账号渲染。图标、颜色和间距由 DSH Go 客户端决定。

### 换机前先检查

1. 在原设备打开「管理设置 → 备份与维护 → 检查备份资料」。缺少会话或凭据的账号会单独列出。检查只读取本机文件，无法判断 Telegram 是否已撤销授权。
2. 补齐资料后重新导出。使用旧版共享配置 `telegram_api.json` 的 API 账号会把所需凭据随账号加密保存。只通过环境变量提供的凭据不会被复制。
3. 在新设备导入后查看复查结果。重名账号保留本机设置，资料不全的条目会跳过。旧备份如果缺少凭据，需要在原设备重新导出或重新登录。确认新设备能用后再清理旧设备。

### 账号和工具

- **Telegram 多账号**：首页显示当前账号。多账号时点「切换」展开列表，点选后自动收起。已有账号时，登录入口在「添加账号」中。网页、API 和机器人可分别使用，新增账号不会替换已选账号。「备份与维护」中可退出、移除本机账号或停用插件。
- 登录启动较慢时，稍后点击「打开登录页」。同一时间只启动一个登录服务，完成约 30 秒或闲置约 10 分钟后自动关闭。
- 登录页就绪后可点「显示二维码」在面板直接扫码；二维码每 15 秒自动刷新，也可继续打开登录页。
- 「权限与安全」中的「只读模式」「禁止管理」「发送前确认」「管理操作前确认」按当前账号独立保存；「默认频道」仅用于省略 `chat` 的发送。
- 「管理设置」分为「账号管理」「权限与安全」「会话管理」「备份与维护」四组，按需展开，减少手机端滚动。
- 账号列表直接显示只读、发送确认、禁止管理、管理确认、限频和暂停等状态徽标。
- 账号列表超过 3 个账号时显示搜索入口，可按账号标识、备注、显示名或用户名筛选。
- 「权限与安全」显示本小时/今天已用额度及下次恢复时间，并提供标准、谨慎、只读三种策略预设。
- 「最近会话」可读取 API / 机器人最近会话，点选后设为默认频道。机器人会缓存本地见过的会话；如果机器人使用 webhook 导致无法读取更新，会显示缓存和提示，并可点「手动添加会话」填写会话 ID 或 @用户名。
- 最近会话支持搜索、清除搜索、分页显示更多、复制默认频道 ID。
- 「发送频率」可设置每小时上限、每天上限和最小间隔秒；「静默时段」设置如 `23:00-07:00`，该时段不发送。达到限制会自动暂停账号并显示恢复时间。
- 面板顶部的「紧急暂停所有账号」会暂停全部账号的发送和管理，并清空待确认；「恢复所有账号」解除暂停。
- 开启发送前确认后，发送工具会返回待确认请求，在面板点击「批准」后由引擎直接执行发送 / 导出，并回报结果；3 分钟未批准会自动过期。
- 开启管理操作前确认后，编辑、删除、置顶、转发、踢人、禁言、封禁、退出群组/频道、网页点击/输入/按键等管理动作也要先在面板批准，批准后自动执行。发送类操作只受发送前确认控制，两个开关互不影响。
- 待确认请求在面板顶部每组三条显示，执行期间不能重复批准或撤回（包括非当前账号的请求）；同一账号最多保留 3 条，重复请求会复用已有确认。批准时会校验账号身份和文件 SHA-256；批准必须由面板在本机引擎进程中完成，外部脚本直接修改待确认文件无效，引擎重启后已批准记录也需要重新批准。
- 账号因限流或结果未确认暂停时，面板显示「恢复账号」。结果未确认时请先手动核实，再恢复。
- 「操作记录」按需展开，显示最近 8 条动作和结果；空闲时不读取、不轮询。
- 操作记录支持按全部/失败/发送/管理筛选，并可查看更多记录。
- 「健康检查」「未读汇总」按当前账号手动打开；未读汇总仅 API 和机器人支持，不后台轮询。
- 机器人健康检查会读取 webhook 状态，显示是否开启、待处理更新数量和最近错误。
- 「管理设置 → 备份与维护」可「导出账号备份」「导入账号备份」；备份使用密码加密，导出时需输入两次密码并显示强度提示，导入时跳过已存在的同名账号。
- 「备份与维护」显示最近备份时间、大小和账号数；超过 7 天会提示重新导出。
- 运行依赖就绪后收进「管理设置 → 备份与维护」，安装中或异常时在首页显示。运行依赖 → 下载源设置：可为 npm、pip、Playwright 设置下载镜像，留空使用内置源。内置源为 npm `https://registry.npmmirror.com`、pip `https://pypi.tuna.tsinghua.edu.cn/simple`、Playwright `https://npmmirror.com/mirrors/playwright`。

- 管理设置 → 账号管理 → 账号备注：支持原生弹窗的客户端可设置 24 字以内的本地显示名，留空清除，不修改 Telegram 资料或工具使用的账号标识。
- 运行依赖 → 查看占用：按需统计插件目录。网页和 API 分开下载安装，机器人只需要具备标准库的 Python。
- Chromium 下载可在同一进程内暂停、继续，暂停 10 分钟后取消；不支持重启续传。能观测到临时压缩包时显示大小和写入速度，百分比表示安装阶段。
- 修复会重新下载并验证；卸载仅删除本版创建的专用环境，不删除账号或共享依赖。旧环境仍可用时，卸载后可能继续显示已就绪。

## 环境要求

- DSH Go（本机引擎或可运行 Node/Python 的主机）
- Node.js 24+
- 网页版需要 Playwright 及对应版本的 Chromium headless shell。
- 新装或修复 API 环境需要 Python 3.10 及以上、venv 和 pip，安装器会下载 Telethon 和 qrcode。已可用的环境不强制重装。机器人仅需 Python 3 标准库。
- 本机 HTTPS 登录页需要 OpenSSL 生成自签名证书，不回退到明文 HTTP。
- 面板会检查已有环境。若提示缺少依赖，点击「下载依赖」并确认。插件不会自动安装系统软件；系统库缺失时请自行检查主机环境。

## 安装到 DSH Go

```sh
dsh plugin --profile web add /path/to/dsh-go-telegram
```

### 从 Release 包安装

从 [Releases](https://github.com/zllsyyds/dsh-go-telegram/releases) 下载 `dsh-go-telegram-1.7.5.tgz` 和对应的 `.sha256` 文件，解压后安装：

```sh
sha256sum -c dsh-go-telegram-1.7.5.tgz.sha256
tar -xzf dsh-go-telegram-1.7.5.tgz
dsh plugin --profile web add ./package
```

发布包已经包含插件运行所需源码和许可证，不需要额外执行 `npm install`。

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
| 全局搜索 | 不支持 | `search_all` | 不支持 |
| 聊天导出（JSON/HTML） | 不支持 | `export_chat`（需面板确认） | 不支持 |
| 未读汇总 | 不支持 | `unread` | `unread`（getUpdates） |
| 账号健康检查 | 面板本地 | `health` | `health` |
| 账号加密备份/恢复 | 面板 | 面板 | 面板 |
| 发送图片、视频、文件和语音 | 不支持 | `send` 的 `file`、`voice_note` | `send` 的 `file` |
| 下载附件 | 不支持 | `download`（`message_id`） | `download`（`file_id`） |
| 回复消息 | 不支持 | `send` 的 `reply_to` | `send` 的 `reply_to` |
| 表情回应 | 不支持 | `react` | `react` |
| 管理员查询 | 不支持 | `admins` | `get_chat_administrators` |
| 默认发送频道 | 支持 | 支持 | 支持 |
| 只读、禁止管理、发送确认、管理确认、审计、异常暂停 | 支持 | 支持 | 支持 |

网页版继续只保留已验证的文本读取、发送和页面操作；媒体、搜索、回应和下载请使用 API 或机器人账号。机器人发送文件上限 50 MB。下载默认保存到 `tg-downloads/`，自定义目录必须位于 `/sdcard/Download/DSH-Go` 或插件下载目录内。

API 和机器人发送本地文件时，源文件必须位于 `/sdcard/Download/DSH-Go`、插件的 `tg-uploads/` 或 `tg-downloads/` 内；插件会复制到私有临时快照并校验哈希后再发送，避免文件在确认后被替换。文件发送同样受发送前确认、只读和暂停策略约束。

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
- 详细日志：`tg-detailed.jsonl`（工具调用耗时、Helper stderr、登录与策略变更；约 4 MB 上限，保留最近 2000 条）
- 发送幂等记录：`tg-send-ledger.json`（保留 24 小时）
- 发送频率记录：`tg-rate-limit.json`（保留最近 7 天，用于每小时/每天配额）
- 机器人最近会话缓存：`tg-bot-chats.json`（每账号最多 50 条，权限 600）
- 附件下载：`tg-downloads/`
- 本地文件发送：`tg-uploads/`（源文件）；发送快照临时目录：`tg-upload-tmp/`
- 聊天导出：默认 `/sdcard/Download/DSH-Go/tg-exports/`（也可指定 `/sdcard/Download/DSH-Go` 或插件 `tg-exports/` 内目录）
- 账号备份：默认 `/sdcard/Download/DSH-Go/telegram-backup-<时间>.json`；插件内备份目录 `tg-backups/`
- 备份状态：`tg-backup-status.json`（最近备份路径、时间、大小、账号数）
- 详细日志导出：面板「导出详细日志」按钮，文件写入 `/sdcard/Download/DSH-Go/telegram-detailed-log-<时间>.jsonl`
- 依赖下载源：`tg-deps-mirrors.json`（只保存自定义覆盖；留空项自动使用上述内置源）

## 开发与测试

每次推送、提交或更新 PR 都会触发 [GitHub Actions](https://github.com/zllsyyds/dsh-go-telegram/actions/workflows/ci.yml)。也可以在 Actions 页面手动运行。两组测试分别检查面板、依赖安装、账号备份、发送限制和打包隐私，以及 Python 登录服务、API 和机器人。跳过用例或用例数低于基线会让检查失败。

在 Linux 上使用 Node.js 24、Python 3.12、Git 和 OpenSSL，在克隆的仓库根目录运行以下命令。

```sh
npm ci --ignore-scripts --no-audit --no-fund
node --test tests/*.test.mjs
python3 -m unittest discover -s tests -v
python3 scripts/verify_release.py
python3 scripts/check_licenses.py
```

只有在新版本完成归档后，才用 `python3 scripts/verify_release.py --source` 对照当前源码和打包内容。发布后 CI 会用 `--online` 核对 GitHub 附件、npm 包、完整性字段和仓库归档。

测试使用临时目录和模拟数据。本机登录测试会短暂监听 `127.0.0.1`，无需 Telegram 账号、Bot Token 或实际发消息。隐私测试检查 npm 文件清单。许可检查还会在临时目录试打包并逐个核对文件，不替换 dist 中的发布包。

请把账号数据和导出目录放在仓库外。旧版 `telegram_api.json`、`tg-exports/`、本地备份和详细日志已列入 Git 忽略规则。发布者和维护者邮箱由 npm 账号管理，发布前请确认该地址可以公开。

## 说明

- 本地登录页使用自签名 HTTPS 证书，请核对是本次面板打开的 `https://127.0.0.1` 页面。不要在外部网页提交登录资料。
- 登录页地址包含一次性实例令牌，请勿把带 token 的地址发给其他人；登录服务只监听 `127.0.0.1`。
- 网页或机器人账号仅移除本机 profile 或 Token，不撤销远端授权。API 账号通过 Telethon `log_out` 退出，未确认成功不主动移除本机资料。退出和移除均需在 30 秒内二次确认，切换账号后确认失效。
- 「停用插件」是插件内的暂停开关，不是卸载；工具、登录和切换会暂停，面板仍可重新启用。
- 只读模式禁止发送和修改；禁止管理额外禁止编辑、删除、置顶、转发、踢人、禁言等管理动作；发送前确认需要先在面板批准，批准后自动执行发送/转发/导出，并覆盖 API 转发。审计日志记录动作、操作目标（聊天、消息 ID、用户、选择器、文件名等）和结果摘要，但不保存消息正文、完整文件路径或凭据。
- 详细日志不提供面板查看页；通过面板「导出详细日志」按钮导出 JSONL 文件。日志会记录工具调用耗时、Helper 的 stderr（自动脱敏）、登录结果、确认/策略变更和错误信息；不记录消息正文、Token、验证码或完整凭据。
- 聊天导出始终需要面板确认，不受发送前确认开关影响；导出文件写入允许目录，格式为 JSON 或 HTML。
- 账号备份使用 scrypt 派生密钥和 AES-256-GCM 加密，备份密码不落盘；忘记密码无法恢复。备份不包含浏览器缓存类目录（Cache、Code Cache、Service Worker 等）。
- 显式重新登录已有网页账号会保留该账号的安全策略和暂停状态；登录进行中的账号不会被工具并发操作。
- 发送时传 `idempotency_key` 可防止重复发送；相同键但内容不同会被拒绝。上次结果未确认时，同一键不会自动重发。
- 当前环境访问 Telegram Web 需要可用网络（必要时开启 VPN）。

## 许可证

Copyright (c) 2026 zllsyyds。1.7.0 起采用 [GPL-3.0-only](LICENSE)，1.6.1 及以前的版本保留 MIT 授权。详见[版权与变更记录](COPYRIGHT.md)和[第三方来源](THIRD_PARTY_NOTICES.md)。


## 运行依赖

插件本体不包含 Chromium 和 Python 依赖。首次使用时，在 Telegram 多账号面板点击「下载依赖」，插件会把依赖安装到：

```text
/root/.config/ksu-adb-control/tg-deps/
```

包含 Playwright、Chromium headless shell、telethon、qrcode。安装前会由用户手动确认，不会在安装插件时自动下载。

完整更新记录见 [CHANGELOG.md](CHANGELOG.md)。
