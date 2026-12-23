import SwiftUI

/// 通讯录：开场是我的 Bot 绕着我转，往下是入群申请、Bot、联系人和群聊
struct ContactsView: View {
    @Environment(Store.self) private var store
    @Environment(Router.self) private var router
    @State private var query = ""
    @State private var found: [User] = []
    /// 还没聊过的人：先问一句再发起，免得误点
    @State private var stranger: Contact?
    @State private var asking = false
    @State private var runner = Runner()

    var body: some View {
        let q = query.trimmingCharacters(in: .whitespaces)
        let match = { (name: String) in q.isEmpty || name.localizedCaseInsensitiveContains(q) }
        let bots = store.agents.filter { match($0.name) || match(Vendor.of($0.vendor).label) || match($0.machine ?? "") }
        let all = store.contacts
        // 按用户名搜到的，可能本来就是联系人
        let people = all.filter { c in match(c.name) || found.contains { $0.id == c.id } }
        let others = q.isEmpty ? [] : found.filter { u in u.id != store.me.id && !all.contains { $0.id == u.id } }
        let groups = store.conversations.filter { $0.isGroup && $0.meeting == nil && match($0.title) }
        NavigationStack {
            ScrollView {
                LazyVStack(alignment: .leading, spacing: 0) {
                    if q.isEmpty {
                        Orbit().frame(height: 330)
                        if store.loaded, store.agents.isEmpty {
                            PrimaryButton(title: "接入第一个 Bot", icon: "sparkles") { router.sheet = .connect }.frame(width: 240).frame(maxWidth: .infinity).padding(.bottom, 12)
                        }
                        ForEach(store.requests) { RequestCard(request: $0).padding(.horizontal, 20).padding(.bottom, 10) }
                    }
                    section("我的 Bot", bots) { a in
                        Button { router.sheet = .bot(a.id) } label: { BotRow(agent: a) }
                    }
                    section("服务器", store.machines.filter { match($0.name) }) { m in
                        Button { router.sheet = .machine(m.id) } label: { MachineRow(machine: m) }
                    }
                    section("联系人", people) { c in
                        Button { open(c) } label: { PersonRow(id: c.id, name: c.name, avatar: c.avatar, detail: c.sharedGroup.map { "来自「\($0)」" }) }
                    }
                    section("群聊", groups) { c in
                        Button { router.openChat(c.id) } label: {
                            ContactRow(title: c.title, detail: "\(c.members.count) 位成员") { ConversationAvatar(conversation: c, size: 46) }
                        }
                    }
                    section("找到的人", others) { u in
                        Button { open(Contact(id: u.id, name: u.displayName, avatar: u.avatar)) } label: { PersonRow(id: u.id, name: u.displayName, avatar: u.avatar, detail: "@\(u.username)") }
                    }
                }
                .padding(.bottom, 24)
            }
            .scrollDismissesKeyboard(.immediately)
            .background { Backdrop(live: store.running.first.map { Vendor.of($0.sender?.vendor).color }) }
            .overlay { if !q.isEmpty, bots.isEmpty, people.isEmpty, groups.isEmpty, others.isEmpty, !store.machines.contains(where: { match($0.name) }) { ContentUnavailableView.search(text: q) } }
            .refreshable { try? await store.refresh(reload: true) }
            .searchable(text: $query, prompt: "搜索 Bot、联系人、群聊或用户名")
            .task(id: q) {
                guard !q.isEmpty else { return found = [] }
                try? await Task.sleep(for: .milliseconds(300))
                if !Task.isCancelled, let users = try? await store.searchUsers(q) { found = users }
            }
            .navigationTitle("通讯录")
            .toolbar {
                ToolbarItem(placement: .primaryAction) {
                    Button("最近的任务", systemImage: "clock.arrow.circlepath") { router.sheet = .center }
                }
                ToolbarItem(placement: .primaryAction) {
                    Menu("添加", systemImage: "plus") {
                        Button("接入新 Bot", systemImage: "sparkles") { router.sheet = .connect }
                        Button("添加服务器", systemImage: "server.rack") { router.sheet = .addMachine }
                        Button("添加朋友", systemImage: "person.badge.plus") { router.sheet = .addFriend }
                        Button("建群聊", systemImage: "person.3") { router.sheet = .newChat }
                    }
                }
            }
            .alert("和「\(stranger?.name ?? "")」聊天？", isPresented: $asking, presenting: stranger) { c in
                Button("取消", role: .cancel) {}
                Button("发起聊天") {
                    runner.run { router.openChat(try await store.createConversation(group: false, members: [(c.id, .human)], title: nil).id) }
                }
            } message: { _ in Text("你们还没有聊过") }
            .alert("没能发起聊天", isPresented: Binding(get: { runner.error != nil }, set: { if !$0 { runner.error = nil } })) {} message: { Text(runner.error ?? "") }
        }
    }

    @ViewBuilder private func section<T: Identifiable, Row: View>(_ title: String, _ list: [T], @ViewBuilder row: @escaping (T) -> Row) -> some View {
        if !list.isEmpty {
            HStack(spacing: 6) {
                Text(title).fontWeight(.semibold)
                Text("\(list.count)").monospacedDigit().opacity(0.6)
            }
            .font(.subheadline).foregroundStyle(Theme.secondary)
            .padding(.horizontal, 20).padding(.top, 18).padding(.bottom, 4)
            .accessibilityElement(children: .combine).accessibilityAddTraits(.isHeader)
            ForEach(list) { row($0).buttonStyle(RowStyle()) }
        }
    }

    private func open(_ c: Contact) {
        if let chat = store.directChat(with: c.id) { return router.openChat(chat.id) }
        stranger = c
        asking = true
    }
}

/// 通讯录里的一行
private struct ContactRow<Icon: View, Detail: View, Trailing: View>: View {
    var title: String
    @ViewBuilder var icon: Icon
    @ViewBuilder var detail: Detail
    @ViewBuilder var trailing: Trailing

    var body: some View {
        HStack(spacing: 14) {
            icon
            VStack(alignment: .leading, spacing: 3) {
                Text(title).font(.headline)
                detail.font(.subheadline)
            }.lineLimit(1)
            Spacer(minLength: 0)
            trailing
        }
        .padding(.horizontal, 20).padding(.vertical, 9)
        .contentShape(.rect)
    }
}

extension ContactRow where Detail == Text?, Trailing == EmptyView {
    init(title: String, detail: String?, @ViewBuilder icon: () -> Icon) {
        self.init(title: title, icon: icon, detail: { detail.map { Text($0).foregroundStyle(Theme.secondary) } }, trailing: { EmptyView() })
    }
}

private struct PersonRow: View {
    var id: String
    var name: String
    var avatar: String?
    var detail: String?
    var body: some View { ContactRow(title: name, detail: detail) { Avatar(name: name, id: id, avatar: avatar, size: 46) } }
}

/// 加朋友：搜对方的昵称或用户名，或者让对方扫我的码
struct AddFriendView: View {
    @Environment(Store.self) private var store
    @Environment(Router.self) private var router
    @Environment(\.dismiss) private var dismiss
    @State private var query = ""
    /// nil 是还没搜完
    @State private var found: [User]?
    @State private var runner = Runner()

    var body: some View {
        let q = String(query.trimmingCharacters(in: .whitespaces).trimmingPrefix("@"))
        NavigationStack {
            ScrollView {
                if q.isEmpty {
                    VStack(spacing: 24) {
                        InviteCard(hint: "对方用相机扫一下，登录后就能和你聊天")
                        HStack(spacing: 4) {
                            Text("朋友也可以搜你的用户名 @\(store.me.username)")
                            CopyButton(text: store.me.username).accessibilityLabel("复制用户名")
                        }.font(.footnote).foregroundStyle(Theme.secondary)
                    }.padding(.top, 20).padding(.horizontal, 20)
                } else {
                    LazyVStack(spacing: 0) {
                        ErrorText(text: runner.error).padding(.horizontal, 20)
                        ForEach(found ?? []) { u in
                            Button { chat(u) } label: {
                                ContactRow(title: u.displayName) { Avatar(name: u.displayName, id: u.id, avatar: u.avatar, size: 46) } detail: {
                                    Text("@\(u.username)").foregroundStyle(Theme.secondary)
                                } trailing: {
                                    Text("聊天").font(.subheadline.weight(.semibold)).padding(.horizontal, 14).padding(.vertical, 7).background(Theme.fill, in: .capsule)
                                }
                            }.buttonStyle(RowStyle())
                        }
                    }.padding(.top, 8).disabled(runner.busy)
                }
            }
            .scrollDismissesKeyboard(.immediately)
            .background { Backdrop() }
            .overlay {
                if !q.isEmpty, runner.error == nil {
                    if found == nil { ProgressView() } else if found?.isEmpty == true { ContentUnavailableView("没有找到「\(q)」", systemImage: "magnifyingglass", description: Text("核对一下用户名，或者把你的二维码发给对方")) }
                }
            }
            .searchable(text: $query, placement: .navigationBarDrawer(displayMode: .always), prompt: "搜对方的昵称或用户名")
            .textInputAutocapitalization(.never).autocorrectionDisabled()
            .task(id: q) {
                (found, runner.error) = (nil, nil)
                guard !q.isEmpty else { return }
                try? await Task.sleep(for: .milliseconds(300))
                guard !Task.isCancelled else { return }
                do { found = try await store.searchUsers(q) } catch { if !Task.isCancelled { runner.error = error.localizedDescription } }
            }
            .navigationTitle("添加朋友").navigationBarTitleDisplayMode(.inline)
            .toolbar { ToolbarItem(placement: .cancellationAction) { Button("关闭", systemImage: "xmark") { dismiss() } } }
        }
    }

    private func chat(_ u: User) {
        if let chat = store.directChat(with: u.id) { return router.openChat(chat.id) }
        runner.run { router.openChat(try await store.createConversation(group: false, members: [(u.id, .human)]).id) }
    }
}

/// 我在中间，Bot 绕着我转。左右拨动可以转起来；正在干活的会有一束光连到我
private struct Orbit: View {
    @Environment(Store.self) private var store
    @State private var spin = 0.0
    @State private var held: Double?

    var body: some View {
        GeometryReader { geo in
            Ring(spin: spin, agents: store.agents, size: geo.size)
                .contentShape(.rect)
                .gesture(DragGesture(minimumDistance: 12).onChanged { v in
                    let start = held ?? spin
                    held = start
                    spin = start - v.translation.width / geo.size.width * 2.6
                }.onEnded { v in
                    let start = held ?? spin
                    held = nil
                    withAnimation(.easeOut(duration: 1.6)) { spin = start - v.predictedEndTranslation.width / geo.size.width * 2.6 }
                })
        }
        .sensoryFeedback(.selection, trigger: Int((spin / (2 * .pi) * Double(max(store.agents.count, 1))).rounded()))
    }
}

private struct Ring: View, Animatable {
    var spin: Double
    var agents: [Agent]
    var size: CGSize
    @Environment(Store.self) private var store
    @Environment(Router.self) private var router
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    nonisolated var animatableData: Double {
        get { spin }
        set { spin = newValue }
    }

    var body: some View {
        let center = CGPoint(x: size.width / 2, y: size.height * 0.46)
        let rx = size.width * 0.4, ry = size.height * 0.3
        TimelineView(.animation(minimumInterval: 1 / 60, paused: reduceMotion)) { time in
            let now = time.date.timeIntervalSinceReferenceDate
            ZStack {
                Canvas { g, _ in
                    for (k, o) in [(1.0, 0.2), (0.66, 0.1), (1.32, 0.07)] {
                        g.stroke(Path(ellipseIn: CGRect(x: center.x - rx * k, y: center.y - ry * k, width: rx * k * 2, height: ry * k * 2)), with: .color(.primary.opacity(o)), lineWidth: 1)
                    }
                    for (i, a) in agents.enumerated() where store.work(of: a.id) != nil {
                        let p = point(i, now, center, rx, ry).0
                        var line = Path()
                        line.move(to: p)
                        line.addQuadCurve(to: center, control: CGPoint(x: (p.x + center.x) / 2, y: min(p.y, center.y) - 40))
                        let c = Vendor.of(a.vendor).color
                        g.stroke(line, with: .color(c.opacity(0.25)), lineWidth: 1)
                        g.stroke(line, with: .color(c), style: StrokeStyle(lineWidth: 2, lineCap: .round, dash: [1, 18], dashPhase: -now.truncatingRemainder(dividingBy: 100) * 36))
                    }
                }
                Avatar(store.me, size: 76)
                    .shadow(color: Theme.shadow, radius: 18, y: 10)
                    .position(center).zIndex(0.5)
                ForEach(Array(agents.enumerated()), id: \.element.id) { i, a in
                    let (p, depth) = point(i, now, center, rx, ry)
                    Button { router.sheet = .bot(a.id) } label: {
                        VStack(spacing: 7) {
                            Avatar(a, size: 58, showOnline: true, working: store.work(of: a.id) != nil)
                                .saturation(a.isOnline ? 1 : 0.25)
                                .shadow(color: Theme.shadow, radius: 18, y: 10)
                            Text(a.name).font(.caption.weight(.medium)).lineLimit(1).fixedSize().opacity(depth)
                        }
                    }
                    .buttonStyle(.plain)
                    .scaleEffect(0.62 + depth * 0.5)
                    .opacity(0.5 + depth * 0.5)
                    .position(x: p.x, y: p.y + 10)
                    .zIndex(depth)
                }
            }
        }
    }

    /// 在轨道上的位置，和离人有多近（0 最远，1 最近）
    private func point(_ i: Int, _ now: Double, _ c: CGPoint, _ rx: Double, _ ry: Double) -> (CGPoint, Double) {
        let drift = reduceMotion ? 0 : now.truncatingRemainder(dividingBy: 10_000) * 0.07
        let a = .pi / 2 + Double(i) / Double(max(agents.count, 1)) * 2 * .pi + spin + drift
        return (CGPoint(x: c.x + cos(a) * rx, y: c.y + sin(a) * ry), (sin(a) + 1) / 2)
    }
}

private struct BotRow: View {
    @Environment(Store.self) private var store
    var agent: Agent

    /// 没改过名字的就不重复写产品名
    private var subtitle: String {
        let label = Vendor.of(agent.vendor).label
        return [agent.name.localizedCaseInsensitiveContains(label) ? nil : label, agent.isOnline ? "在线" : "离线"].compactMap(\.self).joined(separator: " · ")
    }

    var body: some View {
        let work = store.work(of: agent.id)
        let color = Vendor.of(agent.vendor).color
        ContactRow(title: agent.name) {
            Avatar(agent, size: 46, showOnline: true)
        } detail: {
            if let work {
                Text(work.steps.last?.label ?? work.title).foregroundStyle(color).shimmer()
            } else {
                HStack(spacing: 6) {
                    if let machine = agent.machine { MachineTag(name: machine) }
                    Text(agent.setupPending == true ? "还差一步，点开完成接入" : subtitle)
                        .foregroundStyle(agent.setupPending == true ? Theme.amber : Theme.secondary)
                        .layoutPriority(1)
                }
            }
        } trailing: {
            if let work { ProgressRing(card: work, color: color).frame(width: 26, height: 26) }
        }
    }
}

private struct MachineRow: View {
    @Environment(Store.self) private var store
    var machine: Machine

    var body: some View {
        let on = machine.rows(store.agents).count { $0.connected && $0.bot?.enabled != false }
        ContactRow(title: machine.name, detail: machine.online ? (on == 0 ? "在线 · 还没启用 Agent" : "在线 · \(on) 个 Agent") : "离线") { MachineIcon(size: 46) }
    }
}

/// 别人想把我的 Bot 拉进群
struct RequestCard: View {
    @Environment(Store.self) private var store
    var request: JoinRequest
    @State private var runner = Runner()

    var body: some View {
        VStack(alignment: .leading, spacing: 14) {
            Label("入群申请", systemImage: "person.2.badge.plus").font(.caption.weight(.semibold)).foregroundStyle(Theme.amber)
            Text("\(request.requestedByName) 想把「\(request.agentName)」拉进「\(request.conversationTitle)」").font(.headline)
            HStack {
                Button("同意") { runner.run { try await store.decide(request, approve: true) } }.buttonStyle(SolidStyle())
                Button("拒绝") { runner.run { try await store.decide(request, approve: false) } }.buttonStyle(.glass)
            }.disabled(runner.busy)
            ErrorText(text: runner.error)
        }
        .padding(18).frame(maxWidth: .infinity, alignment: .leading)
        .card(22)
    }
}
