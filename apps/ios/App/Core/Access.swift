import Foundation

/// 「谁可以找它」：主人之外的人和他们的 Agent，能不能叫动我的 Bot。和 packages/protocol 里的 Access 对应
enum Access: String, CaseIterable, Identifiable {
    case owner, ask, all
    var id: Self { self }

    var label: String {
        switch self { case .owner: "只有我"; case .ask: "别人找它时，先问我"; case .all: "群里的人都可以" }
    }

    /// 没设置过时：能动电脑的只听主人的，其他的谁都能找
    static func initial(_ v: Vendor) -> Access { v.isLocal ? .owner : .all }

    func hint(_ v: Vendor) -> String {
        switch self {
        case .owner: "别人和别人的 Agent @ 它，它都不会收到。"
        case .ask: "群里会出现一张卡片，你点头它才\(v.isLocal ? "动手" : "收到")。\(v.isLocal && v.id != "workbuddy" ? "它能看你电脑上的文件；改它文件夹以外的东西、联网，仍会另外问你。" : "")"
        case .all: v.isLocal ? "直接回应，但只陪聊。要看你的文件、运行命令，还是先问你。" : "直接回应。它知道的事都可能说出去，请只拉进信任的群。"
        }
    }
}

extension Agent {
    var whoCanReach: Access { access.flatMap(Access.init) ?? .initial(Vendor.of(vendor)) }
}

extension Member {
    /// 是别人的 Bot 时，它的主人叫什么
    func owner(besides me: String) -> String? { kind == .agent && ownerId != nil && ownerId != me ? ownerName ?? "别人" : nil }

    /// 对这个 Agent 来说，发消息的是不是外人。同一个主人的本机 Agent 之间可以互相叫；云端的叫本机的也算外人
    func isOutsider(_ sender: Member?) -> Bool {
        if let sender, sender.id == ownerId { return false }
        return sender == nil || sender?.ownerId != ownerId || (Vendor.of(vendor).isLocal && !Vendor.of(sender?.vendor).isLocal)
    }
}

extension Conversation {
    /// 群里我叫不动的 Bot
    func deaf(to me: String) -> [Member] {
        members.filter { isClosed($0) && $0.isOutsider(member(me)) }
    }

    /// 外人找不到它：只听主人的、没开放单聊，或者要先问主人、主人却不在这个会话里
    private func isClosed(_ m: Member) -> Bool {
        m.kind == .agent && ((kind == "direct" && m.allowDirect != true) || m.access == "owner" || (m.access == "ask" && !members.contains { $0.id == m.ownerId }))
    }

    /// 这条消息叫了、却因为只听主人的而没收到的 Bot。named：是不是点了名
    func unreached(by m: Message) -> (bots: [Member], named: Bool) {
        let everyone = m.mentions.isEmpty && m.agentsNotNotified == "owner_only"
        guard m.card == nil, m.system == nil, everyone || !m.mentions.isEmpty else { return ([], false) }
        let sender = member(m.senderId)
        let bots = members.filter { x in
            isClosed(x) && x.id != m.senderId && (everyone || m.mentions.contains(x.id))
                && (m.forGuest == true || x.isOutsider(sender)) && !(m.deliveries ?? []).contains { $0.agentId == x.id }
        }
        return (bots, !everyone)
    }
}
