import SwiftUI

struct MainView: View {
    @Environment(Store.self) private var store
    @Environment(Router.self) private var router
    @Environment(\.scenePhase) private var scene

    var body: some View {
        @Bindable var router = router
        let unread = store.conversations.filter { store.unread($0) > 0 }
        let arrived = router.waiting.flatMap(store.conversation)?.id
        TabView(selection: $router.tab) {
            Tab(value: .chats) { ChatsView() } label: { label("消息", "bubble.left.and.bubble.right", .chats) }
                .badge(unread.count { $0.meeting == nil })
            Tab(value: .meetings) { MeetingsView() } label: { label("会议", "video", .meetings) }
                .badge(unread.count { $0.meeting != nil })
            Tab(value: .contacts) { ContactsView() } label: { label("通讯录", "person.2", .contacts) }
                .badge(store.requests.count + store.agents.count { $0.setupPending == true })
            Tab(value: .me) { MeView() } label: { label("我", "person.crop.circle", .me) }
        }
        .modifier(WorkingBar(shown: !router.inChat))
        .tabBarMinimizeBehavior(.onScrollDown)
        .sheet(item: $router.sheet) { sheet in
            Group {
                switch sheet {
                case .start: StartView()
                case .connect: ConnectView()
                case .newChat: NewChatView()
                case .startMeeting: StartMeetingView()
                case .joinMeeting: JoinMeetingView()
                case .addFriend: AddFriendView()
                case .inviteTo(let id): if let c = store.conversation(id) { InviteView(conversation: c) }
                case .center: CenterView()
                case .bot(let id): BotDetailView(id: id)
                case .addMachine: NavigationStack { AddMachineView().closable() }
                case .machine(let id): MachineView(id: id)
                case .join(let code): JoinView(code: code)
                case .report(let target): ReportView(target: target)
                }
            }
            .environment(store).environment(router)
        }
        .overlay(alignment: .top) { Banner() }
        .onAppear { router.find = { [store] in store.conversation($0) } }
        .onChange(of: arrived, initial: true) { if let arrived { router.openChat(arrived) } }
        .onChange(of: scene) { store.scene(scene) }
        .sensoryFeedback(.warning, trigger: store.pending.first?.id) { _, new in new != nil }
    }

    /// 系统会给标签栏的图标统一套上填充样式，这里改成只有选中的才填充
    private func label(_ title: String, _ icon: String, _ tab: Router.Tab) -> some View {
        Label(title, systemImage: icon).environment(\.symbolVariants, router.tab == tab ? .fill : .none)
    }
}

private struct WorkingBar: ViewModifier {
    @Environment(Store.self) private var store
    @Environment(Router.self) private var router
    var shown: Bool

    func body(content: Content) -> some View {
        if #available(iOS 26.1, *) {
            // 没事的时候不占地方
            content.tabViewBottomAccessory(isEnabled: shown && !(store.pending.isEmpty && store.running.isEmpty)) { bar }
        } else {
            // 26.0 不能临时收起，会一直留着
            content.tabViewBottomAccessory { bar }
        }
    }

    private var bar: some View {
        NowWorking().environment(store).onTapGesture { router.sheet = .center }
    }
}

/// 有任务在跑、或有事等我批准时，标签栏上方出现的一条。像音乐的播放条
private struct NowWorking: View {
    @Environment(Store.self) private var store
    @Environment(\.tabViewBottomAccessoryPlacement) private var placement

    var body: some View {
        let pending = store.pending, running = store.running
        HStack(spacing: 12) {
            if let p = pending.first, case .decision(let d)? = p.message.card {
                Image(systemName: "hand.raised.fill").foregroundStyle(Theme.amber).symbolEffect(.bounce, options: .repeat(.periodic(delay: 2)))
                text(pending.count > 1 ? "\(pending.count) 件事等你决定" : "\(p.sender?.name ?? "Bot") 等你决定", d.title)
                chevron
            } else if let r = running.first, case .task(let t)? = r.message.card, let bot = r.sender {
                Avatar(bot, size: 28)
                text(running.count > 1 ? "\(running.count) 个任务进行中" : t.title, t.steps.last?.label ?? "刚开始", live: true)
                ProgressRing(card: t, color: Vendor.of(bot.vendor).color).frame(width: 24, height: 24)
            } else {
                text("没有进行中的任务", "点开看最近的任务")
            }
        }
        .padding(.horizontal, 14)
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .contentShape(.rect)
        .animation(Theme.spring, value: pending.first?.id)
        .animation(Theme.spring, value: running.first?.id)
        .accessibilityElement(children: .combine)
        .accessibilityAddTraits(.isButton)
    }

    private var chevron: some View { Image(systemName: "chevron.up").font(.footnote.weight(.semibold)).foregroundStyle(.secondary) }

    private func text(_ title: String, _ sub: String, live: Bool = false) -> some View {
        VStack(alignment: .leading, spacing: 1) {
            Text(title).font(.subheadline.weight(.semibold)).lineLimit(1)
            if placement != .inline { Text(sub).font(.caption).foregroundStyle(.secondary).lineLimit(1).contentTransition(.numericText()).shimmer(live) }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
    }
}

/// 从灵动岛下方落下来的新消息提示
private struct Banner: View {
    @Environment(Store.self) private var store
    @Environment(Router.self) private var router

    var body: some View {
        if let ref = store.banner {
            Button {
                store.banner = nil
                router.openChat(ref.conversation.id)
            } label: {
                HStack(spacing: 12) {
                    if let s = ref.sender { Avatar(s, size: 38) }
                    VStack(alignment: .leading, spacing: 2) {
                        Text(ref.conversation.isGroup ? "\(ref.sender?.name ?? "") · \(ref.conversation.title)" : ref.sender?.name ?? "").font(.subheadline.weight(.semibold))
                        Text(Store.line(ref.message)).font(.subheadline).foregroundStyle(.secondary)
                    }
                    .lineLimit(1).frame(maxWidth: .infinity, alignment: .leading)
                }
                .padding(12)
                .glassEffect(.regular.interactive(), in: .rect(cornerRadius: 26))
            }
            .buttonStyle(.plain)
            .padding(.horizontal, 12)
            .transition(.move(edge: .top).combined(with: .scale(0.5, anchor: .top)).combined(with: .opacity))
            .gesture(DragGesture(minimumDistance: 8).onEnded { if $0.translation.height < 0 { withAnimation(Theme.spring) { store.banner = nil } } })
            .id(ref.id)
            .task(id: ref.id) {
                try? await Task.sleep(for: .seconds(4))
                if !Task.isCancelled { withAnimation(Theme.spring) { store.banner = nil } }
            }
        }
    }
}

struct ProgressRing: View {
    var card: TaskCard
    var color: Color
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    var body: some View {
        let done = card.steps.isEmpty ? 0.06 : max(0.06, Double(card.doneSteps) / Double(card.steps.count))
        ZStack {
            Circle().stroke(color.opacity(0.2), lineWidth: 3)
            if card.active {
                TimelineView(.animation(minimumInterval: 1 / 40, paused: reduceMotion || card.status == .waiting)) { t in
                    Circle().trim(from: 0, to: done * 0.92)
                        .stroke(color, style: StrokeStyle(lineWidth: 3, lineCap: .round))
                        .rotationEffect(.degrees(t.date.timeIntervalSinceReferenceDate.truncatingRemainder(dividingBy: 1.4) / 1.4 * 360 - 90))
                }
            } else {
                Circle().stroke(color, lineWidth: 3)
                Image(systemName: card.status == .done ? "checkmark" : card.status == .failed ? "xmark" : "stop.fill")
                    .font(.system(size: 11, weight: .heavy)).foregroundStyle(color)
                    .transition(.symbolEffect(.drawOn))
            }
        }
        .animation(Theme.spring, value: card.doneSteps)
        .animation(Theme.spring, value: card.status)
        .accessibilityHidden(true)
    }
}
