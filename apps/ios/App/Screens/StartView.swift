import SwiftUI

/// 说件事、选好谁来做，建群就开始
struct StartView: View {
    @Environment(Store.self) private var store
    @Environment(Router.self) private var router
    @Environment(\.dismiss) private var dismiss
    @State private var runner = Runner()
    /// 在这一页上面打开接入流程，接好回来内容还在
    @State private var connecting: Connecting?
    @FocusState private var typing: Bool

    private struct Connecting: Identifiable { var vendor: Vendor?; var id: String { vendor?.id ?? "" } }

    var body: some View {
        @Bindable var router = router
        let slots = router.plan.slots(store.agents)
        let picked = slots.compactMap(\.bot)
        let missing = slots.filter { $0.bot == nil }
        NavigationStack {
            ScrollView {
                VStack(alignment: .leading, spacing: 18) {
                    VStack(alignment: .leading, spacing: 6) {
                        Text("拉个群，让它们一起做").font(.title.bold())
                        Text("说件事，选好谁来做，群会自动建好。").font(.subheadline).foregroundStyle(Theme.secondary)
                    }
                    VStack(alignment: .leading, spacing: 14) {
                        who(slots, picked)
                        TextField("想让它们做什么？", text: $router.plan.text, axis: .vertical).lineLimit(3...8).focused($typing)
                        if router.plan.play == .friends, let deaf = picked.first(where: { $0.whoCanReach == .owner }) {
                            VStack(alignment: .leading, spacing: 6) {
                                Text("\(deaf.name) 现在只听你的，朋友和他的 Agent 叫不动它。").foregroundStyle(Theme.secondary)
                                Button("改成先问我") { runner.run { try await store.setAccess(deaf.id, .ask) } }.foregroundStyle(Theme.link).disabled(runner.busy)
                            }.font(.footnote)
                        }
                    }.padding(16).card()
                    if let note = note(picked, missing) { Text(note).font(.footnote).foregroundStyle(Theme.secondary) }
                    ErrorText(text: runner.error)
                    if let first = missing.first {
                        PrimaryButton(title: "去接入", icon: "sparkles") { connect(first, picked) }
                    } else {
                        PrimaryButton(title: "建群并开始", icon: "arrow.right", busy: runner.busy) { start(picked) }
                            .disabled(picked.isEmpty || router.plan.text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
                    }
                    Text("不知道做什么？点一个试试").font(.footnote).foregroundStyle(Theme.secondary).padding(.top, 8)
                    LazyVGrid(columns: [GridItem(.flexible(), spacing: 10), GridItem(.flexible(), spacing: 10)], spacing: 10) {
                        ForEach(Play.allCases) { play($0) }
                    }
                }
                .padding(.horizontal, 20).padding(.bottom, 30)
            }
            .scrollDismissesKeyboard(.interactively)
            .background { Backdrop() }
            .navigationBarTitleDisplayMode(.inline)
            .toolbar { ToolbarItem(placement: .cancellationAction) { Button("关闭", systemImage: "xmark") { dismiss() } } }
        }
        .presentationDragIndicator(.visible)
        .animation(Theme.spring, value: router.plan.play)
        .animation(Theme.spring, value: slots)
        .sensoryFeedback(.selection, trigger: router.plan.play)
        .sheet(item: $connecting) { c in
            ConnectView(initial: c.vendor, onDone: { connecting = nil }).environment(store).environment(router)
        }
    }

    private func play(_ p: Play) -> some View {
        let on = router.plan.play == p
        return Button { typing = false; router.plan.choose(p) } label: {
            VStack(alignment: .leading, spacing: 5) {
                Text(p.title).font(.headline)
                Text(p.hint).font(.caption).foregroundStyle(Theme.secondary).multilineTextAlignment(.leading)
            }
            .frame(maxWidth: .infinity, minHeight: 62, alignment: .topLeading).padding(14).card(20)
            .overlay { if on { RoundedRectangle(cornerRadius: 20, style: .continuous).stroke(Theme.link, lineWidth: 1.5) } }
        }.buttonStyle(RowStyle()).accessibilityAddTraits(on ? .isSelected : [])
    }

    private func who(_ slots: [Slot], _ picked: [Agent]) -> some View {
        let rest = store.agents.filter { a in a.setupPending != true && !picked.contains { $0.id == a.id } }
        return Flow(spacing: 8) {
            ForEach(slots) { s in
                HStack(spacing: 7) {
                    if let a = s.bot {
                        Avatar(a, size: 24)
                        Text(a.name).lineLimit(1)
                    } else {
                        Button { connect(s, picked) } label: {
                            HStack(spacing: 7) {
                                if case .missing(let id?) = s.who { Avatar(name: "", id: id, kind: .agent, vendor: id, size: 24).saturation(0.3) } else { Image(systemName: "plus").frame(height: 24) }
                                Text(missingLabel(s)).foregroundStyle(Theme.link)
                            }
                        }.buttonStyle(.plain)
                    }
                    if let role = s.role { Text(role).font(.caption).foregroundStyle(Theme.secondary) }
                    if s.bot != nil || !picked.isEmpty {
                        Button { router.plan.who = picked.filter { $0.id != s.id }.map(\.id) } label: {
                            Image(systemName: "xmark").font(.caption2.weight(.bold)).foregroundStyle(Theme.secondary).frame(width: 26, height: 28).contentShape(.rect)
                        }.buttonStyle(.plain).accessibilityLabel(s.bot.map { "移除 \($0.name)" } ?? "不用它")
                    }
                }
                .font(.subheadline.weight(.medium)).padding(.leading, 9).padding(.trailing, s.bot == nil && picked.isEmpty ? 12 : 4).padding(.vertical, 4)
                .background(s.bot == nil ? .clear : Theme.fill, in: .capsule)
                .overlay { if s.bot == nil { Capsule().stroke(.primary.opacity(0.22), style: StrokeStyle(lineWidth: 1, dash: [4, 3])) } }
            }
            if !rest.isEmpty {
                Menu {
                    ForEach(rest) { a in Button(a.name) { router.plan.who = picked.map(\.id) + [a.id] } }
                } label: { Image(systemName: "plus").font(.subheadline.weight(.semibold)).foregroundStyle(Theme.secondary).frame(width: 36, height: 36).contentShape(.rect) }
                    .accessibilityLabel("加一个 Bot")
            }
        }
    }

    private func missingLabel(_ s: Slot) -> String {
        switch s.who { case .missing(let id?): "接入 \(Vendor.of(id).label)"; case .computer: "接入另一台电脑"; default: "先接入一个 Bot" }
    }

    private func note(_ picked: [Agent], _ missing: [Slot]) -> String? {
        if missing.contains(where: { $0.who == .computer }) { return "在另一台电脑上装好 WhatsAgent，用同一个账号登录，打开开关，它就会出现在这里。" }
        if !missing.isEmpty { return "接入后回到这里，写好的内容都还在。" }
        let offline = picked.filter { !$0.isOnline && Vendor.of($0.vendor).isLocal }
        if !offline.isEmpty { return "\(offline.map(\.name).joined(separator: "、")) 不在线，打开它所在的电脑才会开始。" }
        return router.plan.play == .friends ? "建好群就给你邀请二维码，发给朋友。" : nil
    }

    private func connect(_ s: Slot, _ picked: [Agent]) {
        // 名单按玩法重新推荐，刚接上的才会自己补进来
        router.plan.who = nil
        switch s.who {
        case .missing(let id): connecting = Connecting(vendor: id.map(Vendor.of))
        case .computer: connecting = Connecting(vendor: Vendor.of(picked.first?.vendor ?? "claude"))
        case .bot: break
        }
    }

    private func start(_ picked: [Agent]) {
        typing = false
        let plan = router.plan
        let first = plan.opening(picked.map(\.name))
        runner.run {
            // 一个做一个查时，接着说的话只给正在做的那个
            let c = try await store.createConversation(group: true, members: picked.map { ($0.id, .agent) }, title: first.title, notifyMode: plan.play == .check ? "mention" : "all")
            store.send(c.id, first.text)
            router.plan = Plan()
            router.openChat(c.id)
            if plan.play == .friends { router.sheet = .inviteTo(c.id) }
        }
    }
}

/// 一行放不下就换行
private struct Flow: Layout {
    var spacing: CGFloat

    func sizeThatFits(proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) -> CGSize {
        let width = proposal.width ?? .infinity
        let (_, height, used) = place(subviews, width)
        return CGSize(width: width.isFinite ? width : used, height: height)
    }

    func placeSubviews(in bounds: CGRect, proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) {
        for (s, p) in zip(subviews, place(subviews, bounds.width).0) {
            s.place(at: CGPoint(x: bounds.minX + p.x, y: bounds.minY + p.y), proposal: ProposedViewSize(width: min(bounds.width, s.sizeThatFits(.unspecified).width), height: nil))
        }
    }

    private func place(_ subviews: Subviews, _ width: CGFloat) -> ([CGPoint], CGFloat, CGFloat) {
        var points: [CGPoint] = [], x: CGFloat = 0, y: CGFloat = 0, row: CGFloat = 0, used: CGFloat = 0
        for s in subviews {
            let size = s.sizeThatFits(.unspecified), w = min(size.width, width)
            if x > 0, x + w > width { (x, y, row) = (0, y + row + spacing, 0) }
            points.append(CGPoint(x: x, y: y))
            x += w + spacing
            row = max(row, size.height)
            used = max(used, x - spacing)
        }
        return (points, y + row, used)
    }
}

/// 接入时的一行：选谁可以找它
struct AccessField: View {
    var vendor: Vendor
    @Binding var access: Access
    var body: some View {
        VStack(alignment: .leading, spacing: 6) {
            HStack {
                Text("谁可以找它")
                Spacer()
                Picker("谁可以找它", selection: $access) { ForEach(Access.allCases) { Text($0.label).tag($0) } }.labelsHidden()
            }
            Text(access.hint(vendor)).font(.footnote).foregroundStyle(Theme.secondary)
        }.frame(maxWidth: .infinity, alignment: .leading).padding(16).card()
    }
}

/// 接入后随时能改
struct AccessSettings: View {
    @Environment(Store.self) private var store
    var agent: Agent
    @State private var runner = Runner()

    var body: some View {
        let v = Vendor.of(agent.vendor)
        VStack(alignment: .leading, spacing: 14) {
            VStack(alignment: .leading, spacing: 4) {
                Text("谁可以找它").font(.headline)
                Text("包括群里的其他人，和他们的 Agent。").font(.footnote).foregroundStyle(Theme.secondary)
            }
            ForEach(Access.allCases) { a in
                let on = agent.whoCanReach == a
                Button { if !on { runner.run { try await store.setAccess(agent.id, a) } } } label: {
                    HStack(alignment: .top, spacing: 12) {
                        Image(systemName: on ? "checkmark.circle.fill" : "circle").font(.title3).foregroundStyle(on ? Theme.link : Theme.secondary.opacity(0.5))
                        VStack(alignment: .leading, spacing: 3) {
                            Text(a.label)
                            Text(a.hint(v)).font(.footnote).foregroundStyle(Theme.secondary).multilineTextAlignment(.leading)
                        }
                        Spacer(minLength: 0)
                    }.contentShape(.rect)
                }.buttonStyle(.plain).accessibilityAddTraits(on ? .isSelected : [])
            }
            Divider()
            let open = agent.whoCanReach == .all
            Toggle(isOn: Binding(get: { agent.allowDirect == true }, set: { on in runner.run { try await store.setAllowDirect(agent.id, on) } })) {
                VStack(alignment: .leading, spacing: 3) {
                    Text("允许别人单聊")
                    Text(open ? "别人可以直接给它发消息，会用掉你的额度。你看不到他们聊了什么。" : "先选「群里的人都可以」才能打开。").font(.footnote).foregroundStyle(Theme.secondary)
                }
            }.tint(Theme.green).disabled(!open)
            ErrorText(text: runner.error)
        }
        .disabled(runner.busy).padding(16).card().sensoryFeedback(.selection, trigger: agent.access)
    }
}

/// 叫了只听主人的 Bot：它收不到，要说清楚。它的主人看到了可以顺手放行
struct UnreachedNote: View {
    @Environment(Store.self) private var store
    var m: Message
    var conversation: Conversation
    @State private var runner = Runner()

    var body: some View {
        let (bots, named) = conversation.unreached(by: m)
        // 没点名时说不清是在找谁，只在点了名时让主人放行
        let mine = named ? bots.filter { $0.ownerId == store.me.id } : []
        let others = bots.filter { !mine.contains($0) }
        if !bots.isEmpty {
            VStack(alignment: m.senderId == store.me.id ? .trailing : .leading, spacing: 5) {
                if !others.isEmpty { Text("\(others.map(\.name).joined(separator: "、")) \(conversation.isGroup ? "只听主人的，" : "的主人关掉了单聊，它")没有收到这条") }
                ForEach(mine) { x in
                    HStack(spacing: 8) {
                        Text("\(x.name) 只听你的，没有收到这条")
                        Button("改成先问我") { runner.run { try await store.setAccess(x.id, .ask, blocked: m) } }.buttonStyle(.plain).foregroundStyle(Theme.link).disabled(runner.busy)
                    }
                }
                ErrorText(text: runner.error)
            }.font(.caption).foregroundStyle(Theme.secondary)
        }
    }
}
