# Agent IM · iOS

原生 SwiftUI，最低 iOS 26。只做 iPhone 界面，iPad 上直接运行 iPhone 版。没有第三方依赖。

## 运行

需要 Xcode 26 以上、[XcodeGen](https://github.com/yonaskolb/XcodeGen)（`brew install xcodegen`）。背景的柔光用 Metal 写，Xcode 没带编译器时先装一次（约 800 MB）：

```bash
xcodebuild -downloadComponent MetalToolchain
```

在 `apps/ios` 目录生成工程（工程文件不进 Git，改了 `project.yml` 或增删文件后重新生成）：

```bash
xcodegen
```

```bash
open AgentIM.xcodeproj
```

默认连本机的 `http://localhost:8787`，模拟器可以直接用。登录页右上角能临时换服务器；要改默认值，或者装到真机，新建 `Config/Local.xcconfig`（不进 Git）：

```
SERVER_URL = https:/$()/im.example.com
DEVELOPMENT_TEAM = <你的团队 ID>
APP_BUNDLE_ID = com.example.agentim
```

`https:/$()/` 不是笔误：xcconfig 会把 `//` 当成注释。

## 登录

Google 和苹果账号两种，和网页、桌面版一样，同一个邮箱进同一个账号。站点两种都没开启时，才显示邮箱验证码登录。Google 登录在系统的登录窗口里打开站点的 `/login/google`，用的是站点的客户端，App 里不用配置；站点没开启时会提示换别的方式。

应用商店审核用的演示账号（`REVIEW_EMAIL`）始终用邮箱验证码登录：在登录页长按大标题两秒，就会出现邮箱输入框。提交审核时要把这一步写进备注。

用苹果账号登录又选了「隐藏邮件地址」的人，如果站点没配置网页版的苹果登录（`APPLE_WEB_ID`），接入 Bot 前会先请他绑定一个邮箱，否则电脑版和授权页登录不了同一个账号。

换了 Bundle ID 的话，要在开发者后台给它打开 Sign in with Apple，并把服务端的 `APPLE_APP_ID` 改成一样的。模拟器要先在「设置」里登录 Apple 账号才能试。

## 通知

App 不开着也能收到新消息和等你决定的事。任务进度不推送；会议里只有点到你的名字才推送。第一次发消息时才会问要不要开通知。

服务端要配好 `APNS_KEY`、`APNS_KEY_ID`、`APNS_TEAM_ID`（见[部署文档](../../docs/deploy.md#配置)），Bundle ID 要在开发者后台打开 Push Notifications。没配的话，App 只会在切到后台后的几十秒里自己弹本地通知。从 Xcode 直接装的走苹果的测试环境，TestFlight 和 App Store 的走正式环境；建密钥时选了只用于其中一个环境的话，另一个环境收不到。

不配密钥也能在模拟器上看效果，`conversation` 填会话 ID：

```bash
echo '{"aps":{"alert":{"title":"Codex","body":"改好了"}},"conversation":"c_xxx"}' | xcrun simctl push booted com.wsw.whatsagent -
```

## 新版本提示

App 启动和回到前台时看一眼 `/download/ios.json`，构建号比自己大就在消息页顶上提示，「我」里也能看到；官网首页和下载页也从这时起推荐安装 iPhone 版。每次 TestFlight 或 App Store 上能装到新版后，在仓库根目录公布一次（环境变量同部署）：

```bash
node deploy/aliyun.mjs ios 0.2.0 5 https://testflight.apple.com/join/xxxxxxxx
```

依次是版本号、构建号、安装链接。末尾再加一个最低构建号，比它旧的 App 会停在「需要更新」，只在旧版真的用不了时才加。要等公测审核通过、大家都装得到时再公布。

## 演示

不装任何真的 Agent，也能看到完整的干活、审批过程。先启动服务端，再到仓库根目录运行：

```bash
node apps/server/test/stage.ts
```

它会接入八个假 Bot（DSH 一直离线）、建三个群，各聊过几句。在手机上用 `demo@example.com` 登录，在「爸妈三十周年」里说「@Muse 订个安静的包间，订好跟大家说」，在「搬家」里说「@Duet 帮我回房东，发之前给我看」，或者私聊 Dots 说「订高铁票」；对任意 Bot 说「部署」「跑一下测试」也行；「几家一起答」的示例问题也有现成答案。在这个终端里敲回车，会让 Muse 和 Dots 同时开工。README 里的动图就是这样录的。

## 接入新 Bot

| 产品 | 在手机上怎么接 |
| --- | --- |
| Grok Bot、Muse、Dots、Duet | 复制提示词，跳到它的 App 粘贴发送，回来等它上线。Muse 多一步邮箱验证码。站点要能从公网访问 |
| Claude Code、Codex | 要一台电脑：把下载链接发过去，装好桌面版、登录同一个账号。接上后手机自动进入下一步 |
| OpenClaw、Hermes | 把提示词发给它，它在自己的主机上装插件 |
| 豆包 | 在它的电脑版里手动填连接器，字段可以整份发到电脑 |

## 结构

```
App/Core      协议模型、接口、登录、实时同步（Store 是唯一的数据来源）、灵动岛
App/Design    颜色、动效、Metal 着色器、头像
App/Screens   各个界面
Widgets       灵动岛和锁屏
Tests         合并、去重、解析的单元测试
```

实时消息走 WebSocket，断线重连后重新拉一遍，以服务端为准。令牌存在钥匙串里。

## 已知限制

没有接 APNs。App 切到后台后，系统很快会断开连接：之后的新消息不会弹通知，灵动岛的进度也会停住，回到 App 才补齐。
