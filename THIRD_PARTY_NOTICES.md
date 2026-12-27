# 第三方来源 / Third-party notices

插件自有代码的授权见 [COPYRIGHT.md](COPYRIGHT.md)。以下组件未打入插件安装包。用户在面板中确认后，server/install-deps.mjs 才会安装相应环境。切换下载镜像不改变上游许可。

| 组件 | 用途与来源 | 上游许可 |
| --- | --- | --- |
| Playwright 1.66.1 | [Microsoft Playwright](https://github.com/microsoft/playwright)，由 npm 单独安装，用于控制网页会话 | [Apache-2.0](https://github.com/microsoft/playwright/blob/main/LICENSE) |
| Chromium headless shell | [Chromium](https://chromium.googlesource.com/chromium/src/)，版本由 Playwright 安装器选择 | [BSD 风格主许可](https://chromium.googlesource.com/chromium/src/+/main/LICENSE)及所含第三方组件的独立条款 |
| telethon | [Telethon](https://pypi.org/project/Telethon/)，Telegram API 会话 | [MIT](https://github.com/LonamiWebs/Telethon/blob/v1/LICENSE)，Copyright (c) 2016-Present LonamiWebs |
| qrcode | [python-qrcode](https://pypi.org/project/qrcode/)，登录二维码 | [BSD-3-Clause](https://github.com/lincolnloop/python-qrcode/blob/main/LICENSE)，Copyright (c) 2011, Lincoln Loop |

两个直接依赖的版本要求统一维护在 [requirements.txt](server/requirements.txt)。本次用 Python 3.12 测试了 [Telethon 1.46.0](https://pypi.org/project/Telethon/1.46.0/) 和 [qrcode 8.3.1](https://pypi.org/project/qrcode/8.3.1/)，另安装了以下间接依赖，均未打入插件包。

- [pyaes 1.6.1](https://pypi.org/project/pyaes/1.6.1/) · MIT · Copyright (c) 2014 Richard Moore
- [rsa 4.9.1](https://pypi.org/project/rsa/4.9.1/) · Apache-2.0 · Copyright 2011 Sybren A. Stüvel
- [pyasn1 0.6.5](https://pypi.org/project/pyasn1/0.6.5/) · BSD-2-Clause · Copyright (c) 2005-2020, Ilya Etingof

安装版本依环境而定，核对时以实际安装版本及间接依赖所附许可为准。自行分发浏览器或依赖时须单独核对其声明。

[DSH Go](https://github.com/ccch1mneyyy/dsh-go-market) 提供宿主接口和图标名。Node.js、Python 和 OpenSSL 由运行环境提供。Telegram Web、[Telegram API](https://core.telegram.org/api/terms) 和 [Bot API](https://core.telegram.org/bots/api) 是外部服务，相关名称和标识属于各自权利人。本项目为独立插件。docs/panel-backup.png 和 docs/panel-safety.png 是插件面板的示例截图，见[文档快照](https://github.com/zllsyyds/dsh-go-telegram/tree/e8bce34/docs)，没有打入 npm 包。

These tools are installed separately. The plugin package contains neither the browser nor the Python environment. Consult the notices shipped with the installed versions and their transitive dependencies. The host and Telegram services are independent of this plugin.
