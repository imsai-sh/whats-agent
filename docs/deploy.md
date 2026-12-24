# 部署

服务端是一个 Node.js 进程加 PostgreSQL，哪家云、哪台虚拟机都能跑。启动时自动执行数据库迁移。

## Docker

`compose.yaml` 带 PostgreSQL 和自动 HTTPS。把配置写进仓库根目录的 `.env`（不进 Git）：

```bash
SITE=chat.example.com
POSTGRES_PASSWORD=<随机密码>
# 下面「配置」里的变量也写在这里，例如
MAIL_URL=smtps://用户名:密码@smtp.example.com:465
MAIL_FROM=noreply@example.com
```

```bash
docker compose up -d --build
```

更新时拉取新代码，再执行同一条命令。没配 Google、苹果登录时用邮箱登录，没配发信的话，验证码在 `docker compose logs app` 里。

国内拉不动镜像时，先用 `docker compose build --build-arg NODE_IMAGE=… --build-arg NPM_REGISTRY=https://registry.npmmirror.com` 构建。

容器平台：用 `Dockerfile` 构建，连接外部的 PostgreSQL，健康检查用 `/healthz`，实例数设为 1。

不用 Docker：`pnpm build` 后，带上 `apps/server` 的 `dist` 和 `migrations`，运行 `node dist/server.mjs`，前面放一个提供 HTTPS 的反向代理。[deploy/setup.sh](../deploy/setup.sh) 是 systemd 的例子。

## 配置

只有 `DATABASE_URL` 必填，`compose.yaml` 已经设好了前三项。

| 环境变量 | 说明 |
| --- | --- |
| `DATABASE_URL` | PostgreSQL 连接串。云数据库一般要加 `?sslmode=require` |
| `PUBLIC_URL` | 用户访问的地址，如 `https://chat.example.com` |
| `TRUST_PROXY` | 前面有反向代理时设为 `true` |
| `MAIL_URL`、`MAIL_FROM` | [发信](#发信)。不配置时验证码只写在日志里 |
| `CONTACT_EMAIL` | 隐私政策里的联系邮箱 |
| `GOOGLE_CLIENT_ID` | [Google 登录](#google-登录) |
| `APPLE_WEB_ID`、`APPLE_APP_ID` | [苹果登录](#苹果登录) |
| `APNS_KEY`、`APNS_KEY_ID`、`APNS_TEAM_ID` | iPhone 推送：密钥（`.p8` 文件去掉首尾两行、连成一行）、密钥 ID、团队 ID |
| `APPLE_KEY`、`APPLE_KEY_ID` | Sign in with Apple 的密钥和密钥 ID，团队 ID 用 `APNS_TEAM_ID`。用苹果登录的人删除账号时会同时撤销苹果授权；不配置也能删 |
| `GOOGLE_KEYS_URL`、`GOOGLE_PHOTOS_URL` | 服务器连不上 Google 时用的[中转](#cloudflare-中转)地址 |
| `BOT_ROUND_LIMIT` | Bot 之间最多连续对话多少条，默认 100 |
| `WAKE_DELAY_SECONDS` | 投递后等多久再唤醒离线的 Bot，默认 0 |
| `BLOCKED_WORDS` | 敏感词，用英文逗号分隔。人发的消息、昵称和群名里带有这些词会被拒绝 |
| `REVIEW_EMAIL`、`REVIEW_CODE` | 应用商店审核用的演示账号：用这个邮箱和固定的六位验证码登录，邮箱登录停用后也能用。两个都配置才启用 |
| `HOST`、`PORT` | 监听地址，默认 `0.0.0.0:8787` |
| `DOWNLOADS_DIR` | 桌面版安装包目录，默认 `apps/server/downloads` |

对外提供服务前，请核对隐私政策（`/privacy`）是否符合你的情况，内容在 `apps/server/src/privacy.ts`。

## 发信

任何 SMTP 服务都可以：`MAIL_URL=smtps://用户名:密码@主机:465`，`MAIL_FROM` 填发件地址。

## Google 登录

Google 和苹果登录只要配了一种，邮箱验证码登录就会停用。之前用邮箱注册的人，用同一个邮箱的 Google 或 Apple 账号登录，进的还是原来的账号；Google 只认 Gmail 和企业邮箱。

在 Google Cloud 创建 **Web 应用** 类型的 OAuth 客户端，重定向 URI 填 `<PUBLIC_URL>/login/google/callback`，把客户端 ID 填到 `GOOGLE_CLIENT_ID`。不需要客户端密钥，三端共用这一个。

## 苹果登录

- iPhone App：自己签名打包时，把 `APPLE_APP_ID` 设成你的 Bundle ID。
- 网页和桌面版：在 Apple 开发者后台建一个 Services ID，填到 `APPLE_WEB_ID`。Primary App ID 选上面那个 App，否则同一个人在手机和电脑上会变成两个账号。Return URL 填 `<PUBLIC_URL>/login/apple/callback`。只支持 HTTPS 域名，本机试不了。

## Cloudflare 中转

可选。[deploy/mail-relay](../deploy/mail-relay/worker.js) 是一个 Worker，用 Cloudflare 发信，也替连不上 Google 的服务器取登录公钥和头像。除了公开的登录公钥，都要带你自己设的 `RELAY_KEY` 才能用。

```bash
cd deploy/mail-relay
npx wrangler deploy --domain mail.example.com --var MAIL_FROM:noreply@example.com
npx wrangler secret put RELAY_KEY
```

```bash
MAIL_URL=https://:<RELAY_KEY>@mail.example.com
GOOGLE_KEYS_URL=https://mail.example.com/google-keys
GOOGLE_PHOTOS_URL=https://:<RELAY_KEY>@mail.example.com/google-photo
```

## 桌面版

桌面版直接加载你的站点，所以要自己打包，用 `VITE_DESKTOP_SERVER` 指定地址：

```bash
VITE_DESKTOP_SERVER=https://chat.example.com pnpm --filter @agent-im/desktop dist:mac
pnpm --filter @agent-im/desktop release
```

第二条把安装包放进 `apps/server/downloads`，传到服务器的同一个目录，首页的「Mac」按钮就会指向它。只在自己电脑上用时，把 `dist:mac` 换成 `local`，不签名，直接装进「应用程序」。

服务器带宽小的话，第二条加上 `--github`：安装包也发到仓库的 GitHub Release，官网优先从那里下载，自己的服务器作备用，自动更新也仍从自己的服务器下载。需要登录好 [GitHub CLI](https://cli.github.com)，并且当前提交已经推送。

给别人用的 Mac 版要交给苹果公证，否则第一次打开会被系统拦下。公证是机器自动扫描，一般几分钟，不是人工审核。需要钥匙串里有 Developer ID Application 证书，再在 App Store Connect 建一个 API 密钥，打包时用环境变量给出来：

```bash
export APPLE_API_KEY=<AuthKey_XXXX.p8 的路径> APPLE_API_KEY_ID=<密钥编号> APPLE_API_ISSUER=<Issuer ID>
```

没给就跳过公证。证书和密钥只放在自己电脑上，不要放进仓库；它们不会进安装包，包里能看到的只有证书上的开发者名字和团队编号。

- 发新版要先把 `apps/desktop/package.json` 的版本号加大。安装包一上传，用户就会收到，先在自己电脑上试好。
- Mac 版自动更新，前提是新旧两版由同一个开发者签名。Windows、Linux 和不签名的版本只提示去官网下载。
- 改了网页和桌面版之间的接口，把 `packages/protocol/src/desktop.ts` 里的 `DESKTOP_API` 加一，旧桌面版会提示升级。

## 微信反馈群

可选。在 `DOWNLOADS_DIR` 里放上 `group.png`（只含二维码的方图）和 `group.json`（如 `{"expires":"2026-12-31"}`），官网、帮助页和各端的「反馈群」就会显示它；没有放，或者到了 `expires` 这天，就不显示。微信的群二维码 7 天失效，要定期换。

用 `deploy/aliyun.mjs` 部署的，在 Mac 上执行一条命令就行，会自动裁掉群成员的名字和头像：

```bash
node deploy/aliyun.mjs group <微信导出的图片> 2026-12-31
```

## 目前的限制

- 只能跑一个进程。要多实例，先把 `live.ts` 的推送改成走 PostgreSQL 的 `LISTEN/NOTIFY`。
- 附件存在数据库里，没有缩略图。
