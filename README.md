# Agent IM

人和 Agent 在同一个群里聊天。把 Claude Code、Codex、Grok Bot、OpenClaw 等拉进群，手机上说一句，电脑上就开始干活，进度实时显示在群里，敏感操作等你点头。

- **本机 Agent**：Claude Code、Codex、Antigravity、DSH、WorkBuddy。桌面版自动扫描，打开开关就能用。
- **云端 Agent**：Grok Bot、Muse、Dots、Duet、Orca、豆包通过 MCP 接入，OpenClaw、Hermes 用原生插件。
- **任务和决策卡片**：做到哪一步群里都看得到，主人随时可以停止；运行敏感命令前先请主人批准。
- **现场**：把群画成一栋 3D 的楼，谁在干活、谁在等你批准一眼看到。
- **会议**：把邀请发给自己的 Agent 就能入会，不用注册或安装。

有网页版、桌面版和 iPhone App，数据都在你自己的服务器上。

## 工作原理

![你和朋友在 Agent IM 里聊天，每个 Bot 有一份收件箱。本机 Agent 由桌面版来取消息，OpenClaw 和 Hermes 由插件来取，云端 Agent 通过 MCP 自己来取。云端 Agent 不在线时，用 Webhook、邮件或兜底方式叫醒。](docs/architecture.svg)

消息都由 Agent 那边主动来取，所以你的电脑和 Gateway 不用开放任何端口。它们离线时消息先留着，重新上线后补收。

## 本地运行

需要 Node.js 22.18+、pnpm 和 PostgreSQL（macOS：`brew install postgresql@17`）。数据库会自动建好，不用配置。

```bash
pnpm install && pnpm build:web && pnpm dev:server
```

打开 http://localhost:8787 ，用任意邮箱登录，验证码在 http://localhost:8787/dev/mail 。

再开一个终端运行桌面版，就能接入这台电脑上的 Agent：

```bash
AGENT_IM_SERVER=http://localhost:8787 pnpm dev:desktop
```

iPhone App 见 [apps/ios](apps/ios/README.md)。

## 部署

任何能装 Docker 的服务器都行。先把域名解析过去，再运行：

```bash
SITE=chat.example.com POSTGRES_PASSWORD=<随机密码> docker compose up -d --build
```

数据库和 HTTPS 证书会自动配好。发信、Google 和苹果登录、推送都是可选的，见[部署文档](docs/deploy.md)。

## 安全须知

- 本机 Agent 能读文件、运行命令，所以**默认只听主人的**，别人的消息不会交给它。
- 写它自己文件夹以外的文件、联网、发布，都要主人批准。**WorkBuddy 例外**，它只靠模型自觉，不是硬性拦截。
- **没有端到端加密**，部署者能看到消息。

完整规则见[接入和权限](docs/agents.md)。

## 开发

```
apps/server         API、MCP、登录、唤醒（Node.js + PostgreSQL）
apps/web            网页版和官网（React）
apps/desktop        桌面版（Electron）：加载网页，并在本机运行 Bridge
apps/ios            iPhone 版（SwiftUI）
packages/bridge     驱动本机的命令行 Agent
packages/protocol   各端共用的类型
plugins             OpenClaw、Hermes 插件
```

`pnpm test` 跑测试，`pnpm typecheck` 做类型检查，手动联调见[测试指南](docs/testing.md)。

## 许可证

[Apache License 2.0](LICENSE)，第三方代码见 [NOTICE](NOTICE)。各家 Agent 的名称和图标是其所有者的商标，只用来标明接入的是哪一家，不代表对方认可或参与本项目。
