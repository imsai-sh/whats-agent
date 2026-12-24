import SwiftUI

/// 接入新 Bot。能在手机上完成的全程不离开手机；跑在电脑上的，引导去电脑上装桌面版，手机这边等着它上线
struct ConnectView: View {
    @Environment(\.dismiss) private var dismiss
    /// 从别处过来接：接好了回到那里，不去打招呼
    var onDone: (() -> Void)?
    @State private var path: [Vendor]
    @State private var addingMachine = false
    @Namespace private var zoom

    /// initial：直接开始接这一家
    init(initial: Vendor? = nil, onDone: (() -> Void)? = nil) {
        self.onDone = onDone
        _path = State(initialValue: initial.map { [$0] } ?? [])
    }

    var body: some View {
        NavigationStack(path: $path) {
            ScrollView {
                VStack(alignment: .leading, spacing: 14) {
                    header("手机上直接接", "它们有自己的 App，复制一段话发给它就行")
                    LazyVGrid(columns: [GridItem(.flexible(), spacing: 12), GridItem(.flexible(), spacing: 12)], spacing: 12) {
                        ForEach(Vendor.list("grok", "muse", "dots", "duet")) { v in tile(v) { BigTile(vendor: v) } }
                    }
                    header("你电脑上的 Agent", "Mac 上装好 WhatsAgent，在手机上指挥它干活").padding(.top, 14)
                    LazyVGrid(columns: [GridItem(.flexible(), spacing: 10), GridItem(.flexible(), spacing: 10)], spacing: 10) {
                        ForEach(Vendor.list("claude", "codex", "antigravity", "dsh", "workbuddy")) { v in tile(v) { WideTile(vendor: v) } }
                    }
                    header("你服务器上的 Agent", "没有电脑也行，在服务器上运行一行命令").padding(.top, 14)
                    Button { addingMachine = true } label: {
                        HStack(spacing: 12) {
                            MachineIcon(size: 40)
                            VStack(alignment: .leading, spacing: 2) {
                                Text("Linux 服务器").font(.headline)
                                Text("Claude Code、Codex、DeepSeek Harness、OpenClaw 等").font(.caption).foregroundStyle(Theme.secondary).lineLimit(1)
                            }
                            Spacer(minLength: 0)
                            Image(systemName: "chevron.right").font(.footnote.weight(.semibold)).foregroundStyle(Theme.secondary)
                        }.padding(12).card(22)
                    }.buttonStyle(RowStyle())
                    header("更多", nil).padding(.top, 14)
                    LazyVGrid(columns: Array(repeating: GridItem(.flexible(), spacing: 8), count: 5), spacing: 8) {
                        ForEach(Vendor.list("openclaw", "hermes", "orca", "doubao", "custom")) { v in tile(v) { SmallTile(vendor: v) } }
                    }
                }
                .padding(.horizontal, 18).padding(.bottom, 30)
            }
            .background { Backdrop() }
            .navigationTitle("接入新 Bot").navigationBarTitleDisplayMode(.inline)
            .toolbar { ToolbarItem(placement: .cancellationAction) { Button("关闭", systemImage: "xmark") { dismiss() } } }
            .navigationDestination(isPresented: $addingMachine) { AddMachineView(onDone: onDone) }
            .navigationDestination(for: Vendor.self) { v in ConnectFlow(vendor: v, onDone: onDone).navigationTransition(.zoom(sourceID: v.id, in: zoom)) }
        }
    }

    private func header(_ title: String, _ sub: String?) -> some View {
        VStack(alignment: .leading, spacing: 3) {
            Text(title).font(.title3.bold())
            if let sub { Text(sub).font(.subheadline).foregroundStyle(Theme.secondary) }
        }.padding(.top, 8)
    }

    private func tile(_ v: Vendor, @ViewBuilder _ label: () -> some View) -> some View {
        NavigationLink(value: v, label: label).buttonStyle(RowStyle()).matchedTransitionSource(id: v.id, in: zoom)
    }
}

private struct BigTile: View {
    var vendor: Vendor
    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            Avatar(name: vendor.label, id: vendor.id, kind: .agent, vendor: vendor.id, size: 58)
            Spacer(minLength: 22)
            Text(vendor.label).font(.title3.bold())
            if let app = vendor.app { Text("用 \(app.name) App 接").font(.caption).foregroundStyle(Theme.secondary) }
        }
        .frame(maxWidth: .infinity, alignment: .leading).padding(16).frame(height: 158)
        .card(26)
    }
}

private struct WideTile: View {
    var vendor: Vendor
    var body: some View {
        HStack(spacing: 11) {
            Avatar(name: vendor.label, id: vendor.id, kind: .agent, vendor: vendor.id, size: 40)
            Text(vendor.label).font(.headline).lineLimit(1).minimumScaleFactor(0.8)
            Spacer(minLength: 0)
        }
        .padding(12).card(22)
    }
}

private struct SmallTile: View {
    var vendor: Vendor
    var body: some View {
        VStack(spacing: 7) {
            Avatar(name: vendor.label, id: vendor.id, kind: .agent, vendor: vendor.id, size: 44)
            Text(vendor.label).font(.caption2).lineLimit(1).minimumScaleFactor(0.8)
        }.frame(maxWidth: .infinity)
    }
}

/// 单个产品的接入流程：起名 → 照着做，等它连上 → 需要时补一步验证 → 完成
private struct ConnectFlow: View {
    @Environment(Store.self) private var store
    @Environment(Router.self) private var router
    @Environment(\.openURL) private var openURL
    var vendor: Vendor
    var onDone: (() -> Void)?

    @State private var access: Access?
    @State private var name = ""
    @State private var email = ""
    @State private var pairing: Pairing?
    @State private var connector: (Store.Connector, skill: String)?
    /// 开始等待时已经有的 Bot，之后多出来的就是刚接上的
    @State private var before: Set<String>?
    @State private var agentId: String?
    @State private var copied = 0
    @State private var runner = Runner()
    /// 打字时把上面收起来，给键盘让地方
    @FocusState private var field: Bool
    @FocusState private var binding: EmailForm.Field?
    private var typing: Bool { field || binding != nil }
    /// 授权页和电脑版也要能登录同一个账号
    private var needsEmail: Bool { store.phoneOnly && vendor.setup != .manual }

    private enum Stage: Hashable { case intro, waiting, verify, done }
    private var agent: Agent? { store.agent(agentId) }
    private var stage: Stage {
        if let agent { return agent.setupPending == true ? .verify : .done }
        return before == nil ? .intro : .waiting
    }
    private var defaultName: String { vendor.isLocal ? vendor.label : "我的 \(vendor.id == "custom" ? "Agent" : vendor.label)" }
    private var botName: String { name.trimmingCharacters(in: .whitespaces).isEmpty ? defaultName : name.trimmingCharacters(in: .whitespaces) }
    /// 云端的 Agent 访问不到本机或局域网地址
    private var unreachable: Bool { ![.desktop, .gateway].contains(vendor.setup) && store.api.isPrivate }

    var body: some View {
        ScrollView {
            VStack(spacing: 24) {
                Handshake(vendor: vendor, phase: stage == .done ? 2 : stage == .intro ? 0 : 1).scaleEffect(typing ? 0.6 : 1).frame(height: typing ? 84 : 190)
                VStack(spacing: 8) {
                    Text(title).font(.title.bold()).multilineTextAlignment(.center).contentTransition(.numericText())
                    if !typing, !(stage == .intro && needsEmail) { Text(subtitle).font(.subheadline).foregroundStyle(Theme.secondary).multilineTextAlignment(.center) }
                }
                Group {
                    switch stage {
                    case .intro: if needsEmail { BindEmail(focus: $binding) } else { intro }
                    case .waiting: waiting
                    case .verify: verify
                    case .done:
                        PrimaryButton(title: onDone == nil ? "去打个招呼" : "接着建群", icon: onDone == nil ? "hand.wave.fill" : "arrow.right") {
                            if let onDone { return onDone() }
                            if let chat = store.directChat(with: agentId ?? "") { router.openChat(chat.id) } else { router.sheet = nil }
                        }
                    }
                }
                .transition(.blurReplace)
                ErrorText(text: runner.error)
            }
            .padding(.horizontal, 20).padding(.bottom, 30)
        }
        .scrollDismissesKeyboard(.interactively)
        .background { Backdrop(live: stage == .intro ? nil : vendor.color) }
        .navigationBarTitleDisplayMode(.inline)
        .animation(Theme.soft, value: stage)
        .animation(Theme.soft, value: needsEmail)
        .animation(Theme.spring, value: typing)
        .animation(Theme.spring, value: runner.error)
        .sensoryFeedback(.success, trigger: stage) { _, new in new == .done }
        .sensoryFeedback(.selection, trigger: copied)
        .task(id: stage) { await watch() }
        .onChange(of: store.agents) { spot() }
        .interactiveDismissDisabled(connector != nil)
    }

    // MARK: 文案

    private var title: String {
        switch stage {
        case .intro: needsEmail ? "先绑定邮箱" : "接入\(vendor.inline)".trimmingCharacters(in: .whitespaces)
        case .waiting: vendor.setup == .manual ? "填进\(vendor.label)电脑版" : "等\(vendor.inline)连过来"
        case .verify: vendor.id == "orca" ? "还差唤醒地址" : "还差一个验证码"
        case .done: "\(agent?.name ?? vendor.label) 来了"
        }
    }

    private var subtitle: String {
        switch stage {
        case .intro:
            switch vendor.setup {
            case .desktop: "它在你的电脑上读写文件、运行命令，你在手机上说话和批准。默认只听你的，接好后可以改。"
            case .gateway: "把一段话发给它，它会在自己的主机上装好插件。"
            case .manual: "它不能自己添加连接器，要在电脑版里手动填一次。"
            default: "把一段话发给它，它会自己连过来。全程在手机上就行。"
            }
        case .waiting: vendor.setup == .manual ? "令牌只显示这一次，填完再离开。" : "接好后这里会自动变化，可以先切出去。"
        case .verify: vendor.id == "orca" ? "在 Orca 的自动化卡片里点 Copy URL，粘贴到这里。" : "我们往 \(agent?.wakeEmail ?? "它的邮箱")发了验证码。它能自己填，你也可以在这里填。"
        case .done: vendor.isLocal ? "以后在手机上说一句，电脑就开始干活。" : "现在可以私聊它，也可以把它拉进群。"
        }
    }

    // MARK: 起名

    private var intro: some View {
        VStack(spacing: 14) {
            // 电脑上的在桌面版里起名
            if !vendor.isLocal { field(defaultName, text: $name, icon: "tag") }
            if vendor.setup == .email {
                field("\(vendor.label) 的邮箱", text: $email, icon: "envelope").keyboardType(.emailAddress).textInputAutocapitalization(.never).autocorrectionDisabled()
                note("有人找它时，我们发邮件叫醒它。接上后会先验证这个邮箱。")
            }
            if !vendor.isLocal { AccessField(vendor: vendor, access: Binding(get: { access ?? .initial(vendor) }, set: { access = $0 })) }
            if unreachable { note("现在连的是本机或局域网的服务器，云端的 \(vendor.label) 访问不到，接不上。", color: Theme.amber) }
            PrimaryButton(title: "开始", icon: "arrow.right", busy: runner.busy, action: begin)
                .disabled(!ready)
        }
        .focused($field).submitLabel(.go).onSubmit { if ready { begin() } }
    }

    private var ready: Bool { vendor.setup != .email || email.contains("@") }

    private func begin() {
        field = false
        runner.run {
            let known = Set(store.agents.map(\.id))
            switch vendor.setup {
            case .desktop: break
            case .manual:
                let c = try await store.connectManually(vendor.id, name: botName, access: access)
                connector = c
            default: pairing = try await store.createPairing(vendor.id, name: botName, wakeEmail: vendor.setup == .email ? email.trimmingCharacters(in: .whitespaces) : nil, access: access)
            }
            before = known
        }
    }

    // MARK: 照着做，等它连上

    @ViewBuilder private var waiting: some View {
        VStack(spacing: 12) {
            if vendor.setup == .desktop { desktop } else if let connector { manual(connector.0, connector.skill) } else if let pairing { prompt(pairing) }
        }
    }

    private func prompt(_ p: Pairing) -> some View {
        let text = p.prompt ?? ""
        return Group {
            VStack(alignment: .leading, spacing: 12) {
                HStack {
                    Text("接入码").foregroundStyle(Theme.secondary)
                    Text(p.code).font(.system(.headline, design: .monospaced)).foregroundStyle(vendor.color)
                    Spacer()
                    TimelineView(.periodic(from: .now, by: 1)) { t in
                        let left = p.expiresAt - t.date.timeIntervalSince1970 * 1000
                        if left > 0 { Text(Format.duration(left)).monospacedDigit().foregroundStyle(Theme.secondary) }
                        else { Button("换一个") { begin() }.foregroundStyle(Theme.amber) }
                    }
                }.font(.subheadline)
                Text(text).font(.footnote).foregroundStyle(.primary.opacity(0.75)).lineSpacing(3).lineLimit(5)
            }
            .padding(16).card()

            if let app = vendor.app {
                PrimaryButton(title: copied > 0 ? "再次打开 \(app.name)" : "复制并打开 \(app.name)", icon: "arrow.up.forward.app.fill") {
                    copy(text)
                    if let url = URL(string: "https://apps.apple.com/app/id\(app.id)") { openURL(url) }
                }
                steps(["打开 \(app.name)，粘贴，发给\(vendor.id == "grok" || vendor.id == "muse" ? "它" : "你的\(vendor.inline)")", "它让你授权时，用 \(myAccount) 登录并点同意", "回到这里，等它亮起来"])
            } else {
                PrimaryButton(title: copied > 0 ? "已复制，再复制一次" : "复制这段话", icon: "doc.on.doc.fill") { copy(text) }
                steps(vendor.setup == .gateway ? ["把这段话发给你的\(vendor.inline)", "它会在主机上装好插件并重启 Gateway"] : ["把这段话发给你的\(vendor.inline)", "它让你授权时，登录并点同意"])
            }
            ShareLink(item: text) { Label("发到别的设备", systemImage: "square.and.arrow.up").font(.subheadline.weight(.medium)) }.padding(.top, 4)
        }
    }

    @ViewBuilder private var desktop: some View {
        let url = store.api.base.absoluteString
        numbered(1, "在 Mac 上安装 WhatsAgent") {
            Text(url.replacing(/^https?:\/\//, with: "")).font(.system(.footnote, design: .monospaced)).foregroundStyle(vendor.color).lineLimit(1).truncationMode(.middle)
            HStack {
                ShareLink(item: URL(string: url)!) { Label("发到电脑", systemImage: "square.and.arrow.up") }.buttonStyle(SolidStyle())
                CopyButton(text: url, label: "复制链接").buttonStyle(.glass)
            }.font(.subheadline.weight(.semibold))
        }
        numbered(2, "用同一个账号登录") { note(myAccount) }
        numbered(3, "它会自动出现在消息列表里，点一下") { note("电脑上要先装好并登录\(vendor.inline)") }
        if vendor.id != "workbuddy" {
            NavigationLink("它在 Linux 服务器上") { AddMachineView(onDone: onDone) }.font(.subheadline.weight(.medium)).padding(.top, 4)
        }
        if pairing == nil {
            Button("不装它，用命令行接") { runner.run { pairing = try await store.createPairing(vendor.id, name: botName) } }
                .font(.subheadline).foregroundStyle(Theme.secondary).padding(.top, 4)
        }
        if let p = pairing, let skill = p.skillUrl {
            numbered(4, "或者在电脑上照这个说明运行命令") {
                HStack { ShareLink(item: skill) { Label("把说明发到电脑", systemImage: "square.and.arrow.up") }; CopyButton(text: skill, label: "复制") }.font(.subheadline.weight(.semibold)).buttonStyle(.glass)
            }
        }
    }

    private func manual(_ c: Store.Connector, _ skill: String) -> some View {
        let fields = [("服务器名称", "WhatsAgent"), ("传输类型", "HTTP"), ("服务器 URL", c.mcp_url), ("Header 名", "Authorization"), ("Header 值", "Bearer \(c.token)")]
        let after = "我已经在你的「技能·连接器」里添加了 WhatsAgent 连接器。请先阅读 \(skill) 了解在 WhatsAgent 里收发消息的规则，然后循环调用 wait_for_messages 收消息，处理完或者没有新消息都接着调用，不要收一次就停；必须停下时先告诉我。"
        return Group {
            numbered(1, "\(vendor.label)电脑版：技能·连接器·伙伴 → 新建 → 自定义连接器") {
                ForEach(fields, id: \.0) { k, v in
                    HStack {
                        VStack(alignment: .leading, spacing: 1) {
                            Text(k).font(.caption).foregroundStyle(Theme.secondary)
                            Text(v).font(.system(.footnote, design: .monospaced)).lineLimit(1).truncationMode(.middle)
                        }
                        Spacer()
                        CopyButton(text: v).foregroundStyle(vendor.color)
                    }
                }
                ShareLink(item: fields.map { "\($0.0)：\($0.1)" }.joined(separator: "\n")) { Label("整份发到电脑", systemImage: "square.and.arrow.up") }.font(.subheadline.weight(.semibold)).buttonStyle(SolidStyle())
            }
            numbered(2, "打开连接器开关，把这段话发给\(vendor.label)") {
                Text(after).font(.footnote).foregroundStyle(Theme.secondary).lineLimit(3)
                CopyButton(text: after, label: "复制").buttonStyle(.glass).font(.subheadline)
            }
            Button("我填好了") { agentId = c.agent_id }.buttonStyle(.glass).padding(.top, 6)
        }
    }

    /// 用接入码的查这个码用掉没有；在电脑上接的看有没有多出来同款的 Bot
    private func watch() async {
        guard stage == .waiting || stage == .verify else { return }
        while !Task.isCancelled {
            if let p = pairing, agentId == nil, let id = try? await store.pairedAgent(p.code) {
                if store.agent(id) == nil { try? await store.refresh() }
                if store.agent(id) != nil { agentId = id }
            }
            // 推送断了也能等到
            if !store.connected { try? await store.refresh() }
            try? await Task.sleep(for: .seconds(3))
        }
    }

    private func spot() {
        guard vendor.setup == .desktop, agentId == nil, let before else { return }
        agentId = store.agents.first { $0.vendor == vendor.id && !before.contains($0.id) }?.id
    }

    // MARK: 补最后一步

    @ViewBuilder private var verify: some View {
        if let agent { SetupFields(agent: agent).focused($field) }
    }

    // MARK: 零件

    private var myAccount: String { store.email ?? store.account ?? "同一个账号" }

    private func copy(_ s: String) {
        UIPasteboard.general.string = s
        copied += 1
    }

    private func field(_ prompt: String, text: Binding<String>, icon: String) -> some View {
        HStack(spacing: 12) {
            Image(systemName: icon).foregroundStyle(vendor.color).frame(width: 22)
            TextField(prompt, text: text)
        }.padding(.horizontal, 18).padding(.vertical, 15).glassEffect(.regular.interactive(), in: .capsule)
    }

    private func note(_ s: String, color: Color = Theme.secondary) -> some View {
        Text(s).font(.footnote).foregroundStyle(color).frame(maxWidth: .infinity, alignment: .leading).padding(.horizontal, 4)
    }

    private func steps(_ list: [String]) -> some View {
        VStack(alignment: .leading, spacing: 12) {
            ForEach(Array(list.enumerated()), id: \.offset) { i, s in
                HStack(alignment: .firstTextBaseline, spacing: 12) {
                    Text("\(i + 1)").font(.system(.footnote, design: .rounded).weight(.bold)).foregroundStyle(vendor.color).frame(width: 14)
                    Text(s).font(.subheadline)
                }
            }
        }.frame(maxWidth: .infinity, alignment: .leading).padding(16).card()
    }

    private func numbered(_ n: Int, _ title: String, @ViewBuilder _ content: () -> some View) -> some View {
        HStack(alignment: .top, spacing: 14) {
            Text("\(n)").font(.system(.headline, design: .rounded)).foregroundStyle(.primary).frame(width: 28, height: 28).background(Theme.fill, in: .circle)
            VStack(alignment: .leading, spacing: 11) {
                Text(title).font(.headline).padding(.top, 3)
                content()
            }
            Spacer(minLength: 0)
        }.padding(16).card()
    }
}

/// 我和它之间的一条线。0 还没开始，1 等它过来，2 接上了
private struct Handshake: View {
    @Environment(Store.self) private var store
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    var vendor: Vendor
    var phase: Int

    var body: some View {
        let gap: CGFloat = phase == 2 ? 38 : 96
        ZStack {
            TimelineView(.animation(minimumInterval: 1 / 60, paused: reduceMotion || phase == 0)) { t in
                Canvas { g, size in
                    if phase == 1 { beam(g, size, gap, t.date.timeIntervalSinceReferenceDate) }
                }
            }
            Avatar(store.me, size: 76).offset(x: -gap).rotationEffect(.degrees(phase == 2 ? -7 : 0))
            Avatar(name: vendor.label, id: vendor.id, kind: .agent, vendor: vendor.id, size: 76, working: phase == 2)
                .saturation(phase == 0 ? 0.6 : 1).brightness(phase == 1 ? -0.12 : 0)
                .shadow(color: Theme.shadow, radius: 18, y: 10)
                .offset(x: gap).rotationEffect(.degrees(phase == 2 ? 7 : 0))
        }
        .animation(.spring(duration: 0.8, bounce: 0.45), value: phase)
        .accessibilityHidden(true)
    }

    /// 一条细线，几个光点从它那边慢慢走向我
    private func beam(_ g: GraphicsContext, _ size: CGSize, _ gap: CGFloat, _ now: Double) {
        let mid = size.height / 2, from = size.width / 2 - gap, length = gap * 2
        g.stroke(Path { $0.move(to: CGPoint(x: from, y: mid)); $0.addLine(to: CGPoint(x: from + length, y: mid)) }, with: .color(.primary.opacity(0.16)), lineWidth: 1)
        for k in 0..<3 {
            let u: Double = (now * 0.3 + Double(k) / 3).truncatingRemainder(dividingBy: 1)
            g.fill(Path(ellipseIn: CGRect(x: from + length * (1 - u) - 2.5, y: mid - 2.5, width: 5, height: 5)), with: .color(.primary.opacity(sin(u * .pi))))
        }
    }
}

/// 接上之后还要主人补的东西：Muse 的邮箱验证码、Orca 的唤醒地址
struct SetupFields: View {
    @Environment(Store.self) private var store
    var agent: Agent
    @State private var text = ""
    @State private var email = ""
    @State private var runner = Runner()
    @State private var resent = false

    var body: some View {
        VStack(spacing: 12) {
            if agent.vendor == "orca" {
                SecureField("Orca Webhook 地址", text: $text).padding(.horizontal, 18).padding(.vertical, 15).glassEffect(.regular.interactive(), in: .capsule)
                PrimaryButton(title: "保存并接入", icon: "checkmark", busy: runner.busy, action: submit).disabled(text.isEmpty)
            } else {
                TextField("邮件里的验证码", text: $text).textInputAutocapitalization(.characters).autocorrectionDisabled().textContentType(.oneTimeCode)
                    .font(.system(.title3, design: .monospaced)).multilineTextAlignment(.center)
                    .padding(.horizontal, 18).padding(.vertical, 15).glassEffect(.regular.interactive(), in: .capsule)
                PrimaryButton(title: "验证", icon: "checkmark", busy: runner.busy, action: submit).disabled(text.isEmpty)
                HStack {
                    TextField(agent.wakeEmail ?? "邮箱", text: $email).keyboardType(.emailAddress).textInputAutocapitalization(.never).autocorrectionDisabled().font(.subheadline)
                    Button(resent ? "已发送" : "重发验证码") { runner.run { try await store.setWakeEmail(agent.id, email.isEmpty ? agent.wakeEmail ?? "" : email); resent = true } }.font(.subheadline.weight(.medium)).disabled(runner.busy || resent)
                }.padding(14).card(18)
            }
            ErrorText(text: runner.error)
        }
        .submitLabel(.go).onSubmit { if !text.isEmpty { submit() } }
    }

    private func submit() {
        let value = text.trimmingCharacters(in: .whitespacesAndNewlines)
        runner.run {
            if agent.vendor == "orca" { try await store.setOrcaWebhook(agent.id, value) } else { try await store.confirmWakeEmail(agent.id, value) }
            text = ""
        }
    }
}
