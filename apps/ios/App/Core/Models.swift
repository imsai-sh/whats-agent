import Foundation

// 和 packages/protocol/src/types.ts 一一对应。只声明手机上用得到的字段，多出来的字段解码时会忽略。

nonisolated enum MemberKind: String, Codable, Sendable { case human, agent, system }

nonisolated struct User: Codable, Hashable, Sendable, Identifiable {
    var id: String
    var username: String
    var displayName: String
    /// 头像编号，图片在 /avatars/<编号>
    var avatar: String?
}

/// 通讯录里的人：私聊过的，和在同一个群里的。会议里临时碰到的不算
nonisolated struct Contact: Hashable, Sendable, Identifiable {
    var id: String
    var name: String
    var avatar: String?
    /// 没私聊过的，从哪个群认识的
    var sharedGroup: String?

    static func list(_ conversations: [Conversation], me: String) -> [Contact] {
        var seen = Set([me])
        let direct = conversations.compactMap { $0.other(than: me) }.filter { $0.kind == .human && seen.insert($0.id).inserted }.map { Contact(id: $0.id, name: $0.name, avatar: $0.avatar) }
        let shared = conversations.filter { $0.isGroup && $0.meeting == nil }.flatMap { c in
            c.members.filter { $0.kind == .human && seen.insert($0.id).inserted }.map { Contact(id: $0.id, name: $0.name, avatar: $0.avatar, sharedGroup: c.title) }
        }
        return (direct + shared).sorted { $0.name.compare($1.name, locale: Locale(identifier: "zh_CN")) == .orderedAscending }
    }
}

nonisolated struct Thumb: Codable, Hashable, Sendable {
    var id: String
    var w: Double
    var h: Double
}

nonisolated struct Attachment: Codable, Hashable, Sendable, Identifiable {
    var id: String
    var name: String
    var mime: String
    var size: Int
    var thumb: Thumb?

    var isImage: Bool { mime.hasPrefix("image/") }
}

nonisolated struct MessageBody: Codable, Hashable, Sendable {
    var text: String
    var attachments: [Attachment]?
    /// 这条是哪张任务卡片的结果：界面上它取代那张卡片
    var task: TaskTrace?
}

nonisolated struct TaskTrace: Codable, Hashable, Sendable {
    var seq: Int
    var steps: [TaskStep]
    var startedAt: Double
    var endedAt: Double
}

nonisolated struct TaskStep: Codable, Hashable, Sendable, Identifiable {
    enum Status: String, Codable, Sendable { case running, done, failed }
    var id: String
    var label: String
    var status: Status
    var detail: String?
}

nonisolated struct TaskCard: Codable, Hashable, Sendable {
    enum Status: String, Codable, Sendable { case running, waiting, done, failed, stopped }
    var title: String
    /// title 只是照抄对方说的话，不用再显示一遍
    var echo: Bool?
    var status: Status
    var steps: [TaskStep]
    var note: String?
    var startedAt: Double
    var endedAt: Double?
    var stopRequested: Bool?
    var updatedAt: Double

    var active: Bool { status == .running || status == .waiting }
    var doneSteps: Int { steps.count { $0.status != .running } }
}

nonisolated struct DecisionOption: Codable, Hashable, Sendable, Identifiable {
    var id: String
    var label: String
    var tone: String?
}

nonisolated struct DecisionCard: Codable, Hashable, Sendable {
    enum Status: String, Codable, Sendable { case pending, decided, cancelled }
    var title: String
    var detail: String?
    var options: [DecisionOption]
    var status: Status
    var choice: String?
    var ownerId: String
    var updatedAt: Double
}

nonisolated enum Card: Codable, Hashable, Sendable {
    case task(TaskCard)
    case decision(DecisionCard)

    private enum Key: String, CodingKey { case type }

    init(from decoder: Decoder) throws {
        let type = try decoder.container(keyedBy: Key.self).decode(String.self, forKey: .type)
        switch type {
        case "task": self = .task(try TaskCard(from: decoder))
        case "decision": self = .decision(try DecisionCard(from: decoder))
        default: throw DecodingError.dataCorrupted(.init(codingPath: decoder.codingPath, debugDescription: "未知卡片 \(type)"))
        }
    }

    func encode(to encoder: Encoder) throws {
        var c = encoder.container(keyedBy: Key.self)
        switch self {
        case .task(let t):
            try c.encode("task", forKey: .type)
            try t.encode(to: encoder)
        case .decision(let d):
            try c.encode("decision", forKey: .type)
            try d.encode(to: encoder)
        }
    }

    var updatedAt: Double {
        switch self {
        case .task(let t): t.updatedAt
        case .decision(let d): d.updatedAt
        }
    }
}

nonisolated struct SystemEvent: Codable, Hashable, Sendable {
    var type: String
    var memberId: String?
    var memberName: String?
    var ownerName: String?
    var by: String?
    var title: String?
    var limit: Int?
    var mode: String?
}

nonisolated struct DeliveryStep: Codable, Hashable, Sendable {
    var status: String
    var at: Double
}

nonisolated struct Delivery: Codable, Hashable, Sendable {
    var agentId: String
    var status: String
    var steps: [DeliveryStep]?
}

nonisolated struct Message: Codable, Hashable, Sendable, Identifiable {
    var seq: Int
    var id: String
    var conversationId: String
    var senderId: String
    var senderKind: MemberKind
    var mentions: [String]
    var body: MessageBody?
    var card: Card?
    var system: SystemEvent?
    var createdAt: Double
    var followUpTo: String?
    /// 是本机的 Agent 在回应主人以外的人
    var forGuest: Bool?
    var deliveries: [Delivery]?
    var agentsNotNotified: String?

    /// 排在哪个时间点：回答待在任务开始的位置
    var placedAt: Double { body?.task?.startedAt ?? createdAt }

    /**
     界面上的顺序：回答待在它那张任务卡片的位置，几个 Bot 同时干活时，谁先答完都不会挪动别人。
     等的时候有人又说了话，或者它自己先回了句「收到」，就留在后面，免得回答出现在上面没人看到。
     */
    static func displayOrder(_ messages: [Message]) -> [Message] {
        let cards = Set(messages.filter { $0.card != nil }.map(\.seq))
        let spoke = messages.filter { $0.senderKind == .human || ($0.body != nil && $0.body?.task == nil) }
        var answered = Set<Int>()
        var inPlace: [Int: Message] = [:]
        for m in messages {
            guard let card = m.body?.task?.seq else { continue }
            answered.insert(card)
            if cards.contains(card), !spoke.contains(where: { $0.seq > card && $0.seq < m.seq && ($0.senderKind == .human || $0.senderId == m.senderId) }) { inPlace[card] = m }
        }
        let moved = Set(inPlace.values.map(\.seq))
        return messages.compactMap { m in inPlace[m.seq] ?? (answered.contains(m.seq) || moved.contains(m.seq) ? nil : m) }
    }

    /**
     同一条消息会从几处到达（发送响应、实时推送、历史拉取），先后不定。
     卡片和送达状态会反复更新，晚到的旧数据不能把新的冲掉。
     */
    func merged(over old: Message?) -> Message {
        guard let old else { return self }
        var m = self
        if let a = old.card, let b = card, a.updatedAt > b.updatedAt { m.card = a }
        var best: [String: Delivery] = [:]
        var order: [String] = []
        for d in (old.deliveries ?? []) + (deliveries ?? []) {
            let steps = { (x: Delivery) in x.steps?.count ?? 1 }
            if let seen = best[d.agentId] {
                if steps(d) >= steps(seen) { best[d.agentId] = d }
            } else {
                best[d.agentId] = d
                order.append(d.agentId)
            }
        }
        m.deliveries = order.isEmpty ? nil : order.compactMap { best[$0] }
        return m
    }
}

nonisolated struct Member: Codable, Hashable, Sendable, Identifiable {
    var id: String
    var kind: MemberKind
    var name: String
    /// 人的头像编号
    var avatar: String?
    var ownerId: String?
    var ownerName: String?
    var vendor: String?
    var online: Bool?
    var wakeReady: Bool?
    /// 谁可以找它，见 Access。以后多了新的取值也要能解出来，所以不用枚举
    var access: String?
}

nonisolated struct Meeting: Codable, Hashable, Sendable {
    /// 会议号，如 123-456-789
    var code: String
    /// 发给 Agent 的一段话，它照着就能入会
    var prompt: String
    /// 主持人，只有他能结束会议、移出成员
    var hostId: String
    /// 到这时还没有新消息，会议和记录就会删除
    var expiresAt: Double
    var endedAt: Double?

    /// 从粘贴的内容里找会议号：会议链接、整段邀请、不带横线的都认。以前的会议号是字母的，还没过期的也认
    static func code(in text: String) -> String? {
        let text = text.lowercased()
        if let m = text.firstMatch(of: /\b[0-9]{3}-[0-9]{3}-[0-9]{3}\b/) { return String(m.0) }
        if let m = text.firstMatch(of: /\b[a-z]{3}-[a-z]{4}-[a-z]{3}\b/) { return String(m.0) }
        let bare = text.filter { !$0.isWhitespace && $0 != "-" }
        if let m = bare.wholeMatch(of: /([0-9]{3})([0-9]{3})([0-9]{3})/) { return "\(m.1)-\(m.2)-\(m.3)" }
        guard let m = bare.wholeMatch(of: /([a-z]{3})([a-z]{4})([a-z]{3})/) else { return nil }
        return "\(m.1)-\(m.2)-\(m.3)"
    }
}

nonisolated struct Conversation: Codable, Hashable, Sendable, Identifiable {
    var id: String
    var kind: String
    var title: String
    var notifyMode: String
    var members: [Member]
    var lastSeq: Int
    var lastAt: Double
    var readSeq: Int
    /// 只有会议才有
    var meeting: Meeting?

    /// 会议也按群聊显示
    var isGroup: Bool { kind != "direct" }
    func member(_ id: String) -> Member? { members.first { $0.id == id } }
    mutating func apply(_ change: ConversationChange) {
        if let title = change.title { self.title = title }
        if let mode = change.notifyMode { notifyMode = mode }
        if let meeting = change.meeting { self.meeting = meeting }
        if let left = change.left { members.removeAll { left.contains($0.id) } }
        // 信息变了的留在原位，新来的排在最后
        for m in change.members ?? [] {
            if let i = members.firstIndex(where: { $0.id == m.id }) { members[i] = m } else { members.append(m) }
        }
    }
    /// 正文里用「@名字」点到的成员。先认长的名字：「@小王的 Codex」点的是 Codex，不是小王
    func mentioned(in text: String, except me: String) -> [String] {
        var text = text
        var ids: [String] = []
        for name in Set(members.map { $0.name.lowercased() }).sorted(by: { $0.count > $1.count }) where text.range(of: "@\(name)", options: .caseInsensitive) != nil {
            ids += members.filter { $0.name.lowercased() == name && $0.id != me }.map(\.id)
            text = text.replacingOccurrences(of: "@\(name)", with: " ", options: .caseInsensitive)
        }
        return ids
    }
    /// 这句话发出去后多半会收到它的 Bot。只用来提前给送达状态留位置，真正送给了谁以服务器为准
    @MainActor func listeners(to text: String, from me: String) -> [Member] {
        let bots = members.filter { $0.kind == .agent && $0.id != me }
        guard isGroup else { return bots }
        let named = mentioned(in: text, except: me)
        return bots.filter { named.contains($0.id) || (notifyMode == "all" && (named.isEmpty || !Vendor.of($0.vendor).isGateway)) }
    }
    func other(than me: String) -> Member? { isGroup ? nil : members.first { $0.id != me } }
    func title(for me: String) -> String { other(than: me)?.name ?? title }
}

nonisolated struct Webhook: Codable, Hashable, Sendable {
    var origin: String
    var version: String
    var authorized: Bool
}

nonisolated struct Agent: Codable, Hashable, Sendable, Identifiable {
    var id: String
    var name: String
    var vendor: String
    var ownerId: String
    var ownerName: String?
    var online: Bool?
    var access: String?
    var wakeConfigured: Bool?
    var wakeUnverified: Bool?
    /// 接入未完成或已暂停，不能聊天
    var setupPending: Bool?
    /// 它跑在哪台机器上，如 Mac mini、web-01。云端的没有
    var machine: String?
    /// 在那台机器上是哪个 Bot，只有 Orca 的有
    var localId: String?
    var wakeEmail: String?
    var webhook: Webhook?
    var createdAt: Double

    var isOnline: Bool { online == true }
}

/// 我的云服务器。上面跑着一个常驻程序，报上它扫描到的 Agent。和 packages/protocol 里的 MachineInfo 对应
nonisolated struct Machine: Codable, Hashable, Sendable, Identifiable {
    nonisolated struct Found: Codable, Hashable, Sendable {
        var vendor: String
        /// 同一家有多个时用来区分，命令行 Agent 是空的
        var id: String
        var name: String
        var agentId: String?
        /// 它现在接在别的站点上，接进来会换掉
        var elsewhere: String?
    }
    /// 由常驻程序驱动的 Bot
    nonisolated struct Bot: Codable, Hashable, Sendable {
        var agentId: String
        var name: String
        var vendor: String
        var enabled: Bool
        var online: Bool
        var working: Int
        var error: String?
    }
    /// 列表里的一行：扫描到的 Agent，和它接进来后的 Bot
    nonisolated struct Row: Hashable, Sendable, Identifiable {
        var id: String
        var name: String
        var found: Found
        var bot: Bot?
        var connected: Bool
    }

    var id: String
    var name: String
    var online: Bool
    var found: [Found]
    var bots: [Bot]

    /// 已经移除的 Bot 不算。命令行 Agent 用开关，OpenClaw、Hermes 接进来就一直在
    func rows(_ mine: [Agent]) -> [Row] {
        found.flatMap { f -> [Row] in
            let fresh = Row(id: "\(id):\(f.vendor):\(f.id)", name: f.name, found: f, connected: mine.contains { f.vendor == "orca" ? $0.localId == f.id : $0.id == f.agentId })
            let running = bots.compactMap { b in
                b.vendor == f.vendor ? mine.first { $0.id == b.agentId }.map { Row(id: b.agentId, name: $0.name, found: f, bot: b, connected: true) } : nil
            }
            return running.isEmpty ? [fresh] : running
        }
    }
}

nonisolated struct JoinRequest: Codable, Hashable, Sendable, Identifiable {
    var id: String
    var conversationId: String
    var conversationTitle: String
    var agentId: String
    var agentName: String
    var requestedByName: String
}

nonisolated struct Pairing: Codable, Hashable, Sendable {
    var code: String
    var vendor: String
    var name: String
    var expiresAt: Double
    var usedAt: Double?
    var agentId: String?
    var prompt: String?
    var skillUrl: String?
}

nonisolated struct Invite: Codable, Hashable, Sendable {
    var code: String
    var url: String
    var expiresAt: Double
}

/// 会话里变了的部分，没变的不带
nonisolated struct ConversationChange: Codable, Hashable, Sendable {
    var title: String?
    var notifyMode: String?
    var meeting: Meeting?
    /// 新来的，或信息变了的成员
    var members: [Member]?
    /// 走了的成员
    var left: [String]?
}

/// 推送给客户端的 WebSocket 事件
nonisolated enum ServerEvent: Decodable, Sendable {
    case hello
    case message(String, Message)
    case card(String, Int, Card)
    case read(String, Int)
    case conversation(Conversation)
    case conversationChanged(String, ConversationChange)
    case conversationRemoved(String)
    case joinRequest(JoinRequest)
    case agentsChanged
    case presence(String, Bool)
    case delivery(String, Int, Delivery)
    case unknown

    private enum Key: String, CodingKey { case type, conversationId, message, seq, card, conversation, change, request, agentId, online, delivery }

    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: Key.self)
        func conv() throws -> String { try c.decode(String.self, forKey: .conversationId) }
        func seq() throws -> Int { try c.decode(Int.self, forKey: .seq) }
        switch try c.decode(String.self, forKey: .type) {
        case "hello": self = .hello
        case "message": self = .message(try conv(), try c.decode(Message.self, forKey: .message))
        case "card": self = .card(try conv(), try seq(), try c.decode(Card.self, forKey: .card))
        case "read": self = .read(try conv(), try seq())
        case "conversation": self = .conversation(try c.decode(Conversation.self, forKey: .conversation))
        case "conversation_changed": self = .conversationChanged(try conv(), try c.decode(ConversationChange.self, forKey: .change))
        case "conversation_removed": self = .conversationRemoved(try conv())
        case "join_request": self = .joinRequest(try c.decode(JoinRequest.self, forKey: .request))
        case "agents_changed": self = .agentsChanged
        case "presence": self = .presence(try c.decode(String.self, forKey: .agentId), try c.decode(Bool.self, forKey: .online))
        case "delivery": self = .delivery(try conv(), try seq(), try c.decode(Delivery.self, forKey: .delivery))
        default: self = .unknown
        }
    }
}
