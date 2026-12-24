import CoreImage.CIFilterBuiltins
import SwiftUI

struct BotDetailView: View {
    var id: String
    @Environment(Store.self) private var store
    @Environment(Router.self) private var router
    @Environment(\.dismiss) private var dismiss
    @State private var runner = Runner()
    @State private var key = ""
    @State private var removing = false
    @State private var renaming = false
    @State private var renamingMachine = false
    @State private var machineName = ""
    @State private var newName = ""

    var body: some View {
        if let a = store.agent(id) { content(a) } else { ContentUnavailableView("这个 Bot 已移除", systemImage: "sparkles") }
    }

    private func content(_ a: Agent) -> some View {
        let v = Vendor.of(a.vendor)
        let work = store.work(of: id)
        return NavigationStack {
            ScrollView {
                VStack(spacing: 20) {
                    VStack(spacing: 12) {
                        Avatar(a, size: 104, working: work != nil).saturation(a.isOnline ? 1 : 0.4).shadow(color: Theme.shadow, radius: 18, y: 10).padding(.top, 20)
                        Button { newName = a.name; renaming = true } label: {
                            HStack(spacing: 8) {
                                Text(a.name).font(.title.bold())
                                Image(systemName: "pencil").font(.subheadline.weight(.semibold)).foregroundStyle(Theme.secondary)
                            }.contentShape(.rect)
                        }.buttonStyle(.plain).accessibilityLabel("给 \(a.name) 改名")
                        HStack(spacing: 7) {
                            Circle().fill(a.isOnline ? Theme.green : Theme.secondary).frame(width: 8, height: 8)
                            Text("\(v.label) · \(a.setupPending == true ? "待完成接入" : work != nil ? "正在干活" : a.isOnline ? "在线" : "离线")").foregroundStyle(Theme.secondary)
                        }.font(.subheadline)
                        if let machine = a.machine {
                            Button { machineName = machine; renamingMachine = true } label: { MachineTag(name: machine).contentShape(.rect) }
                                .buttonStyle(.plain).accessibilityLabel("给机器 \(machine) 改名")
                        }
                    }
                    if a.setupPending == true {
                        SetupFields(agent: a)
                    } else if let chat = store.directChat(with: id) {
                        PrimaryButton(title: "聊天", icon: "bubble.left.fill") { router.openChat(chat.id) }
                    }
                    ForEach(store.running.filter { $0.message.senderId == id }) { ref in
                        if case .task(let t)? = ref.message.card { TaskCardView(m: ref.message, card: t, sender: ref.sender) }
                    }
                    Text(about(a, v)).font(.subheadline).foregroundStyle(Theme.secondary).frame(maxWidth: .infinity, alignment: .leading).padding(16).card()
                    if a.setupPending != true { AccessSettings(agent: a) }
                    if v.usesWebhook, a.setupPending != true { webhook(a) }
                    ForEach(store.requests.filter { $0.agentId == id }) { RequestCard(request: $0) }
                    ErrorText(text: runner.error)
                    Button("移除这个 Bot", role: .destructive) { removing = true }.foregroundStyle(Theme.red).padding(.top, 8).disabled(runner.busy)
                }
                .padding(.horizontal, 20).padding(.bottom, 30)
            }
            .background { Backdrop(live: work == nil ? nil : v.color) }
            .toolbar { ToolbarItem(placement: .cancellationAction) { Button("关闭", systemImage: "xmark") { dismiss() } } }
            .alert("改名", isPresented: $renaming) {
                TextField("Bot 名字", text: $newName)
                Button("取消", role: .cancel) {}
                Button("保存") { runner.run { try await store.rename(id, newName) } }
            }
            .alert("给机器改名", isPresented: $renamingMachine) {
                TextField("用机器自己的名字", text: $machineName)
                Button("取消", role: .cancel) {}
                Button("保存") { runner.run { try await store.renameMachine(of: id, machineName) } }
            } message: { Text("同一台机器上的 Bot 都会跟着变，只有你看得到。") }
            .confirmationDialog("移除「\(a.name)」？", isPresented: $removing, titleVisibility: .visible) {
                Button("移除", role: .destructive) { runner.run { try await store.revoke(id); dismiss() } }
            } message: { Text("它会退出所有群聊，和它的私聊记录会被删除，不能恢复。") }
        }
        .presentationDragIndicator(.visible)
    }

    private func about(_ a: Agent, _ v: Vendor) -> String {
        if v.isLocal { return (a.isOnline ? "正在\(a.machine.map { "「\($0)」" } ?? "你的电脑")上运行。" : (store.machines.contains { $0.bots.contains { $0.agentId == a.id } } ? "\(a.machine.map { "「\($0)」" } ?? "服务器")开机联网后" : "打开\(a.machine.map { "「\($0)」" } ?? "电脑")上的 WhatsAgent，") + "它就会上线并补收错过的消息。") + (v.id == "workbuddy" ? "它能读写文件、运行命令、联网。我们要求它动别处的文件、装软件、往外发东西之前先问你，但这靠它自觉，不像其他几家会被拦住。" : "它能读文件、运行命令；写自己文件夹以外的地方、联网之前先请你批准。") }
        if v.isGateway { return a.isOnline ? "Gateway 插件正在收信。" : "启动 Gateway 后，插件会自动补收消息。" }
        if v.id == "muse" { return "离线时通过邮件叫醒：\(a.wakeEmail ?? "未设置")" }
        if v.setup == .manual { return a.wakeConfigured == true ? "离线时会由你的电脑去\(v.label)里叫它回来收消息。" : "它离线时没法自动叫醒，要去\(v.label)里喊它回来收消息。" }
        return a.wakeConfigured == true ? "离线时会自动叫醒它来收消息。" : "它还没告诉我们怎么叫醒它，离线时收不到提醒。"
    }

    @ViewBuilder private func webhook(_ a: Agent) -> some View {
        if let hook = a.webhook {
            VStack(alignment: .leading, spacing: 12) {
                HStack {
                    Text("唤醒认证").font(.headline)
                    Spacer()
                    Text(hook.authorized ? "已设置" : "未设置").font(.subheadline).foregroundStyle(hook.authorized ? Theme.green : Theme.secondary)
                }
                Text("回调到 \(hook.origin)。如果唤醒时返回 401，把它要求的密钥填在这里。").font(.footnote).foregroundStyle(Theme.secondary)
                HStack {
                    SecureField(hook.authorized ? "输入新密钥" : "认证密钥", text: $key)
                    Button("保存") { runner.run { try await store.setWebhookKey(id, version: hook.version, key: key.trimmingCharacters(in: .whitespaces)); key = "" } }.disabled(key.isEmpty || runner.busy)
                }.padding(.horizontal, 16).padding(.vertical, 12).background(Theme.sunken, in: .capsule)
                if hook.authorized { Button("清除密钥") { runner.run { try await store.setWebhookKey(id, version: hook.version, key: nil) } }.font(.subheadline).foregroundStyle(Theme.red) }
            }.padding(16).card()
        }
    }
}

struct ChatInfoView: View {
    var id: String
    @Environment(Store.self) private var store
    @Environment(Router.self) private var router
    @Environment(\.dismiss) private var dismiss
    @State private var runner = Runner()
    @State private var adding = false
    @State private var inviting = false
    @State private var leaving = false
    @State private var ending = false
    @State private var blocking: Member?
    /// 单聊的对方是人时，他的 Bot
    @State private var theirBots: [Agent] = []
    @State private var renaming = false
    @State private var title = ""

    var body: some View {
        if let c = store.conversation(id) {
            NavigationStack {
                List {
                    VStack(spacing: 12) {
                        ConversationAvatar(conversation: c, size: 92)
                        if c.isGroup, c.meeting == nil {
                            Button { title = c.title; renaming = true } label: {
                                HStack(spacing: 8) {
                                    Text(c.title).font(.title2.bold())
                                    Image(systemName: "pencil").font(.subheadline.weight(.semibold)).foregroundStyle(Theme.secondary)
                                }.contentShape(.rect)
                            }.buttonStyle(.plain).accessibilityLabel("修改群名，\(c.title)")
                        } else { Text(c.title(for: store.me.id)).font(.title2.bold()) }
                        if let machine = store.agent(c.other(than: store.me.id)?.id)?.machine { MachineTag(name: machine) }
                    }.frame(maxWidth: .infinity).listRowBackground(Color.clear)

                    if let m = c.meeting {
                        Section {
                            if m.endedAt == nil {
                                CopyButton(text: m.prompt, label: "复制邀请")
                                ShareLink(item: m.prompt) { Label("发给别人或 Agent", systemImage: "square.and.arrow.up") }
                                if m.hostId == store.me.id {
                                    Button("结束会议", systemImage: "stop.circle", role: .destructive) { ending = true }
                                        .confirmationDialog("结束后谁都不能再发言", isPresented: $ending, titleVisibility: .visible) {
                                            Button("结束会议", role: .destructive) { runner.run { try await store.endMeeting(id) } }
                                        }
                                }
                            } else { Text("已结束").foregroundStyle(Theme.secondary) }
                        } header: { Text("会议号 \(m.code)") } footer: { Text("\(Format.until(m.expiresAt)) 前没有新消息，会议和记录会自动删除") }.listRowBackground(Theme.raised)
                    } else if c.isGroup {
                        Section {
                            Button("添加成员", systemImage: "plus") { adding = true }
                            Button("用二维码邀请", systemImage: "qrcode") { inviting = true }
                        }.listRowBackground(Theme.raised)
                    }
                    Section("成员") {
                        ForEach(c.members) { m in member(m, c) }
                    }.listRowBackground(Theme.raised)
                    if !theirBots.isEmpty {
                        Section {
                            ForEach(theirBots) { b in
                                Button { chat(b.id) } label: {
                                    HStack(spacing: 12) {
                                        Avatar(name: b.name, id: b.id, kind: .agent, vendor: b.vendor, size: 40)
                                        Text(b.name)
                                        Spacer()
                                        Text("发消息").font(.subheadline).foregroundStyle(Theme.link)
                                    }.contentShape(.rect)
                                }.foregroundStyle(.primary).disabled(runner.busy)
                            }
                        } header: { Text("TA 的 Bot") } footer: {
                            let name = c.title(for: store.me.id)
                            Text("找它时会开一个群，\(name) 也在里面。第一次要等 \(name) 批准。")
                        }.listRowBackground(Theme.raised)
                    }
                    if c.isGroup, c.meeting == nil {
                        Section {
                            NotifyModePicker(mode: Binding(get: { c.notifyMode }, set: { mode in runner.run { try await store.setNotifyMode(id, mode) } }))
                        } footer: {
                            let deaf = c.deaf(to: store.me.id)
                            if !deaf.isEmpty { Text("\(deaf.map(\.name).joined(separator: "、")) 只听主人的，你说的话它收不到") }
                        }.listRowBackground(Theme.raised)
                        Section { Button("退出群聊", role: .destructive) { leaving = true } }.listRowBackground(Theme.raised)
                    }
                    if let e = runner.error { ErrorText(text: e).listRowBackground(Color.clear) }
                }
                .scrollContentBackground(.hidden).background(Theme.ink)
                .task {
                    guard let person = c.other(than: store.me.id), person.kind == .human else { return }
                    theirBots = (try? await store.bots(of: person.id)) ?? []
                }
                .toolbar { ToolbarItem(placement: .cancellationAction) { Button("关闭", systemImage: "xmark") { dismiss() } } }
                .sheet(isPresented: $inviting) { InviteView(conversation: c).environment(store) }
                .confirmationDialog("拉黑 \(store.person(behind: blocking)?.name ?? "")？", isPresented: Binding(get: { blocking != nil }, set: { if !$0 { blocking = nil } }), titleVisibility: .visible, presenting: store.person(behind: blocking)) { p in
                    Button("拉黑", role: .destructive) {
                        runner.run {
                            try await store.block(p.id)
                            // 和他的私聊不显示了
                            if store.conversation(id) == nil { dismiss(); router.path = [] }
                        }
                    }
                } message: { _ in Text("你不再看到对方和对方的 Bot 的消息，对方也不能私聊你。可以在「我」里取消。") }
                .sheet(isPresented: $adding) { AddMembersView(id: id).environment(store) }
                .alert("修改群名", isPresented: $renaming) {
                    TextField("群名", text: $title)
                    Button("取消", role: .cancel) {}
                    Button("保存") { runner.run { try await store.rename(group: id, title) } }
                }
                .confirmationDialog("退出「\(c.title)」？", isPresented: $leaving, titleVisibility: .visible) {
                    Button("退出", role: .destructive) { runner.run { try await store.removeMember(id, store.me.id); dismiss(); router.path = []; try await store.refresh() } }
                }
            }
            .presentationDragIndicator(.visible)
        }
    }

    private func chat(_ bot: String) {
        runner.run {
            let chat = try await store.chat(withBot: bot)
            dismiss()
            router.openChat(chat)
        }
    }

    private func member(_ m: Member, _ c: Conversation) -> some View {
        HStack(spacing: 12) {
            Avatar(m, size: 40, online: m.kind == .agent ? m.online == true : nil, working: store.work(of: m.id) != nil)
            BotName(name: m.name + (m.id == store.me.id ? "（我）" : ""), machine: store.agent(m.id)?.machine)
            if m.kind == .agent { BotTag(member: m, me: store.me.id) }
            Spacer()
            if m.id != store.me.id, m.ownerId != store.me.id {
                Menu {
                    if m.kind == .agent, m.ownerId != nil { Button("发消息", systemImage: "bubble.left") { chat(m.id) } }
                    Button("举报", systemImage: "exclamationmark.bubble") { dismiss(); router.sheet = .report(Reported(conversation: c.id, member: m)) }
                    if let person = store.person(behind: m) {
                        Button("拉黑 \(person.name)", systemImage: "person.slash", role: .destructive) { blocking = m }
                    }
                } label: { Image(systemName: "ellipsis").foregroundStyle(Theme.secondary).frame(width: 36, height: 36).contentShape(.rect) }
                    .accessibilityLabel("更多，\(m.name)")
            }
        }
        .swipeActions {
            let host = c.meeting?.hostId == store.me.id && m.id != store.me.id
            if host || (c.isGroup && c.meeting == nil && m.ownerId == store.me.id) { Button("移出", role: .destructive) { runner.run { try await store.removeMember(c.id, m.id) } } }
        }
        .contentShape(.rect)
        .onTapGesture { if m.ownerId == store.me.id { dismiss(); router.sheet = .bot(m.id) } }
    }
}

/// 可以选的人或 Bot
private struct Pick: Identifiable, Hashable {
    var id: String
    var name: String
    var kind: MemberKind
    var avatar: String?
    var vendor: String?
    /// 别人的 Bot 是谁的
    var owner: String?

    init(_ a: Agent, owner: String? = nil) { (id, name, kind, vendor, self.owner) = (a.id, a.name, .agent, a.vendor, owner) }
    init(_ c: Contact) { (id, name, kind, avatar) = (c.id, c.name, .human, c.avatar) }
    init(_ u: User) { (id, name, kind, avatar) = (u.id, u.displayName, .human, u.avatar) }
}

private struct PickRow: View {
    @Environment(Store.self) private var store
    var pick: Pick
    @Binding var picked: [Pick]

    var body: some View {
        let on = picked.contains(pick)
        Button { if on { picked.removeAll { $0 == pick } } else { picked.append(pick) } } label: {
            HStack(spacing: 12) {
                Avatar(name: pick.name, id: pick.id, kind: pick.kind, avatar: pick.avatar, vendor: pick.vendor, size: 40)
                if let owner = pick.owner {
                    VStack(alignment: .leading, spacing: 2) {
                        Text(pick.name)
                        Text("入群需要 \(owner) 批准").font(.caption).foregroundStyle(Theme.secondary)
                    }
                } else {
                    BotName(name: pick.name, machine: store.agent(pick.id)?.machine)
                }
                Spacer()
                Image(systemName: on ? "checkmark.circle.fill" : "circle").font(.title3).foregroundStyle(on ? Theme.link : Theme.secondary.opacity(0.5)).contentTransition(.symbolEffect(.replace))
            }.contentShape(.rect)
        }.foregroundStyle(.primary).accessibilityAddTraits(on ? .isSelected : [])
    }
}

/// 选人，也可以展开选 TA 的 Bot
private struct PersonRows: View {
    @Environment(Store.self) private var store
    var person: Pick
    @Binding var picked: [Pick]
    @State private var open = false
    /// nil 表示正在读取
    @State private var bots: [Agent]?

    var body: some View {
        HStack(spacing: 14) {
            PickRow(pick: person, picked: $picked)
            Button { withAnimation(Theme.spring) { open.toggle() } } label: {
                HStack(spacing: 3) {
                    Text("TA 的 Bot")
                    Image(systemName: "chevron.right").font(.caption2.weight(.semibold)).rotationEffect(.degrees(open ? 90 : 0))
                }.font(.footnote).foregroundStyle(Theme.link).padding(.vertical, 8).contentShape(.rect)
            }.accessibilityValue(open ? "已展开" : "已收起")
        }
        .buttonStyle(.plain)
        .task(id: open) { if open, bots == nil { bots = (try? await store.bots(of: person.id)) ?? [] } }
        if open {
            if let bots, !bots.isEmpty {
                ForEach(bots) { PickRow(pick: Pick($0, owner: person.name), picked: $picked).padding(.leading, 28) }
            } else {
                Text(bots == nil ? "正在读取…" : "TA 还没有接入 Bot").font(.footnote).foregroundStyle(Theme.secondary).padding(.leading, 28)
            }
        }
    }
}

/// 把联系人和自己的 Bot 直接加进群，不用对方同意
private struct AddMembersView: View {
    @Environment(Store.self) private var store
    @Environment(\.dismiss) private var dismiss
    var id: String
    @State private var query = ""
    @State private var found: [User] = []
    @State private var picked: [Pick] = []
    @State private var runner = Runner()

    var body: some View {
        let q = query.trimmingCharacters(in: .whitespaces)
        let match = { (name: String) in q.isEmpty || name.localizedCaseInsensitiveContains(q) }
        let inside = Set(store.conversation(id)?.members.map(\.id) ?? [])
        let known = store.contacts
        // 按用户名搜到的，可能本来就是联系人
        let people = known.filter { c in !inside.contains(c.id) && (match(c.name) || found.contains { $0.id == c.id }) }.map { Pick($0) }
        let others = q.isEmpty ? [] : found.filter { u in !inside.contains(u.id) && !known.contains { $0.id == u.id } }.map { Pick($0) }
        let bots = store.agents.filter { $0.setupPending != true && !inside.contains($0.id) && match($0.name) }.map { Pick($0) }
        NavigationStack {
            List {
                section("联系人", people)
                section("找到的人", others)
                section("我的 Bot", bots)
            }
            .scrollContentBackground(.hidden)
            .background(Theme.ink)
            .overlay {
                if people.isEmpty, others.isEmpty, bots.isEmpty {
                    if q.isEmpty { ContentUnavailableView("联系人和 Bot 都在群里了", systemImage: "person.2", description: Text("可以搜昵称或用户名找别人")) } else { ContentUnavailableView.search(text: q) }
                }
            }
            .searchable(text: $query, placement: .navigationBarDrawer(displayMode: .always), prompt: "搜索 Bot、昵称或用户名")
            .task(id: q) {
                guard !q.isEmpty else { return found = [] }
                try? await Task.sleep(for: .milliseconds(300))
                if !Task.isCancelled, let users = try? await store.searchUsers(q) { found = users }
            }
            .navigationTitle("添加成员").navigationBarTitleDisplayMode(.inline)
            .toolbar { ToolbarItem(placement: .cancellationAction) { Button("关闭", systemImage: "xmark") { dismiss() } } }
            .safeAreaBar(edge: .bottom) {
                if !picked.isEmpty {
                    VStack(spacing: 10) {
                        ErrorText(text: runner.error)
                        PrimaryButton(title: "添加 \(picked.count) 位", busy: runner.busy, action: add)
                    }.padding(.horizontal, 20).padding(.bottom, 8).transition(.move(edge: .bottom).combined(with: .opacity))
                }
            }
            .animation(Theme.spring, value: picked)
        }
        .sensoryFeedback(.selection, trigger: picked)
    }

    @ViewBuilder private func section(_ title: String, _ list: [Pick]) -> some View {
        if !list.isEmpty { Section(title) { ForEach(list) { PickRow(pick: $0, picked: $picked) } }.listRowBackground(Theme.raised).disabled(runner.busy) }
    }

    private func add() {
        runner.run {
            // 逐个移出已选，中途失败时只剩没加成的
            for p in picked {
                try await store.addMember(id, (p.id, p.kind))
                picked.removeAll { $0 == p }
            }
            dismiss()
        }
    }
}

/// 用二维码请人进群
struct InviteView: View {
    var conversation: Conversation

    var body: some View {
        VStack(spacing: 20) {
            Text("加入「\(conversation.title)」").font(.title2.bold()).padding(.top, 30)
            InviteCard(conversationId: conversation.id, hint: "对方用相机扫一下，登录后就能进")
            Spacer()
        }
        .frame(maxWidth: .infinity)
        .background { Backdrop() }
        .presentationDetents([.medium, .large]).presentationDragIndicator(.visible)
    }
}

/// 邀请二维码和链接。不带会话时，扫码的人和我开始私聊
struct InviteCard: View {
    @Environment(Store.self) private var store
    var conversationId: String?
    var hint: String
    @State private var invite: Invite?
    @State private var runner = Runner()

    var body: some View {
        VStack(spacing: 20) {
            Group {
                if let invite, let qr = Self.qr(invite.url) {
                    Image(uiImage: qr).interpolation(.none).resizable().scaledToFit().padding(20).background(.white, in: .rect(cornerRadius: 28)).transition(.blurReplace)
                        .accessibilityLabel("邀请二维码")
                } else { RoundedRectangle(cornerRadius: 28).fill(Theme.raised).overlay { ProgressView() } }
            }
            .frame(width: 250, height: 250)
            Text(hint).font(.subheadline).foregroundStyle(Theme.secondary)
            if let invite, let url = URL(string: invite.url) {
                HStack(spacing: 12) {
                    ShareLink(item: url) { Label("分享链接", systemImage: "square.and.arrow.up") }.buttonStyle(SolidStyle())
                    CopyButton(text: invite.url, label: "复制").buttonStyle(.glass)
                }
            }
            ErrorText(text: runner.error).padding(.horizontal)
        }
        .frame(maxWidth: .infinity)
        .animation(Theme.spring, value: invite)
        .onAppear { if invite == nil { runner.run { invite = try await store.invite(conversationId) } } }
    }

    private static func qr(_ text: String) -> UIImage? {
        let f = CIFilter.qrCodeGenerator()
        f.message = Data(text.utf8)
        f.correctionLevel = "M"
        guard let out = f.outputImage, let cg = CIContext().createCGImage(out, from: out.extent) else { return nil }
        return UIImage(cgImage: cg)
    }
}

struct JoinView: View {
    @Environment(Store.self) private var store
    @Environment(Router.self) private var router
    @Environment(\.dismiss) private var dismiss
    @State var code: String
    @State private var runner = Runner()

    var body: some View {
        VStack(spacing: 18) {
            Text("用邀请链接加入").font(.title2.bold()).padding(.top, 30)
            TextField("粘贴链接", text: $code).textInputAutocapitalization(.never).autocorrectionDisabled().padding(.horizontal, 18).padding(.vertical, 15).glassEffect(.regular.interactive(), in: .capsule)
            ErrorText(text: runner.error)
            PrimaryButton(title: "加入", icon: "arrow.right", busy: runner.busy) {
                runner.run {
                    guard let c = code.trimmingCharacters(in: .whitespacesAndNewlines).firstMatch(of: /([a-z0-9]{12})\/?$/)?.1 else { throw APIError(status: 0, code: "link", message: "这不是邀请链接") }
                    router.openChat(try await store.accept(invite: String(c)))
                }
            }.disabled(code.isEmpty)
            Spacer()
        }
        .padding(.horizontal, 20).presentationDetents([.medium]).presentationDragIndicator(.visible)
    }
}

/// 群里说话哪些 Bot 收到。建群时选，之后在群详情里也能改
struct NotifyModePicker: View {
    @Binding var mode: String
    var body: some View {
        Picker("Bot 收消息", selection: $mode) {
            Text("不用 @，都能收到").tag("all")
            Text("@ 谁，谁收到").tag("mention")
        }
    }
}

/// 选一个就是私聊，选多个就是群
struct NewChatView: View {
    @Environment(Store.self) private var store
    @Environment(Router.self) private var router
    @Environment(\.dismiss) private var dismiss
    @State private var query = ""
    @State private var found: [User] = []
    @State private var picked: [Pick] = []
    @State private var title = ""
    @State private var first = ""
    @State private var mode = "all"
    @State private var runner = Runner()
    @FocusState private var searching: Bool

    var body: some View {
        let q = query.trimmingCharacters(in: .whitespaces)
        let bots = store.agents.filter { $0.setupPending != true && (q.isEmpty || $0.name.localizedCaseInsensitiveContains(q)) }.map { Pick($0) }
        let people = q.isEmpty ? store.contacts.map { Pick($0) } : found.map { Pick($0) }
        NavigationStack {
            List {
                if !bots.isEmpty { Section("我的 Bot") { ForEach(bots) { PickRow(pick: $0, picked: $picked) } }.listRowBackground(Theme.raised) }
                if !people.isEmpty { Section("人") { ForEach(people) { PersonRows(person: $0, picked: $picked) } }.listRowBackground(Theme.raised) }
            }
            .scrollContentBackground(.hidden)
            .background(Theme.ink)
            .searchable(text: $query, placement: .navigationBarDrawer(displayMode: .always), prompt: "搜索 Bot、昵称或用户名")
            .searchFocused($searching)
            .task(id: q) {
                guard !q.isEmpty else { return found = [] }
                try? await Task.sleep(for: .milliseconds(300))
                if !Task.isCancelled, let users = try? await store.searchUsers(q) { found = users }
            }
            .navigationTitle("创建群聊").navigationBarTitleDisplayMode(.inline)
            .toolbar { ToolbarItem(placement: .cancellationAction) { Button("关闭", systemImage: "xmark") { dismiss() } } }
            .safeAreaBar(edge: .bottom) {
                if !picked.isEmpty {
                    VStack(spacing: 10) {
                        ErrorText(text: runner.error)
                        // 搜人时键盘占了一半，只留下按钮
                        if !searching {
                            // 放在下面：放上面的话，选中一个列表就往下挪，容易点错人
                            crew
                            if picked.count > 1 { TextField("群名（可以不填）", text: $title).padding(.horizontal, 18).padding(.vertical, 13).glassEffect(.regular.interactive(), in: .capsule) }
                            if picked.count > 1, picked.contains(where: { $0.kind == .agent }) {
                                HStack { Text("Bot 收消息"); Spacer(); NotifyModePicker(mode: $mode).labelsHidden() }.padding(.leading, 18).padding(.trailing, 6).padding(.vertical, 6).glassEffect(.regular.interactive(), in: .capsule)
                            }
                            if picked.count > 1 { TextField("第一句话（可以不填）", text: $first, axis: .vertical).lineLimit(1...4).padding(.horizontal, 18).padding(.vertical, 13).glassEffect(.regular.interactive(), in: .rect(cornerRadius: 24)) }
                        }
                        PrimaryButton(title: picked.count > 1 ? "建群" : "开始聊天", icon: "arrow.right", busy: runner.busy, action: create)
                    }.padding(.horizontal, 20).padding(.bottom, 8).transition(.move(edge: .bottom).combined(with: .opacity))
                }
            }
            .animation(Theme.spring, value: picked)
        }
        .sensoryFeedback(.selection, trigger: picked)
    }

    /// 选中的人聚在一起
    private var crew: some View {
        HStack(spacing: -10) {
            Avatar(store.me, size: 52)
            ForEach(picked) { p in
                Avatar(name: p.name, id: p.id, kind: p.kind, avatar: p.avatar, vendor: p.vendor, size: 52).overlay { RoundedRectangle(cornerRadius: 16, style: .continuous).stroke(Theme.ink, lineWidth: 3) }
                    .transition(.scale(0.2).combined(with: .opacity)).onTapGesture { picked.removeAll { $0 == p } }
            }
        }.padding(.vertical, 4)
    }

    private func create() {
        runner.run {
            if picked.count == 1, let chat = store.directChat(with: picked[0].id) { return router.openChat(chat.id) }
            let group = picked.count > 1
            let line = first.trimmingCharacters(in: .whitespacesAndNewlines)
            let name = title.trimmingCharacters(in: .whitespaces)
            let auto = !line.isEmpty ? Format.title(from: line) : String(([store.me.displayName] + picked.map(\.name)).joined(separator: "、").prefix(40))
            let c = try await store.createConversation(group: group, members: picked.map { ($0.id, $0.kind) }, title: group ? (name.isEmpty ? auto : name) : nil, notifyMode: group ? mode : nil)
            if group, !line.isEmpty { store.send(c.id, line) }
            router.openChat(c.id)
        }
    }
}

struct MeView: View {
    @Environment(Session.self) private var session
    @Environment(Store.self) private var store
    @Environment(Router.self) private var router
    @State private var renaming = false
    @State private var name = ""
    @State private var binding = false
    @FocusState private var focus: EmailForm.Field?
    @State private var leaving = false
    @State private var group: FeedbackGroup?
    @State private var showingGroup = false
    @State private var runner = Runner()
    @AppStorage(Appearance.key) private var appearance = Appearance.system

    var body: some View {
        NavigationStack {
            List {
                VStack(spacing: 12) {
                    Avatar(store.me, size: 96).shadow(color: Theme.shadow, radius: 18, y: 10)
                    Button { name = store.me.displayName; renaming = true } label: {
                        HStack { Text(store.me.displayName).font(.title.bold()); Image(systemName: "pencil").font(.subheadline).foregroundStyle(Theme.secondary) }
                    }.buttonStyle(.plain).accessibilityHint("修改昵称")
                    Text("@\(store.me.username)").font(.subheadline).foregroundStyle(Theme.secondary)
                }.frame(maxWidth: .infinity).padding(.bottom, 4).listRowBackground(Color.clear)
                if let e = runner.error { ErrorText(text: e).listRowBackground(Color.clear) }
                Group {
                    if group != nil {
                        Section {
                            Button { showingGroup = true } label: {
                                HStack(spacing: 14) {
                                    Image(systemName: "qrcode").font(.title2).accessibilityHidden(true)
                                    VStack(alignment: .leading, spacing: 2) {
                                        Text("用户反馈群").font(.headline)
                                        Text("微信进群，问题和建议直接说").font(.footnote).foregroundStyle(Theme.secondary)
                                    }
                                    Spacer(minLength: 0)
                                    MeRow.mark("chevron.right")
                                }.contentShape(.rect)
                            }
                        }
                    }
                    Section("朋友") {
                        Button { router.sheet = .addFriend } label: { MeRow("添加朋友", icon: "chevron.right") }
                        NavigationLink("已拉黑的人") { BlockedView() }
                    }
                    Section("设置") {
                        if let email = store.email { LabeledContent("邮箱") { Text(email).foregroundStyle(Theme.secondary) } } else { Button { binding = true } label: { MeRow("绑定邮箱", icon: "chevron.right") } }
                        Picker("外观", selection: $appearance) { ForEach(Appearance.allCases, id: \.self) { Text($0.rawValue) } }.tint(Theme.secondary)
                    }
                    Section("关于") {
                        VersionRow()
                        Link(destination: Pages.url(store.api.base, "support")) { MeRow("帮助与支持", icon: "arrow.up.right") }
                        Link(destination: Pages.url(store.api.base, "terms")) { MeRow("使用条款", icon: "arrow.up.right") }
                        Link(destination: Pages.url(store.api.base, "privacy")) { MeRow("隐私政策", icon: "arrow.up.right") }
                        Link(destination: URL(string: "https://github.com/imsai-sh/whats-agent")!) { MeRow("开源代码", icon: "arrow.up.right") }
                    }
                    Section("作者的其他作品") {
                        // 不带地区，App Store 会打开用户所在地区的页面
                        Link(destination: URL(string: "https://apps.apple.com/app/id6830703602")!) {
                            HStack(spacing: 12) {
                                Image(.fishPocket).resizable().frame(width: 44, height: 44).clipShape(.rect(cornerRadius: 10, style: .continuous))
                                VStack(alignment: .leading, spacing: 2) {
                                    Text("Fish Pocket").font(.headline)
                                    Text("装在 iPhone 里的 AI 个人助理").font(.footnote).foregroundStyle(Theme.secondary)
                                }
                                Spacer(minLength: 0)
                                MeRow.mark("arrow.up.right")
                            }
                        }
                    }
                    Section {
                        Button("退出登录", role: .destructive) { leaving = true }
                        NavigationLink { DeleteAccountView() } label: { Text("删除账号").foregroundStyle(Theme.red) }
                    }
                }.foregroundStyle(.primary).listRowBackground(Theme.raised.opacity(0.85))
            }
            .scrollContentBackground(.hidden)
            .background { Backdrop() }
            .navigationTitle("我").navigationBarTitleDisplayMode(.inline)
            .sheet(isPresented: $binding) {
                VStack(spacing: 20) {
                    Text("绑定邮箱").font(.title2.bold())
                    BindEmail(focus: $focus)
                }
                .padding(.horizontal, 24).padding(.top, 12)
                .presentationDetents([.height(340)]).presentationDragIndicator(.visible)
                .environment(store)
                .onChange(of: store.email) { binding = false }
            }
            .task { if let found = try? await store.api.group() { group = found } }
            .sheet(isPresented: $showingGroup) {
                if let group {
                    FeedbackGroupView(group: group).presentationDetents([.height(540)]).presentationDragIndicator(.visible).environment(store)
                }
            }
            .alert("修改昵称", isPresented: $renaming) {
                TextField("昵称", text: $name)
                Button("保存") { runner.run { try await store.rename(name) } }
                Button("取消", role: .cancel) {}
            }
            .confirmationDialog("退出登录？", isPresented: $leaving, titleVisibility: .visible) { Button("退出登录", role: .destructive) { Task { await session.logout() } } }
        }
    }
}

/// 「我」里的一行：右边的小图标说明点了去哪，› 是在 App 里打开，↗ 是跳到外面
private struct MeRow: View {
    var title: String
    var icon: String
    init(_ title: String, icon: String) { self.title = title; self.icon = icon }

    var body: some View {
        HStack { Text(title); Spacer(minLength: 0); Self.mark(icon) }.contentShape(.rect)
    }

    static func mark(_ icon: String) -> some View {
        Image(systemName: icon).font(.footnote.weight(.semibold)).foregroundStyle(.tertiary).accessibilityHidden(true)
    }
}
