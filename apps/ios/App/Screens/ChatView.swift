import Synchronization
import SwiftUI

struct ChatView: View {
    var id: String
    @Environment(Store.self) private var store
    @Environment(Router.self) private var router
    @Environment(\.dismiss) private var dismiss
    @State private var position = ScrollPosition(edge: .bottom)
    @State private var atBottom = true
    /// 人停在底部，没有往上翻
    @State private var pinned = true
    /// 打开时已有的消息到哪一条。之后来的才有出场动画
    @State private var opened: Int?
    /// 从哪一条开始显示。更早的往上翻到头再接上
    @State private var from: Int?
    /// 输入框有多高。变高变矮时列表跟着让位，见 `Rise`
    @State private var bar: CGFloat = 0
    @State private var tall: CGFloat = 0
    @State private var measured = Measured()
    @State private var atTop = false
    @State private var loadingOlder = false
    @State private var hasOlder = true
    @State private var fresh = 0
    @State private var showInfo = false
    @State private var mention: Member?
    /// 打开会话时的已读位置，用来画「以下为新消息」
    @State private var readAt: Int?

    var body: some View {
        if let c = store.conversation(id) {
            content(c)
        } else if store.loaded {
            ContentUnavailableView("这个会话已经不在了", systemImage: "bubble.left.and.exclamationmark.bubble.right")
        } else {
            ProgressView().frame(maxWidth: .infinity, maxHeight: .infinity)
        }
    }

    private func content(_ c: Conversation) -> some View {
        let list = Message.displayOrder(store.shown(id))
        let sending = store.outgoing[id] ?? []
        let rows = list.map { Row(m: $0) } + sending.map { Row(m: $0.message(in: id, from: store.me.id), outgoing: $0) }
        let cut = start(in: list)
        let working = store.running.first { $0.conversation.id == id }?.sender
        let lastText = rows.last { $0.m.system == nil && $0.m.card == nil }?.id
        let firstNew = readAt.flatMap { r in list.first { $0.seq > r && $0.system == nil && $0.senderId != store.me.id }?.seq }

        // 还没说过话的 Bot，显示开场
        let silent = store.loaded && !rows.contains { $0.m.system == nil } && c.other(than: store.me.id)?.kind == .agent ? c.other(than: store.me.id) : nil

        // 每来一条消息这几项都会变，行里用不到，去掉后没变的行就不用重画
        var room = c
        (room.lastSeq, room.lastAt, room.readSeq) = (0, 0, 0)
        let busy = Set(Set(store.running.map(\.message.senderId)).compactMap { x in list.last { $0.senderId == x }?.id })

        let row = { [room] (i: Int) in
            let r = rows[i]
            return MessageRow(m: r.m, outgoing: r.outgoing, prev: i > 0 ? rows[i - 1].m : nil, conversation: room, showStatus: r.id == lastText, firstNew: r.m.seq == firstNew, working: busy.contains(r.id)) { mention = $0 }
                .equatable()
                .modifier(Arrive(on: r.outgoing != nil || opened.map { r.m.seq > $0 } == true, mine: r.m.senderId == store.me.id))
        }

        return ScrollView {
            // 不用懒加载：它的高度是估的，会让贴底和升起来回跳。只显示最近一段，一样不慢
            VStack(spacing: 0) {
                if cut > 0 || hasOlder, let first = list.first, cut > 0 || first.seq > 1 { ProgressView().padding() }
                ForEach(rows[cut...].enumerated(), id: \.element.id) { i, _ in row(cut + i) }
                Receipt(conversation: c, last: rows.last)
            }
            .padding(.horizontal, 14).padding(.vertical, 10)
            .onGeometryChange(for: CGFloat.self) { [measured] in
                measured.tall = $0.size.height
                return $0.size.height
            } action: { tall = $0 }
            .modifier(Rise(on: opened != nil && pinned, height: tall + bar, from: from, measured: measured))
        }
        .defaultScrollAnchor(.bottom)
        .scrollPosition($position)
        .scrollDismissesKeyboard(.interactively)
        .simultaneousGesture(hideKeyboard)
        .onScrollGeometryChange(for: Bool.self) { $0.contentSize.height - $0.visibleRect.maxY < 90 } action: { _, now in
            atBottom = now
            if now { fresh = 0 }
        }
        // 只要人没往上翻，就一直贴着底部。内容变长时立刻贴住，升上来的过程由 Rise 来画；剩下的只有键盘，跟着它一起动
        .onScrollGeometryChange(for: [CGFloat].self) { [$0.contentSize.height, $0.containerSize.height, $0.contentInsets.bottom] } action: { old, new in
            let keyboard = measured.keyboard(from: old, to: new) && opened != nil
            guard pinned else { return }
            withAnimation(keyboard ? Theme.spring : nil) { position.scrollTo(edge: .bottom) }
        }
        // 不满一屏时，系统靠加大顶部边距把内容压在底下。App 在后台时它不更新这个边距，回来才一次补上，会把列表多推上去一截
        .onScrollGeometryChange(for: CGFloat.self) { $0.contentInsets.top } action: { _, _ in
            if pinned, UIApplication.shared.applicationState != .active { position.scrollTo(edge: .bottom) }
        }
        // 露出顶上的转圈就去接更早的
        .onScrollGeometryChange(for: Bool.self) { $0.contentOffset.y + $0.contentInsets.top < 40 } action: { _, now in
            atTop = now
            if now, !pinned { older() }
        }
        .onScrollPhaseChange { _, phase in
            if phase == .interacting { pinned = false } else if phase == .idle {
                pinned = atBottom || pinned
                if atTop, !pinned { older() }
            }
        }
        .task(id: store.messages[id] != nil) {
            guard store.messages[id] != nil, opened == nil else { return }
            try? await Task.sleep(for: .milliseconds(500))
            guard !Task.isCancelled else { return }
            let now = store.messages[id] ?? []
            from = Self.recent(Message.displayOrder(now))
            opened = now.last?.seq ?? 0
        }
        .task(id: rows.count) {
            // 开着的时间长了会越攒越多，停在底部又没有动静时，把上面的收起来
            guard opened != nil, rows.count - cut > 120 else { return }
            try? await Task.sleep(for: .seconds(2))
            guard !Task.isCancelled, pinned, let last = list.last?.seq else { return }
            (from, opened) = (Self.recent(list), last)
        }
        .onChange(of: list.last?.seq) { old, new in
            guard let old, let new, new > old, !pinned else { return }
            fresh += list.count { $0.seq > old && $0.system == nil && $0.senderId != store.me.id }
        }
        .onChange(of: sending.count) { old, new in
            guard new > old, !pinned else { return }
            // 翻在上面时直接回到底部，中间那么多消息没必要滚一遍
            pinned = true
            position.scrollTo(edge: .bottom)
        }
        .overlay {
            ZStack {
                if let bot = silent { Opening(bot: bot) { store.send(id, $0) }.simultaneousGesture(hideKeyboard).transition(.scale(0.9).combined(with: .opacity)) }
            }
            .animation(Theme.rise, value: silent == nil)
        }
        .overlay(alignment: .bottomTrailing) { downButton }
        .safeAreaBar(edge: .top) { if let m = c.meeting { MeetingBar(conversation: c, meeting: m) } }
        .safeAreaBar(edge: .bottom) {
            if c.meeting?.endedAt != nil { Text("会议已结束，不能再发言").font(.subheadline).foregroundStyle(Theme.secondary).padding() } else { Composer(conversation: c, mention: $mention)
                .onGeometryChange(for: CGFloat.self) { [measured] in
                    measured.bar = $0.size.height
                    return $0.size.height
                } action: { bar = $0 } }
        }
        .background {
            Backdrop(live: working.map { Vendor.of($0.vendor).color }).animation(Theme.soft, value: working?.id)
        }
        .navigationBarTitleDisplayMode(.inline)
        .toolbar {
            ToolbarItem(placement: .principal) { Button { showInfo = true } label: { ChatTitle(conversation: c) }.buttonStyle(.plain) }
            ToolbarItem(placement: .primaryAction) { Button("聊天详情", systemImage: "ellipsis") { showInfo = true } }
        }
        .toolbarVisibility(.hidden, for: .tabBar)
        .sheet(isPresented: $showInfo) { ChatInfoView(id: id).environment(store).environment(router) }
        .onAppear {
            if store.unread(c) > 0 { readAt = c.readSeq }
            store.viewing = id
            store.markRead(id)
        }
        .onDisappear { if store.viewing == id { store.viewing = nil } }
        .sensoryFeedback(trigger: list.last?.id) { _, _ in list.last?.senderId == store.me.id ? nil : .impact(weight: .light) }
    }

    /// 点输入框以外的地方就收起键盘。和按钮、链接同时生效，不会抢走它们的点击。
    /// 要用系统的方式收，改 `FocusState` 的话输入框会直接跳下去，不跟着键盘走
    private var hideKeyboard: some Gesture {
        TapGesture().onEnded { UIApplication.shared.sendAction(#selector(UIResponder.resignFirstResponder), to: nil, from: nil, for: nil) }
    }

    private static let page = 50
    private static func place(_ m: Message) -> Int { m.body?.task?.seq ?? m.seq }
    /// 最近一段从哪一条开始
    private static func recent(_ list: [Message]) -> Int { list.suffix(page).first.map(place) ?? 0 }
    private func start(in list: [Message]) -> Int {
        let from = from ?? Self.recent(list)
        return list.firstIndex { Self.place($0) >= from } ?? list.count
    }

    @ViewBuilder private var downButton: some View {
        if !atBottom {
            Button(action: toBottom) {
                HStack(spacing: 6) {
                    Image(systemName: "chevron.down")
                    if fresh > 0 { Text("\(fresh) 条新消息").contentTransition(.numericText()) }
                }
                .font(.subheadline.weight(.semibold)).frame(minWidth: 24, minHeight: 28)
            }
            .buttonStyle(.glass).padding(14)
            .transition(.scale.combined(with: .opacity))
            .accessibilityLabel("回到底部")
        }
    }

    private func toBottom() {
        pinned = true
        withAnimation(Theme.spring) { position.scrollTo(edge: .bottom) }
    }

    private func older() {
        let list = Message.displayOrder(store.shown(id))
        let cut = start(in: list)
        guard !loadingOlder, opened != nil, cut < list.count, cut > 0 || hasOlder else { return }
        loadingOlder = true
        let anchor = list[cut]
        Task {
            // 本地还有就先用本地的
            if cut == 0 { hasOlder = (try? await store.loadOlder(id)) ?? true }
            let list = Message.displayOrder(store.shown(id))
            let at = list.firstIndex { $0.id == anchor.id } ?? 0
            if at > 0 {
                from = Self.place(list[max(0, at - Self.page)])
                position.scrollTo(id: anchor.id, anchor: .top)
            }
            loadingOlder = false
        }
    }
}

/// 列表里的一行。正在发送的和发成功后的是同一行
private struct Row: Identifiable {
    var m: Message
    var outgoing: Outgoing?
    var id: String { m.id }
}

/// 排版时量到的真实高度。回调之间谁先谁后说不准，直接读这里才是最新的
nonisolated private final class Measured: Sendable {
    private struct Heights { var tall: CGFloat = 0, bar: CGFloat = 0, seen: CGFloat = 0, keyboard = false }
    private let value = Mutex(Heights())
    var tall: CGFloat {
        get { value.withLock { $0.tall } }
        set { value.withLock { $0.tall = newValue } }
    }
    var bar: CGFloat {
        get { value.withLock { $0.bar } }
        set { value.withLock { $0.bar = newValue } }
    }
    var height: CGFloat { value.withLock { $0.tall + $0.bar } }
    /// 这次变化是不是键盘弹出或收起。参数依次是内容高、可见高、底部边距
    func keyboard(from old: [CGFloat], to new: [CGFloat]) -> Bool {
        value.withLock { v in
            let grown = new[1] - old[1]
            if grown != 0 {
                // 可见的地方正好变了输入框变的那么多，就是输入框变高变矮
                v.keyboard = abs(v.seen - v.bar - grown) > 1
                v.seen = v.bar
            } else if new[0] != old[0] {
                return false
            }
            // 底部边距总是晚一步才变，算在前一次里
            return v.keyboard
        }
    }
}

/**
 停在底部时，新消息从输入框那里升上来，上面的一起让位。
 布局一步到位，只是先画低一截（正好是多出来的高度），再升回原位：滚动位置不参与动画，就不会来回跳。
 多行消息发出时输入框同时变矮，两边的变化要合在一起算，否则列表会先掉下去再升上来。
 */
private struct Rise: ViewModifier {
    var on: Bool
    /// 消息加输入框
    var height: CGFloat
    /// 从哪一条开始显示。换了起点，高度就不能和之前的比
    var from: Int?
    var measured: Measured
    /// 画面上已经升到的高度
    @State private var shown: CGFloat?
    @State private var since: Int?
    @Environment(\.accessibilityReduceMotion) private var still

    func body(content: Content) -> some View {
        content
            .modifier(Lift(shown: shown ?? 0, on: on && !still && shown != nil && since == from, height: height, measured: measured))
            .onChange(of: height, initial: true) { catchUp() }
            .onChange(of: from) { catchUp() }
    }

    private func catchUp() {
        withAnimation(on && !still && shown != nil && since == from ? Theme.rise : nil) { shown = height }
        since = from
    }

    /// `shown` 逐帧推进，所以升到一半又变长时会接着当前位置走
    private struct Lift: ViewModifier, Animatable {
        var shown: CGFloat
        var on: Bool
        var height: CGFloat
        var measured: Measured
        var animatableData: CGFloat {
            get { shown }
            set { shown = newValue }
        }

        func body(content: Content) -> some View {
            // 位移已经是逐帧算好的，不能再套动画
            content.transaction { $0.animation = nil } body: {
                $0.visualEffect { [shown, on, height, measured] v, _ in
                    // 高度刚变的那一刻，传进来的还是旧的，以量到的为准
                    let now = measured.height > 0 ? measured.height : height
                    // 手机忙不过来时会越落越远，封个顶，再忙也看得见字
                    return v.offset(y: on ? min(480, max(-480, now - shown)) : 0)
                }
            }
        }
    }
}

/// 新来的一行。自己发的第一帧就完整可见，只是略小；别人的淡入
private struct Arrive: ViewModifier {
    var on: Bool
    var mine: Bool
    @State private var landed = false
    @Environment(\.accessibilityReduceMotion) private var still

    func body(content: Content) -> some View {
        let waiting = on && !landed
        content
            .scaleEffect(waiting && !still ? 0.92 : 1, anchor: mine ? .bottomTrailing : .bottomLeading)
            .opacity(waiting && !mine ? 0 : 1)
            .task(id: on) {
                guard on, !landed else { return }
                // 等这一行排好了再动，不然开头几帧就没了
                await Task.yield()
                withAnimation(Theme.rise) { landed = true }
            }
    }
}

/// 还没说过话时的开场：点一句就能开始
private struct Opening: View {
    @Environment(Store.self) private var store
    var bot: Member
    var say: (String) -> Void
    @State private var shown = false

    var body: some View {
        let v = Vendor.of(bot.vendor)
        ScrollView {
            VStack(spacing: 18) {
                Avatar(bot, size: 92, working: shown && bot.online == true).shadow(color: Theme.shadow, radius: 18, y: 10).scaleEffect(shown ? 1 : 0.6)
                VStack(spacing: 6) {
                    Text(bot.name).font(.title2.bold())
                    if let machine = store.agent(bot.id)?.machine { MachineTag(name: machine) }
                    if bot.owner(besides: store.me.id) != nil { BotTag(member: bot, me: store.me.id) }
                    Text(bot.online == true ? "在线，随时可以开始" : "现在离线，上线后会处理你的消息").font(.subheadline).foregroundStyle(Theme.secondary)
                    if let owner = bot.owner(besides: store.me.id) {
                        Text("\(owner) 看不到你们的聊天，但 Bot 自己会记得，不要说私密的事。").font(.footnote).foregroundStyle(Theme.secondary).multilineTextAlignment(.center).padding(.horizontal, 40)
                    }
                }
                VStack(spacing: 10) {
                    ForEach(Array(Self.ideas(v).enumerated()), id: \.element) { i, line in
                        Button { say(line) } label: { Text(line).font(.subheadline.weight(.medium)).padding(.horizontal, 18).padding(.vertical, 12).contentShape(.capsule) }
                            .buttonStyle(.plain).glassEffect(.regular.interactive(), in: .capsule)
                            .opacity(shown ? 1 : 0).offset(y: shown ? 0 : 20)
                            .animation(Theme.spring.delay(0.12 + Double(i) * 0.07), value: shown)
                    }
                }.padding(.top, 8)
            }
            .frame(maxWidth: .infinity).padding(.vertical, 30)
        }
        .defaultScrollAnchor(.center).scrollBounceBehavior(.basedOnSize).scrollDismissesKeyboard(.interactively)
        .background(Theme.ink.opacity(0.01))
        .onAppear { withAnimation(Theme.spring) { shown = true } }
    }

    private static func ideas(_ v: Vendor) -> [String] {
        v.isGateway ? ["跑一下测试，有问题就修", "最近改了什么？", "看看项目里还有哪些没做完的"] : ["你能帮我做什么？", "帮我理一下今天要做的事", "查一下今天的 AI 新闻"]
    }
}

private struct ChatTitle: View {
    @Environment(Store.self) private var store
    var conversation: Conversation

    var body: some View {
        let c = conversation
        let work = store.running.first { $0.conversation.id == c.id }
        let waiting = store.pending.contains { $0.conversation.id == c.id }
        VStack(spacing: 1) {
            Text(c.title(for: store.me.id)).font(.headline).lineLimit(1)
            Group {
                if waiting {
                    Text("在等你决定").foregroundStyle(Theme.amber)
                } else if let work, let bot = work.sender {
                    Text(c.isGroup ? "\(bot.name) 正在干活" : "正在干活").foregroundStyle(Vendor.of(bot.vendor).color).shimmer()
                } else {
                    HStack(spacing: 5) {
                        if let machine = store.agent(c.other(than: store.me.id)?.id)?.machine { MachineTag(name: machine) }
                        if let bot = c.other(than: store.me.id), bot.owner(besides: store.me.id) != nil { BotTag(member: bot, me: store.me.id) }
                        Text(subtitle).foregroundStyle(Theme.secondary)
                    }
                }
            }
            .font(.caption).lineLimit(1).contentTransition(.numericText())
        }
        .animation(Theme.spring, value: work?.id)
        .padding(.horizontal, 8)
        .contentShape(.rect)
        .accessibilityElement(children: .combine)
        .accessibilityHint("打开聊天详情")
    }

    private var subtitle: String {
        let c = conversation
        guard let other = c.other(than: store.me.id) else {
            let bots = c.members.filter { $0.kind == .agent }
            return "\(c.members.count) 位成员" + (bots.isEmpty ? "" : " · \(bots.count(where: { $0.online == true }))/\(bots.count) 个 Bot 在线")
        }
        guard other.kind == .agent else { return "" }
        return presence(other, store.agent(other.id))
    }

    private func presence(_ other: Member, _ agent: Agent?) -> String {
        if agent?.isOnline ?? (other.online == true) { return "在线" }
        let v = Vendor.of(other.vendor)
        if v.isLocal { return "离线，电脑开机后自动补收" }
        if v.isGateway { return "离线，重连后自动补收" }
        return agent?.wakeConfigured ?? (other.wakeReady == true) ? "离线，发消息会唤醒它" : "离线"
    }
}

struct MessageRow: View, Equatable {
    @Environment(Store.self) private var store
    @Environment(Router.self) private var router
    var m: Message
    /// 还没发成功时有
    var outgoing: Outgoing?
    var prev: Message?
    var conversation: Conversation
    var showStatus: Bool
    var firstNew: Bool
    /// 它正在干活，而且这是它最后一条消息
    var working: Bool
    var onMention: (Member) -> Void

    static func == (a: Self, b: Self) -> Bool {
        a.m == b.m && a.outgoing == b.outgoing && a.prev == b.prev && a.conversation == b.conversation
            && a.showStatus == b.showStatus && a.firstNew == b.firstNew && a.working == b.working
    }

    var body: some View {
        let mine = m.senderId == store.me.id
        let gap = prev.map { m.placedAt - $0.placedAt > 5 * 60_000 } ?? true
        let grouped = !gap && !firstNew && prev?.system == nil && prev?.senderId == m.senderId
        let sender = conversation.member(m.senderId)
        VStack(spacing: 0) {
            if gap { Text(Format.divider(m.placedAt)).font(.caption).foregroundStyle(Theme.secondary).padding(.top, 18).padding(.bottom, 8) }
            if firstNew {
                HStack { line; Text("以下为新消息").font(.caption).foregroundStyle(Theme.link).fixedSize(); line }.padding(.vertical, 10)
            }
            if let s = m.system {
                Text(Format.system(s, conversation, me: store.me.id))
                    .font(.caption).multilineTextAlignment(.center)
                    .foregroundStyle(s.type == "bot_round_limit" ? Theme.amber : Theme.secondary)
                    .padding(.vertical, 8).padding(.horizontal, 24)
            } else if mine {
                VStack(alignment: .trailing, spacing: 5) {
                    bubble(sender, mine: true).frame(maxWidth: .infinity, alignment: .trailing).padding(.leading, 56)
                    if let id = m.followUpTo, let to = conversation.member(id) { note("接着对 \(to.name) 说") }
                    if outgoing == nil { UnreachedNote(m: m, conversation: conversation) }
                    if showStatus || outgoing != nil { StatusLine(m: m, outgoing: outgoing, conversation: conversation) }
                }
                .padding(.top, grouped ? 4 : 12)
            } else {
                HStack(alignment: .top, spacing: 10) {
                    if conversation.isGroup {
                        Group {
                            if grouped { Color.clear } else if let sender {
                                Button { sender.kind == .agent && sender.ownerId == store.me.id ? router.sheet = .bot(sender.id) : onMention(sender) } label: {
                                    Avatar(sender, size: 34, working: working)
                                }.buttonStyle(.plain)
                            } else { Avatar(name: "?", id: m.senderId, size: 34) }
                        }.frame(width: 34, height: grouped ? 1 : 34)
                    }
                    VStack(alignment: .leading, spacing: 5) {
                        if conversation.isGroup, !grouped {
                            HStack(spacing: 6) {
                                Text(sender?.name ?? "已离开的成员").font(.footnote.weight(.semibold)).foregroundStyle(Theme.secondary)
                                if let sender, sender.kind == .agent { BotTag(member: sender, me: store.me.id) }
                                if let machine = store.agent(m.senderId)?.machine { MachineTag(name: machine) }
                            }
                        }
                        bubble(sender, mine: false)
                        UnreachedNote(m: m, conversation: conversation)
                    }
                    Spacer(minLength: m.card == nil ? 36 : 0)
                }
                .padding(.top, grouped ? 4 : 14)
            }
        }
    }

    private var line: some View { Rectangle().fill(Theme.link.opacity(0.35)).frame(height: 1) }
    private func note(_ s: String) -> some View { Text(s).font(.caption).foregroundStyle(Theme.secondary) }

    private func reportButton(_ sender: Member?) -> some View {
        Button("举报", systemImage: "exclamationmark.bubble", role: .destructive) { router.sheet = .report(Reported(conversation: conversation.id, message: m, member: sender)) }
    }

    @ViewBuilder private func bubble(_ sender: Member?, mine: Bool) -> some View {
        switch m.card {
        case .task(let t): TaskCardView(m: m, card: t, sender: sender)
        case .decision(let d): DecisionCardView(m: m, card: d, sender: sender)
        case nil:
            let text = m.body?.text ?? ""
            VStack(alignment: mine ? .trailing : .leading, spacing: 6) {
                if let outgoing {
                    ForEach(outgoing.files) { f in
                        if let p = f.preview { SentPicture(image: p) } else { FileLabel(name: f.name, note: Format.size(f.data.count), icon: "arrow.up.circle") }
                    }
                }
                ForEach(m.body?.attachments ?? []) { a in
                    if mine { AttachmentView(a: a, conversation: conversation.id) } else { AttachmentView(a: a, conversation: conversation.id).contextMenu { reportButton(sender) } }
                }
                if !text.isEmpty {
                    RichTextView(text: text, names: conversation.members.map(\.name), me: conversation.member(store.me.id)?.name, mine: mine)
                        .padding(.horizontal, 15).padding(.vertical, 10)
                        .background(mine ? Theme.mine : Theme.bubble, in: BubbleShape(mine: mine))
                        .overlay { if !mine { BubbleShape(mine: false).stroke(Theme.line, lineWidth: 1) } }
                        .contentShape(.contextMenuPreview, BubbleShape(mine: mine))
                        .contextMenu {
                            Button("复制", systemImage: "doc.on.doc") { UIPasteboard.general.string = text }
                            ShareLink("分享", item: text)
                            if let sender, !mine, conversation.isGroup { Button("@\(sender.name)", systemImage: "at") { onMention(sender) } }
                            if !mine { reportButton(sender) }
                        }
                }
                if let task = m.body?.task { TraceView(task: task).padding(.leading, 6) }
            }
        }
    }
}

/// 靠近发送者的那个角收紧
nonisolated struct BubbleShape: Shape {
    var mine: Bool
    func path(in r: CGRect) -> Path {
        UnevenRoundedRectangle(topLeadingRadius: mine ? 20 : 7, bottomLeadingRadius: 20, bottomTrailingRadius: mine ? 7 : 20, topTrailingRadius: 20, style: .continuous).path(in: r)
    }
}

struct RichTextView: View {
    var text: String
    var names: [String]
    var me: String?
    var mine: Bool

    var body: some View {
        VStack(alignment: .leading, spacing: 9) {
            ForEach(Array(RichText.parse(text, names: names, me: me, tint: mine ? .primary : Theme.link).enumerated()), id: \.offset) { _, b in
                switch b {
                case .text(let t): Text(t).lineSpacing(3).fixedSize(horizontal: false, vertical: true)
                case .code(let code, let lang): CodeBlock(code: code, lang: lang)
                }
            }
        }
        .foregroundStyle(.primary)
    }
}

struct CodeBlock: View {
    var code: String
    var lang: String
    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            HStack {
                Text(lang.isEmpty ? "代码" : lang).font(.caption.weight(.medium)).foregroundStyle(.secondary)
                Spacer()
                CopyButton(text: code).font(.caption).foregroundStyle(.secondary)
            }.padding(.leading, 12).padding(.trailing, 4)
            ScrollView(.horizontal, showsIndicators: false) {
                Text(code).font(.system(.footnote, design: .monospaced)).lineSpacing(3).padding(.horizontal, 12).padding(.bottom, 12)
            }
        }
        .background(Theme.sunken, in: .rect(cornerRadius: 13))
    }
}

struct AttachmentView: View {
    @Environment(Store.self) private var store
    var a: Attachment
    var conversation: String
    @State private var image: UIImage?
    @State private var file: URL?
    @State private var error: String?
    @State private var open = false
    @Namespace private var zoom

    var body: some View {
        Group {
            if a.isImage { picture } else { document }
        }
        .task(id: a.id) {
            guard a.isImage, image == nil, store.preview(a) == nil else { return }
            do { image = await UIImage(data: try store.file(conversation, a))?.byPreparingForDisplay() } catch { self.error = error.localizedDescription }
        }
    }

    @ViewBuilder private var picture: some View {
        if let image = image ?? store.preview(a) {
            Button { open = true } label: { SentPicture(image: image) }
            .buttonStyle(.plain)
            .matchedTransitionSource(id: a.id, in: zoom)
            .accessibilityLabel("查看图片 \(a.name)")
            .fullScreenCover(isPresented: $open) { ImageViewer(image: image, name: a.name).navigationTransition(.zoom(sourceID: a.id, in: zoom)) }
        } else {
            RoundedRectangle(cornerRadius: 18).fill(Theme.bubble).frame(width: 220, height: 160)
                .overlay { if let error { Text(error).font(.caption).foregroundStyle(Theme.secondary).padding() } else { ProgressView() } }
        }
    }

    private var document: some View {
        Group {
            if let file { ShareLink(item: file) { label("square.and.arrow.up") } } else {
                Button {
                    Task {
                        do {
                            let data = try await store.file(conversation, a)
                            let url = URL.temporaryDirectory.appending(path: a.id).appending(path: a.name.replacing("/", with: "_"))
                            try FileManager.default.createDirectory(at: url.deletingLastPathComponent(), withIntermediateDirectories: true)
                            try data.write(to: url)
                            file = url
                        } catch { self.error = error.localizedDescription }
                    }
                } label: { label("arrow.down.circle") }
            }
        }.buttonStyle(.plain)
    }

    private func label(_ icon: String) -> some View { FileLabel(name: a.name, note: error ?? Format.size(a.size), icon: icon) }
}

private struct SentPicture: View {
    var image: UIImage
    var body: some View {
        Image(uiImage: image).resizable().scaledToFit()
            .frame(maxWidth: 240, maxHeight: 300)
            .clipShape(.rect(cornerRadius: 18, style: .continuous))
    }
}

private struct FileLabel: View {
    var name: String
    var note: String
    var icon: String
    var body: some View {
        HStack(spacing: 12) {
            Image(systemName: "doc.fill").font(.title2).foregroundStyle(Theme.link)
            VStack(alignment: .leading, spacing: 2) {
                Text(name).font(.subheadline.weight(.medium)).lineLimit(1)
                Text(note).font(.caption).foregroundStyle(Theme.secondary)
            }
            Image(systemName: icon).foregroundStyle(Theme.secondary).contentTransition(.symbolEffect(.replace))
        }
        .padding(13).frame(maxWidth: 260).card(18)
    }
}

private struct ImageViewer: View {
    var image: UIImage
    var name: String
    @Environment(\.dismiss) private var dismiss
    @State private var scale = 1.0
    @GestureState private var pinch = 1.0

    var body: some View {
        ZStack {
            Color.black.ignoresSafeArea()
            Image(uiImage: image).resizable().scaledToFit().scaleEffect(max(0.8, scale * pinch))
                .gesture(MagnifyGesture().updating($pinch) { v, s, _ in s = v.magnification }.onEnded { v in withAnimation(Theme.spring) { scale = min(5, max(1, scale * v.magnification)) } })
                .onTapGesture(count: 2) { withAnimation(Theme.spring) { scale = scale > 1 ? 1 : 2.5 } }
        }
        .overlay(alignment: .top) {
            HStack {
                Button("关闭", systemImage: "xmark") { dismiss() }
                Spacer()
                ShareLink(item: Image(uiImage: image), preview: SharePreview(name, image: Image(uiImage: image)))
            }
            .labelStyle(.iconOnly).buttonStyle(.glass).controlSize(.large).padding(.horizontal, 20)
        }
    }
}

/// 自己的消息下面那一行：发送中、没发出去，或者送到了哪些 Bot。
/// 会有送达状态的话，一发出就把这行的位置留好，气泡升到位后不会再被顶一下
private struct StatusLine: View {
    @Environment(Store.self) private var store
    var m: Message
    var outgoing: Outgoing?
    var conversation: Conversation
    /// 过了一会儿还没成功才说在上传、在发送，平常一闪而过没有意义
    @State private var slow = false

    var body: some View {
        let room = outgoing != nil && !conversation.listeners(to: m.body?.text ?? "", from: store.me.id).isEmpty
        ZStack(alignment: .trailing) {
            if room { Text(" ").font(.caption).accessibilityHidden(true) }
            if let outgoing {
                switch outgoing.stage {
                case .failed(let why):
                    HStack(spacing: 14) {
                        Label(why, systemImage: "exclamationmark.circle.fill").foregroundStyle(Theme.red)
                        Button("重试") { store.retry(conversation.id, outgoing) }
                        Button("删除") { store.discard(conversation.id, outgoing) }.foregroundStyle(Theme.secondary)
                    }.font(.caption)
                case .uploading(let name): if slow { progress("正在上传 \(name)") }
                case .sending: if slow { progress("发送中") }
                }
            } else {
                DeliveryLine(m: m, conversation: conversation).transition(.opacity)
            }
        }
        .animation(.easeOut(duration: 0.2), value: outgoing?.stage)
        .animation(.easeOut(duration: 0.2), value: slow)
        .task(id: busy) {
            slow = false
            guard busy else { return }
            try? await Task.sleep(for: .seconds(1))
            if !Task.isCancelled { slow = true }
        }
    }

    private var busy: Bool {
        switch outgoing?.stage {
        case .uploading, .sending: true
        case .failed, nil: false
        }
    }
    private func progress(_ s: String) -> some View { Text(s).font(.caption).foregroundStyle(Theme.secondary).shimmer() }
}

/// 最新一条消息送到各个 Bot 的情况
private struct DeliveryLine: View {
    var m: Message
    var conversation: Conversation

    var body: some View {
        let list = m.deliveries ?? []
        if m.agentsNotNotified == "bot_limit" {
            Text("Bot 之间聊得太久，先暂停通知").font(.caption).foregroundStyle(Theme.amber)
        } else if !list.isEmpty {
            HStack(spacing: 10) {
                ForEach(list.prefix(4), id: \.agentId) { d in
                    if let bot = conversation.member(d.agentId) {
                        let (icon, text, color) = look(d.status)
                        HStack(spacing: 4) {
                            if conversation.isGroup { Avatar(bot, size: 15) }
                            Image(systemName: icon).contentTransition(.symbolEffect(.replace))
                            if list.count == 1 { Text(text).contentTransition(.numericText()) }
                        }
                        .foregroundStyle(color)
                        .accessibilityElement().accessibilityLabel("\(bot.name)\(text)")
                    }
                }
            }
            .font(.caption).animation(Theme.spring, value: list.map(\.status))
        }
    }

    private func look(_ s: String) -> (String, String, Color) {
        switch s {
        case "acked": ("checkmark.circle.fill", "已收到", Theme.green)
        case "delivered": ("checkmark.circle", "已送达", Theme.secondary)
        case "reminded": ("bell.badge.fill", "已提醒它来取", Theme.secondary)
        case "remind_failed": ("bell.slash.fill", "唤醒失败，去 Bot 设置看看", Theme.red)
        case "no_wake": ("moon.zzz.fill", "它离线了，上线后会收到", Theme.secondary)
        default: ("clock", "等它来取", Theme.secondary)
        }
    }
}

/// 我说完之后 Bot 已经收到、还没出声：给个动静，免得以为它没理我。
/// 有在线的 Bot 会收到的话，一发出就留好位置，收到后原地淡入
private struct Receipt: View {
    @Environment(Store.self) private var store
    var conversation: Conversation
    var last: Row?
    /// 等过了头的那条消息：还没人收到就收回位置，收到了没下文就不再说「在看」
    @State private var unheard: String?
    @State private var expired: String?

    var body: some View {
        let got = received, bots = got.isEmpty ? expected : got
        if !bots.isEmpty {
            HStack(spacing: 10) {
                HStack(spacing: -10) { ForEach(bots) { Avatar($0, size: 30, working: !got.isEmpty) } }
                Text("收到了，在看").font(.subheadline).foregroundStyle(Theme.secondary).shimmer()
                Spacer()
            }
            .padding(.top, 18).padding(.leading, 6).padding(.bottom, 6)
            .opacity(got.isEmpty ? 0 : 1).accessibilityHidden(got.isEmpty)
            .animation(.easeOut(duration: 0.25), value: got.isEmpty)
            .task(id: last?.id) {
                let id = last?.id
                try? await Task.sleep(for: .seconds(6))
                if Task.isCancelled { return }
                unheard = id
                try? await Task.sleep(for: .seconds(84))
                if !Task.isCancelled { expired = id }
            }
        }
    }

    private var mine: Message? {
        guard let m = last?.m, m.senderId == store.me.id, Date.now.timeIntervalSince(Format.date(m.createdAt)) < 90 else { return nil }
        return m
    }

    private var received: [Member] {
        guard let mine, mine.id != expired else { return [] }
        return (mine.deliveries ?? []).filter { ["delivered", "acked"].contains($0.status) }.prefix(3).compactMap { conversation.member($0.agentId) }
    }

    private var expected: [Member] {
        guard let mine, mine.id != unheard, Date.now.timeIntervalSince(Format.date(mine.createdAt)) < 6 else { return [] }
        let bots: [Member]
        if let o = last?.outgoing {
            if case .failed = o.stage { return [] }
            bots = conversation.listeners(to: o.text, from: store.me.id)
        } else {
            bots = (mine.deliveries ?? []).compactMap { conversation.member($0.agentId) }
        }
        return Array(bots.filter { $0.online == true }.prefix(3))
    }
}
