import Foundation

/// 首页的几种玩法：帮人想好能让 Agent 做什么、谁来做。和 apps/web/src/lib/plays.ts 保持一致
enum Play: String, CaseIterable, Identifiable {
    case ask, check, computers, friends
    var id: Self { self }

    var title: String {
        switch self { case .ask: "几家一起答"; case .check: "一个做，一个查"; case .computers: "几台电脑一起干"; case .friends: "和朋友一起做" }
    }
    var hint: String {
        switch self {
        case .ask: "同一个问题，每家各答一份，对着看"
        case .check: "做完自动交给另一个检查，有问题再改"
        case .computers: "人在外面，家里和公司的电脑都听你的"
        case .friends: "各带各的 Agent 进群，边聊边做"
        }
    }
    var group: String {
        switch self { case .ask: "几家一起答"; case .check: "修登录页"; case .computers: "清理电脑"; case .friends: "一起做支付功能" }
    }
    var text: String {
        switch self {
        case .ask: "周末带爸妈去杭州玩两天，他们走不了太多路，怎么安排？"
        case .check: "登录页在手机上按钮会被键盘挡住，修一下。"
        case .computers: "各自看看下载文件夹里有哪些大文件可以删，先列出来，别动手。"
        case .friends: "我和朋友一起把支付功能接完：我这边做后端，朋友那边做前端。先列一下要分几步。"
        }
    }
}

/// 名单里的一个位置：已有的 Bot，或还没接入的
struct Slot: Identifiable, Hashable {
    enum Who: Hashable {
        case bot(Agent)
        /// 没接的那一家，nil 是随便哪家
        case missing(String?)
        case computer
    }
    var who: Who
    var role: String?

    var bot: Agent? { if case .bot(let a) = who { a } else { nil } }
    var id: String {
        switch who { case .bot(let a): a.id; case .missing(let v): "missing:\(v ?? "")"; case .computer: "computer" }
    }
}

/// 写到一半的内容。去接入 Bot 再回来，都还在
struct Plan: Hashable {
    var play: Play?
    var text = ""
    /// 自己增减过之后的名单，没动过时按玩法推荐
    var who: [String]?

    func slots(_ bots: [Agent]) -> [Slot] {
        guard let who else { return Self.suggest(play, bots) }
        return Self.withRoles(play, who.compactMap { id in bots.first { $0.id == id } }.map { Slot(who: .bot($0)) })
    }

    /// 点一个玩法，再点一次取消。自己写的内容不要被示例盖掉
    mutating func choose(_ p: Play) {
        let own = !text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty && !Play.allCases.contains { $0.text == text }
        let on = play == p
        self = Plan(play: on ? nil : p, text: own ? text : on ? "" : p.text)
    }

    /// 群名和第一句话
    func opening(_ names: [String]) -> (title: String, text: String) {
        let body = text.trimmingCharacters(in: .whitespacesAndNewlines)
        let line = (body.split(separator: "\n").first.map(String.init) ?? "").trimmingCharacters(in: .whitespaces)
        let title = play.flatMap { $0.text == body ? $0.group : nil } ?? (line.count > 16 ? line.prefix(16) + "…" : line)
        // 只 @ 第一个：两个都收到就会一起动手
        guard play == .check, names.count > 1 else { return (title, body) }
        return (title, "@\(names[0]) \(body)\n做完请 \(names[1]) 检查，有问题就接着改，直到它说没问题。")
    }

    private static func withRoles(_ play: Play?, _ slots: [Slot]) -> [Slot] {
        guard play == .check else { return slots }
        return zip(slots, ["来做", "来查"] + Array(repeating: nil, count: slots.count)).map { Slot(who: $0.who, role: $1) }
    }

    /// 替他挑好谁来做。在线的优先，不够的用「接入 X」补上
    static func suggest(_ play: Play?, _ bots: [Agent]) -> [Slot] {
        let usable = bots.filter { $0.setupPending != true }
        let ready = usable.filter(\.isOnline) + usable.filter { !$0.isOnline }
        let local = ready.filter { Vendor.of($0.vendor).isLocal }
        // 每家只要一个
        func perVendor(_ list: [Agent]) -> [Agent] { list.enumerated().filter { i, b in list.firstIndex { $0.vendor == b.vendor } == i }.map(\.element) }
        func fill(_ picked: [Agent], _ n: Int) -> [Slot] {
            let missing = ["claude", "codex"].filter { v in !picked.contains { $0.vendor == v } }
            return Array((picked.map { Slot(who: .bot($0)) } + missing.map { Slot(who: .missing($0)) }).prefix(max(n, picked.count)))
        }
        switch play {
        case .ask: return fill(Array(perVendor(ready).prefix(3)), 2)
        case .check: return withRoles(play, fill(Array(perVendor(local).prefix(2)), 2))
        case .computers:
            // 分不清谁在哪台电脑上：同一家接了几个，多半是几台电脑
            if let first = local.first(where: { b in local.contains { $0.id != b.id && $0.vendor == b.vendor } }) {
                return local.filter { $0.vendor == first.vendor }.prefix(3).map { Slot(who: .bot($0)) }
            }
            return fill(Array(local.prefix(1)), 1) + [Slot(who: .computer)]
        case .friends: return fill(Array((local.isEmpty ? ready : local).prefix(1)), 1)
        case nil: return ready.isEmpty ? [Slot(who: .missing(nil))] : perVendor(ready).prefix(3).map { Slot(who: .bot($0)) }
        }
    }
}
