import Observation
import SwiftUI
import UIKit
import UserNotifications

/// 正在发送、服务器还没确认的消息
struct Outgoing: Identifiable, Equatable {
    enum Stage: Equatable { case uploading(String), sending, failed(String) }
    let id: String
    var text: String
    var files: [OutgoingFile]
    var stage: Stage
    /// 已经传上去的附件，重试时不用再传
    var uploaded: [Attachment] = []
    var sentAt = Date.now.timeIntervalSince1970 * 1000

    /// 当成一条消息来显示。编号和发成功后的那条一样，列表沿用同一行，气泡不会重建、不会再动一次
    func message(in conversation: String, from me: String) -> Message {
        Message(seq: .max, id: id, conversationId: conversation, senderId: me, senderKind: .human, mentions: [], body: .init(text: text), createdAt: sentAt)
    }
}

nonisolated struct OutgoingFile: Identifiable, Equatable {
    let id = UUID()
    var name: String
    var mime: String
    var data: Data
    var preview: UIImage?
}

/// 一张卡片在哪个会话的哪条消息里
struct CardRef: Identifiable, Hashable {
    var conversation: Conversation
    var message: Message
    var sender: Member?
    var id: String { message.id }
}

/// 登录后的全部数据，以及和服务器的实时同步。数据库才是准的，断线期间漏掉的都在重连后补齐
@Observable
final class Store {
    private(set) var me: User
    /// 能用来登录网页和电脑版的邮箱。用苹果账号登录又隐藏了邮箱的人没有，要绑一个
    private(set) var email: String?
    /// 没有邮箱的人用什么账号登录
    let account: String?
    /// 只能在 iPhone 上登录：没有邮箱，站点的网页又不支持他用的账号
    private(set) var phoneOnly: Bool
    /// 删除账号时要请苹果确认，好撤销授权
    let appleRevoke: Bool
    private(set) var blocked: [User] = []
    /// 举报过的消息，不再显示
    private(set) var reported = Set(UserDefaults.standard.stringArray(forKey: "reported") ?? [])
    /// 已经取到的头像，按编号存。换了图片编号也会换
    private(set) var photos: [String: UIImage] = [:]
    private(set) var conversations: [Conversation] = []
    /// 每个会话已加载的消息，按序号连续排列
    private(set) var messages: [String: [Message]] = [:]
    private(set) var outgoing: [String: [Outgoing]] = [:]
    private(set) var requests: [JoinRequest] = []
    private(set) var agents: [Agent] = []
    /// 我的云服务器
    private(set) var machines: [Machine] = []
    private(set) var connected = false
    private(set) var loaded = false
    /// 正在看的会话：它的新消息不弹横幅，直接算已读
    var viewing: String?
    var banner: CardRef?

    @ObservationIgnored let api: API
    @ObservationIgnored var onSessionEnd: () -> Void = {}
    @ObservationIgnored private var socket: URLSessionWebSocketTask?
    @ObservationIgnored private var connection: Task<Void, Never>?
    @ObservationIgnored private var refreshing: Task<Void, Error>?
    @ObservationIgnored private var stale = false
    @ObservationIgnored private var loadingPhotos: Set<String> = []
    @ObservationIgnored private var reload = false
    @ObservationIgnored private var dropped = false
    @ObservationIgnored private var active = true
    @ObservationIgnored private var background = UIBackgroundTaskIdentifier.invalid
    /// 服务器会推送通知，不用自己再弹一次
    @ObservationIgnored private var pushed = false
    @ObservationIgnored private let files = NSCache<NSString, NSData>()
    /// 自己刚发的图片，发成功后接着用，不用重新解码
    @ObservationIgnored private let previews = NSCache<NSString, UIImage>()
    /// 刚发出的气泡什么时候升到位
    @ObservationIgnored private var landing = ContinuousClock.now

    private static let page = 50

    init(api: API, me: User, email: String? = nil, account: String? = nil, phoneOnly: Bool = false, appleRevoke: Bool = false) {
        self.api = api
        self.me = me
        self.email = email
        self.account = account
        self.phoneOnly = phoneOnly
        self.appleRevoke = appleRevoke
    }

    // MARK: 连接

    func start() {
        connection?.cancel()
        connection = Task { [weak self] in
            var attempt = 0
            while !Task.isCancelled {
                guard let self else { return }
                if await self.listen() { attempt = 0 } else { attempt += 1 }
                if Task.isCancelled { return }
                try? await Task.sleep(for: .milliseconds(min(10_000, 400 << min(attempt, 5))))
            }
        }
    }

    func stop() {
        connection?.cancel()
        connection = nil
        socket?.cancel(with: .goingAway, reason: nil)
        connected = false
    }

    /// 连上并一直收到断开为止。返回这次有没有连成功过
    private func listen() async -> Bool {
        let ws = api.socket()
        socket = ws
        ws.resume()
        let ping = Task {
            while !Task.isCancelled {
                try? await Task.sleep(for: .seconds(20))
                try? await ws.send(.string("ping"))
            }
        }
        defer { ping.cancel() }
        var opened = false
        do {
            while !Task.isCancelled {
                guard case .string(let text) = try await ws.receive(), text != "pong" else { continue }
                opened = true
                if let ev = try? JSONDecoder().decode(ServerEvent.self, from: Data(text.utf8)) {
                    await landed()
                    handle(ev)
                }
            }
        } catch {}
        connected = false
        dropped = true
        if !Task.isCancelled {
            // 4001 = 这个登录在别处被退出；握手直接 401 也是
            if ws.closeCode.rawValue == 4001 || (ws.response as? HTTPURLResponse)?.statusCode == 401 { onSessionEnd() }
        }
        return opened
    }

    /// 切到后台：系统给的几十秒里保持连接，让灵动岛和通知继续更新
    func scene(_ phase: ScenePhase) {
        switch phase {
        case .active:
            active = true
            endBackground()
            if connection == nil { start() } else if !connected { stop(); start() }
            if let viewing { markRead(viewing) }
        case .background:
            active = false
            syncBadge()
            guard background == .invalid else { return }
            background = UIApplication.shared.beginBackgroundTask { [weak self] in
                self?.stop()
                self?.endBackground()
            }
        default: break
        }
    }

    private func endBackground() {
        guard background != .invalid else { return }
        UIApplication.shared.endBackgroundTask(background)
        background = .invalid
    }

    func handle(_ ev: ServerEvent) {
        if refreshing != nil { stale = true }
        switch ev {
        case .hello:
            // 连上之前错过的，重新拉一遍。卡片和送达状态没有序号，断过线就要整页重拉
            connected = true
            let again = dropped
            dropped = false
            Task { try? await refresh(reload: again) }
        case .message(let id, let m):
            guard conversations.contains(where: { $0.id == id }) else { return later { try await $0.refresh() } }
            // 服务器改了一条旧消息时也会再推一次，不用重新提醒
            let known = messages[id]?.contains { $0.seq == m.seq } == true
            // 还没加载过，或中间漏了消息：重拉一页，保证列表是连续的
            if let last = messages[id]?.last?.seq, last + 1 >= m.seq {
                change(id) { merge(id, [m]) }
            } else {
                later { try await $0.load(id) }
            }
            if viewing == id, active { markRead(id) }
            if !known { announce(id, m) }
        case .card(let id, let seq, let card):
            change(id) { patch(id, seq) { $0.card = card } }
        case .delivery(let id, let seq, let d):
            patch(id, seq) { m in m.deliveries = (m.deliveries ?? []).filter { $0.agentId != d.agentId } + [d] }
        case .read(let id, let seq):
            patchConversation(id) { $0.readSeq = max($0.readSeq, seq) }
        case .presence(let id, let online):
            withAnimation(Theme.spring) {
                for i in agents.indices where agents[i].id == id { agents[i].online = online }
                for i in conversations.indices {
                    for j in conversations[i].members.indices where conversations[i].members[j].id == id { conversations[i].members[j].online = online }
                }
            }
        case .conversation(let c):
            withAnimation(Theme.spring) { put(c) }
            if messages[c.id] == nil { later { try await $0.load(c.id) } }
        case .conversationChanged(let id, let change):
            withAnimation(Theme.spring) { patchConversation(id) { $0.apply(change) } }
        case .conversationRemoved(let id):
            withAnimation(Theme.spring) {
                conversations.removeAll { $0.id == id }
                messages[id] = nil
            }
        case .agentsChanged:
            later { try await $0.refresh() }
        case .joinRequest(let r):
            withAnimation(Theme.spring) { requests = [r] + requests.filter { $0.id != r.id } }
        case .unknown: break
        }
        syncActivity()
    }

    /// 正看着的会话由列表自己安排动画（见 `ChatView`），这里再套一层会互相打架
    private func change(_ id: String, _ body: () -> Void) {
        if viewing == id { body() } else { withAnimation(Theme.spring, body) }
    }

    /// 等刚发出的气泡升到位。服务器的回应往往在半路就到，那时改列表会打断动画
    private func landed() async {
        guard landing > .now else { return }
        try? await Task.sleep(until: landing, clock: .continuous)
    }

    private func later(_ work: @escaping (Store) async throws -> Void) {
        Task { try? await work(self) }
    }

    // MARK: 数据

    /// 同一时间只拉一份；拉取途中又有事件到，手里这份可能已经旧了，就再拉一次
    func refresh(reload: Bool = false) async throws {
        self.reload = self.reload || reload
        stale = true
        if let refreshing { return try await refreshing.value }
        let task = Task {
            defer { refreshing = nil }
            while stale { try await pull() }
        }
        refreshing = task
        try await task.value
    }

    private func pull() async throws {
        nonisolated struct A: Decodable { var conversations: [Conversation] }
        nonisolated struct B: Decodable { var requests: [JoinRequest] }
        nonisolated struct C: Decodable { var agents: [Agent]; /* 旧的站点没有 */ var machines: [Machine]? }
        nonisolated struct D: Decodable { var users: [User] }
        let reload = self.reload
        stale = false
        self.reload = false
        do {
            async let a: A = api.get("/conversations")
            async let b: B = api.get("/join-requests")
            async let c: C = api.get("/agents")
            // 旧的站点没有这个接口
            async let d: D? = try? await api.get("/blocks")
            let (x, y, z, w) = try await (a, b, c, d)
            withAnimation(loaded ? Theme.spring : nil) {
                if let w { blocked = w.users }
                conversations = visible(x.conversations)
                requests = y.requests
                agents = z.agents
                machines = z.machines ?? []
                loaded = true
            }
            syncBadge()
            for conv in x.conversations where reload || (messages[conv.id]?.last?.seq ?? 0) < conv.lastSeq {
                later { try await $0.load(conv.id) }
            }
        } catch let e as APIError where e.status == 401 {
            onSessionEnd()
            throw e
        }
    }

    private nonisolated struct Page: Decodable { var messages: [Message] }

    private func load(_ id: String) async throws {
        let page: Page = try await api.get("/conversations/\(id)/messages?limit=\(Self.page)")
        // 和已加载的接不上（离开太久）：只留最新一页，往上翻时再重新加载
        if let first = page.messages.first?.seq, first > (messages[id]?.last?.seq ?? 0) + 1 { messages[id] = [] }
        merge(id, page.messages)
        syncActivity()
    }

    /// 往上翻。返回还有没有更早的
    func loadOlder(_ id: String) async throws -> Bool {
        guard let first = messages[id]?.first?.seq, first > 1 else { return false }
        let page: Page = try await api.get("/conversations/\(id)/messages?before=\(first)&limit=\(Self.page)")
        merge(id, page.messages)
        return page.messages.count == Self.page
    }

    func merge(_ id: String, _ incoming: [Message]) {
        var bySeq = Dictionary((messages[id] ?? []).map { ($0.seq, $0) }) { $1 }
        for m in incoming { bySeq[m.seq] = m.merged(over: bySeq[m.seq]) }
        let list = bySeq.values.sorted { $0.seq < $1.seq }
        messages[id] = list
        // 实时推送可能比发送请求的回应先到
        if outgoing[id]?.isEmpty == false { outgoing[id]?.removeAll { o in incoming.contains { $0.id == o.id } } }
        guard let last = list.last else { return }
        patchConversation(id) { c in
            guard last.seq >= c.lastSeq else { return }
            c.lastSeq = last.seq
            c.lastAt = last.createdAt
            if last.senderId == me.id { c.readSeq = last.seq }
        }
        conversations = Self.sorted(conversations)
    }

    private func patch(_ id: String, _ seq: Int, _ change: (inout Message) -> Void) {
        guard let i = messages[id]?.firstIndex(where: { $0.seq == seq }), let old = messages[id]?[i] else { return }
        var m = old
        change(&m)
        messages[id]![i] = m.merged(over: old)
    }

    private func patchConversation(_ id: String, _ change: (inout Conversation) -> Void) {
        guard let i = conversations.firstIndex(where: { $0.id == id }) else { return }
        change(&conversations[i])
    }

    private func put(_ c: Conversation) {
        conversations = visible(conversations.filter { $0.id != c.id } + [c])
    }

    /// 和拉黑的人的私聊不显示
    private func visible(_ list: [Conversation]) -> [Conversation] {
        Self.sorted(list.filter { c in !(c.kind == "direct" && c.members.contains { m in blocked.contains { $0.id == m.id || $0.id == m.ownerId } }) })
    }

    /// 举报过的，和拉黑的人、他的 Bot 发的，都不显示
    func hides(_ m: Message, in c: Conversation?) -> Bool {
        if reported.contains(m.id) { return true }
        guard !blocked.isEmpty, m.system == nil else { return false }
        let owner = c?.member(m.senderId)?.ownerId
        return blocked.contains { $0.id == m.senderId || $0.id == owner }
    }

    /// 会话里要显示的消息
    func shown(_ id: String) -> [Message] {
        let list = messages[id] ?? []
        guard !(blocked.isEmpty && reported.isEmpty) else { return list }
        let c = conversation(id)
        return list.filter { !hides($0, in: c) }
    }

    private static func sorted(_ list: [Conversation]) -> [Conversation] { list.sorted { $0.lastAt > $1.lastAt } }

    func conversation(_ id: String) -> Conversation? { conversations.first { $0.id == id } }
    func agent(_ id: String?) -> Agent? { agents.first { $0.id == id } }
    var contacts: [Contact] { Contact.list(conversations, me: me.id) }
    func directChat(with id: String) -> Conversation? { conversations.first { $0.other(than: me.id)?.id == id } }

    func unread(_ c: Conversation) -> Int {
        guard c.readSeq < c.lastSeq else { return 0 }
        guard messages[c.id] != nil else { return 1 }
        return shown(c.id).count { $0.seq > c.readSeq && $0.senderId != me.id && $0.system == nil }
    }

    private func syncBadge() { Notices.badge(conversations.reduce(0) { $0 + unread($1) }) }

    /// 已读跟着账号走，另一台设备上的未读数也会一起消掉
    func markRead(_ id: String) {
        Notices.clear(id)
        guard let c = conversation(id), c.readSeq < c.lastSeq else { return }
        patchConversation(id) { $0.readSeq = c.lastSeq }
        syncBadge()
        later { _ = try await $0.api.send("POST", "/conversations/\(id)/read", ["seq": .int(c.lastSeq)], as: Ignored.self) }
    }

    // MARK: 卡片

    private func cards(_ match: (Card, Member?) -> Bool) -> [CardRef] {
        conversations.flatMap { c in
            shown(c.id).suffix(200).compactMap { m in
                guard let card = m.card else { return nil }
                let sender = c.member(m.senderId)
                return match(card, sender) ? CardRef(conversation: c, message: m, sender: sender) : nil
            }
        }.sorted { $0.message.createdAt > $1.message.createdAt }
    }

    /// 等我拿主意的
    var pending: [CardRef] {
        cards { card, _ in if case .decision(let d) = card { d.status == .pending && d.ownerId == me.id } else { false } }
    }

    /// 正在进行的任务。所在电脑离线的不算
    var running: [CardRef] {
        cards { card, sender in if case .task(let t) = card { t.active && sender != nil && sender?.online != false } else { false } }
    }

    var finished: [CardRef] {
        Array(cards { card, _ in if case .task(let t) = card { !t.active } else { false } }.prefix(8))
    }

    /// 这个 Bot 正在做的事
    func work(of agentId: String) -> TaskCard? {
        for ref in running where ref.message.senderId == agentId { if case .task(let t)? = ref.message.card { return t } }
        return nil
    }

    func choose(_ m: Message, _ option: String) async throws {
        try await api.send("POST", "/conversations/\(m.conversationId)/messages/\(m.seq)/decision", ["choice": .string(option)], as: Ignored.self)
    }

    func stopTask(_ m: Message) async throws {
        try await api.send("POST", "/conversations/\(m.conversationId)/messages/\(m.seq)/stop", as: Ignored.self)
    }

    /// 登记推送：App 不开着也能收到通知。每次打开都要重新登记，标识可能会变
    func enablePush(ask: Bool = false) async {
        guard await Notices.allowed(ask: ask) else { return }
        AppDelegate.onToken = { [weak self] token in
            guard let self else { return }
            Task {
                nonisolated struct R: Decodable { var push: Bool }
                #if DEBUG
                let sandbox = true
                #else
                let sandbox = false
                #endif
                let r: R? = try? await self.api.send("POST", "/me/device", ["token": .string(token), "sandbox": .bool(sandbox)])
                self.pushed = r?.push == true
            }
        }
        UIApplication.shared.registerForRemoteNotifications()
    }

    /// 有新消息：App 开着就从顶部弹横幅；在后台、服务器又没配推送，就自己发本地通知
    private func announce(_ id: String, _ m: Message) {
        guard m.senderId != me.id, m.system == nil, let c = conversation(id), !hides(m, in: c) else { return }
        let ref = CardRef(conversation: c, message: m, sender: c.member(m.senderId))
        switch m.card {
        // 任务进度不打扰：在前台有底部那一条，在后台有灵动岛
        case .task: return
        case .decision(let d): if d.ownerId != me.id { return }
        // 会议里 Agent 会来回聊很多句，点到名才提醒
        case nil: if c.meeting != nil, !m.mentions.contains(me.id) { return }
        }
        if active {
            if viewing != id { withAnimation(Theme.spring) { banner = ref } }
            return
        }
        if pushed { return }
        let note = UNMutableNotificationContent()
        note.title = c.isGroup ? "\(ref.sender?.name ?? "") · \(c.title)" : c.title(for: me.id)
        note.body = Self.line(m)
        note.sound = .default
        note.userInfo = ["conversation": id]
        UNUserNotificationCenter.current().add(UNNotificationRequest(identifier: m.id, content: note, trigger: nil))
    }

    /// 一句话概括一条消息
    static func line(_ m: Message) -> String {
        switch m.card {
        case .task(let t): return t.active ? t.steps.last?.label ?? (t.echo == true ? "正在处理…" : t.title) : t.echo == true ? Format.taskStatus(t.status) : "\(Format.taskStatus(t.status)) · \(t.title)"
        case .decision(let d): return d.status == .pending ? "等待决定：\(d.title)" : d.title
        case nil: break
        }
        if let text = m.body?.text, !text.isEmpty { return text.replacing(/```[\w+#.-]*/, with: "").replacing(/\s+/, with: " ").replacing("**", with: "") }
        guard let f = m.body?.attachments?.first else { return "" }
        return f.isImage ? "[图片]" : "[文件] \(f.name)"
    }

    private func syncActivity() {
        LiveTask.sync(running: running.first { $0.sender?.ownerId == me.id }) { id in
            for list in messages.values {
                if case .task(let t)? = list.last(where: { $0.id == id })?.card { return t }
            }
            return nil
        }
    }

    // MARK: 发送

    func send(_ id: String, _ text: String, _ files: [OutgoingFile] = []) {
        let o = Outgoing(id: randomId("m_"), text: text, files: files, stage: .sending)
        landing = .now + .milliseconds(350)
        outgoing[id, default: []].append(o)
        deliver(id, o)
    }

    /// 用原来的消息 ID 重发：上次其实已经发到的话，服务器不会存两条
    func retry(_ id: String, _ o: Outgoing) { deliver(id, o) }

    func discard(_ id: String, _ o: Outgoing) {
        outgoing[id]?.removeAll { $0.id == o.id }
    }

    private func deliver(_ id: String, _ o: Outgoing) {
        func update(_ change: (inout Outgoing) -> Void) {
            guard let i = outgoing[id]?.firstIndex(where: { $0.id == o.id }) else { return }
            change(&outgoing[id]![i])
        }
        // 正文里写了 @名字 的成员就是被 @ 的人（私聊里 Agent 默认就会收到）
        let mentions = conversation(id)?.mentioned(in: o.text, except: me.id) ?? []
        Task {
            do {
                var attachments = o.uploaded
                for f in o.files.dropFirst(attachments.count) {
                    update { $0.stage = .uploading(f.name) }
                    let fid = try await api.upload("/conversations/\(id)/attachments", f.data, mime: f.mime)
                    files.setObject(f.data as NSData, forKey: fid as NSString)
                    if let p = f.preview { previews.setObject(p, forKey: fid as NSString) }
                    attachments.append(Attachment(id: fid, name: f.name, mime: f.mime, size: f.data.count))
                    update { $0.uploaded = attachments }
                }
                update { $0.stage = .sending }
                nonisolated struct R: Decodable { var message: Message }
                let r: R = try await api.send("POST", "/conversations/\(id)/messages", [
                    "id": .string(o.id), "text": .string(o.text), "mentions": .array(mentions.map(JSON.string)), "attachments": .array(attachments.map(JSON.value)),
                ])
                await landed()
                outgoing[id]?.removeAll { $0.id == o.id }
                merge(id, [r.message])
            } catch {
                await landed()
                update { $0.stage = .failed(error.localizedDescription) }
            }
        }
    }

    func preview(_ a: Attachment) -> UIImage? { previews.object(forKey: a.id as NSString) }

    func file(_ conversation: String, _ a: Attachment) async throws -> Data {
        if let hit = files.object(forKey: a.id as NSString) { return hit as Data }
        let data = try await api.data("/conversations/\(conversation)/attachments/\(a.id)")
        files.setObject(data as NSData, forKey: a.id as NSString)
        return data
    }

    // MARK: 会话管理

    func createConversation(group: Bool, members: [(id: String, kind: MemberKind)], title: String? = nil, notifyMode: String? = nil) async throws -> Conversation {
        nonisolated struct R: Decodable { var conversation: Conversation }
        var json: [String: JSON] = [
            "kind": .string(group ? "group" : "direct"),
            "members": .array(members.map { .object(["id": .string($0.id), "kind": .string($0.kind.rawValue)]) }),
        ]
        if let title, !title.isEmpty { json["title"] = .string(title) }
        if let notifyMode { json["notifyMode"] = .string(notifyMode) }
        let r: R = try await api.send("POST", "/conversations", json)
        put(r.conversation)
        try? await load(r.conversation.id)
        return conversation(r.conversation.id) ?? r.conversation
    }

    func addMember(_ id: String, _ m: (id: String, kind: MemberKind)) async throws {
        try await api.send("POST", "/conversations/\(id)/members", ["id": .string(m.id), "kind": .string(m.kind.rawValue)], as: Ignored.self)
    }

    func removeMember(_ id: String, _ member: String) async throws {
        try await api.send("DELETE", "/conversations/\(id)/members/\(member)", as: Ignored.self)
    }

    func setNotifyMode(_ id: String, _ mode: String) async throws { try await edit(id, ["notifyMode": .string(mode)]) }
    func rename(group id: String, _ title: String) async throws { try await edit(id, ["title": .string(title)]) }

    private func edit(_ id: String, _ json: [String: JSON]) async throws {
        nonisolated struct R: Decodable { var conversation: Conversation }
        let r: R = try await api.send("PATCH", "/conversations/\(id)", json)
        put(r.conversation)
    }

    // MARK: 举报、拉黑、删除账号

    /// 这个成员是谁：人就是他自己，Bot 是它的主人。是我自己或会议里的临时席位就没有
    func person(behind m: Member?) -> (id: String, name: String)? {
        guard let m else { return nil }
        let who = m.kind == .human ? (id: m.id, name: m.name) : m.ownerId.map { (id: $0, name: m.ownerName ?? "它的主人") }
        return who?.id == me.id ? nil : who
    }

    func report(_ r: Reported, reason: String) async throws {
        var json: [String: JSON] = ["conversationId": .string(r.conversation), "reason": .string(reason)]
        if let m = r.message { json["seq"] = .int(m.seq) } else if let m = r.member { json["memberId"] = .string(m.id) }
        try await api.send("POST", "/reports", json, as: Ignored.self)
        guard let m = r.message else { return }
        withAnimation(Theme.spring) { _ = reported.insert(m.id) }
        UserDefaults.standard.set(Array(reported), forKey: "reported")
    }

    func block(_ id: String) async throws {
        try await api.send("POST", "/blocks", ["userId": .string(id)], as: Ignored.self)
        try await refresh()
    }

    func unblock(_ id: String) async throws {
        try await api.send("DELETE", "/blocks/\(id)", as: Ignored.self)
        try await refresh()
    }

    func deleteAccount(appleCode: String?) async throws {
        try await api.send("DELETE", "/me", appleCode.map { ["appleCode": .string($0)] } ?? [:], as: Ignored.self)
        onSessionEnd()
    }

    // MARK: 会议

    private nonisolated struct Opened: Decodable { var conversation: Conversation }

    private func enter(_ path: String, _ json: [String: JSON]) async throws -> String {
        let r: Opened = try await api.send("POST", path, json)
        put(r.conversation)
        try? await load(r.conversation.id)
        return r.conversation.id
    }

    /// 开会，返回会话。主题不填就叫「某某 的会议」
    func createMeeting(_ title: String) async throws -> String { try await enter("/meetings", ["title": .string(title)]) }
    func enterMeeting(_ code: String) async throws -> String { try await enter("/meetings/enter", ["code": .string(code)]) }
    func endMeeting(_ id: String) async throws { try await api.send("POST", "/meetings/\(id)/end", as: Ignored.self) }

    func invite(_ id: String?) async throws -> Invite {
        try await api.send("POST", "/invites", id.map { ["conversationId": .string($0)] } ?? [:])
    }

    /// 接受邀请，返回进入的会话
    func accept(invite code: String) async throws -> String {
        nonisolated struct R: Decodable { var conversationId: String }
        let r: R = try await api.send("POST", "/invites/\(code)/accept")
        try await refresh()
        return r.conversationId
    }

    func decide(_ r: JoinRequest, approve: Bool) async throws {
        try await api.send("POST", "/join-requests/\(r.id)", ["decision": approve ? "approve" : "reject"], as: Ignored.self)
        withAnimation(Theme.spring) { requests.removeAll { $0.id == r.id } }
    }

    func searchUsers(_ q: String) async throws -> [User] {
        nonisolated struct R: Decodable { var users: [User] }
        let r: R = try await api.get("/users/search?q=\(q.addingPercentEncoding(withAllowedCharacters: .alphanumerics) ?? "")")
        return r.users
    }

    func requestCode(_ email: String) async throws -> Session.Challenge {
        try await api.send("POST", "/auth/email/request", ["email": .string(email)])
    }

    func bindEmail(_ email: String, challenge: String, code: String) async throws {
        nonisolated struct R: Decodable { var email: String }
        let r: R = try await api.send("POST", "/me/email", ["email": .string(email), "challenge": .string(challenge), "code": .string(code)])
        self.email = r.email
        phoneOnly = false
    }

    func rename(_ name: String) async throws {
        nonisolated struct R: Decodable { var user: User }
        let r: R = try await api.send("PATCH", "/me", ["displayName": .string(name)])
        me = r.user
    }

    /// 同一张头像会同时出现在很多地方，只取一次
    func loadPhoto(_ id: String) {
        guard photos[id] == nil, loadingPhotos.insert(id).inserted else { return }
        // 自己开一个任务：发起的那个头像滚出屏幕时，别处还等着用
        Task {
            defer { loadingPhotos.remove(id) }
            if let data = try? await api.avatar(id), let image = UIImage(data: data) { photos[id] = image }
        }
    }

    // MARK: Bot

    func createPairing(_ vendor: String, name: String, wakeEmail: String? = nil, access: Access? = nil) async throws -> Pairing {
        var json: [String: JSON] = ["vendor": .string(vendor), "name": .string(name)]
        if let wakeEmail { json["wakeEmail"] = .string(wakeEmail) }
        if let access { json["access"] = .string(access.rawValue) }
        return try await api.send("POST", "/pairings", json)
    }

    /// 这个接入码用掉了没有，用掉了就返回接上的 Bot
    func pairedAgent(_ code: String) async throws -> String? {
        nonisolated struct R: Decodable { var pairings: [Pairing] }
        let r: R = try await api.get("/pairings")
        return r.pairings.first { $0.code == code }?.agentId
    }

    nonisolated struct Connector: Decodable, Hashable { var token: String; var agent_id: String; var name: String; var mcp_url: String }

    /// 给只能由人手动填 MCP 的平台（豆包）用：直接换好令牌，令牌只在这里出现一次
    func connectManually(_ vendor: String, name: String, access: Access? = nil) async throws -> (Connector, skill: String) {
        let p = try await createPairing(vendor, name: name, access: access)
        var anonymous = api
        anonymous.token = nil
        anonymous.userId = nil
        let r: Connector = try await anonymous.send("POST", "/agent/pair", ["code": .string(p.code)])
        try await refresh()
        return (r, p.skillUrl.flatMap { $0.split(separator: "?").first.map(String.init) } ?? "")
    }

    private func updateAgent(_ path: String, _ json: [String: JSON]) async throws {
        try await api.send("POST", "/agents/\(path)", json, as: Ignored.self)
        try await refresh()
    }

    func setWakeEmail(_ id: String, _ email: String) async throws { try await updateAgent("\(id)/wake-email", ["email": .string(email)]) }
    func confirmWakeEmail(_ id: String, _ code: String) async throws { try await updateAgent("\(id)/wake-email/confirm", ["code": .string(code)]) }
    func setOrcaWebhook(_ id: String, _ url: String) async throws { try await updateAgent("\(id)/orca-webhook", ["url": .string(url)]) }
    func setWebhookKey(_ id: String, version: String, key: String?) async throws {
        try await updateAgent("\(id)/wake-auth", key.map { ["authorization": .string($0), "version": .string(version)] } ?? ["clear": true, "version": .string(version)])
    }

    func rename(_ id: String, _ name: String) async throws {
        try await api.send("PATCH", "/agents/\(id)", ["name": .string(name)], as: Ignored.self)
        try await refresh()
    }

    /// blocked：刚才因为只听主人的而没收到的那条，改完马上按新的设置处理它
    func setAccess(_ id: String, _ access: Access, blocked: Message? = nil) async throws {
        var json: [String: JSON] = ["access": .string(access.rawValue)]
        if let blocked { json["blocked"] = .object(["conversationId": .string(blocked.conversationId), "seq": .int(blocked.seq)]) }
        try await api.send("PATCH", "/agents/\(id)", json, as: Ignored.self)
        try await refresh()
    }

    /// 某个人的 Bot
    func bots(of user: String) async throws -> [Agent] {
        nonisolated struct R: Decodable { var agents: [Agent] }
        let r: R = try await api.get("/users/\(user)/agents")
        return r.agents
    }

    /// 找别人的 Bot：开一个有它主人在的群，开过就还是那个
    func chat(withBot id: String) async throws -> String {
        try await createConversation(group: false, members: [(id, .agent)]).id
    }

    func revoke(_ id: String) async throws {
        try await api.send("DELETE", "/agents/\(id)", as: Ignored.self)
        try await refresh()
    }

    // MARK: 我的服务器

    nonisolated struct Install: Decodable, Hashable { var command: String; var expiresAt: Double }

    /// 在服务器上运行的安装命令，只能用一次
    func machineCommand() async throws -> Install { try await api.send("POST", "/machines") }

    /// note：还差的那一步。prompt：Orca 的 Bot 要主人把这段话发给它，才算接完
    nonisolated struct Operated: Decodable { var error: String?; var note: String?; var prompt: String? }

    /// 开关服务器上的一个 Agent，那边做完才返回
    func operate(_ machine: String, _ input: [String: JSON]) async throws -> Operated {
        let r: Operated = try await api.send("POST", "/machines/\(machine)/agents", input)
        try? await refresh()
        if let error = r.error { throw APIError(status: 0, code: "machine", message: error) }
        return r
    }

    /// 给一个 Bot 所在的机器改名，那台机器上的 Bot 都跟着变。留空就用机器自己的名字
    func renameMachine(of agent: String, _ name: String) async throws {
        try await api.send("PATCH", "/agents/\(agent)/machine", ["name": .string(name)], as: Ignored.self)
        try await refresh()
    }

    func renameMachine(_ id: String, _ name: String) async throws {
        try await api.send("PATCH", "/machines/\(id)", ["name": .string(name)], as: Ignored.self)
        try await refresh()
    }

    func removeMachine(_ id: String) async throws {
        try await api.send("DELETE", "/machines/\(id)", as: Ignored.self)
        try await refresh()
    }
}
