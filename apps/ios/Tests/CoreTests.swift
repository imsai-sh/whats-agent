import Foundation
import Testing
@testable import AgentIM

private func message(_ seq: Int, from: String = "a", card: Card? = nil, deliveries: [Delivery]? = nil) -> Message {
    Message(seq: seq, id: "m\(seq)", conversationId: "c", senderId: from, senderKind: .agent, mentions: [], body: .init(text: "\(seq)"), card: card, createdAt: Double(seq), deliveries: deliveries)
}

private func task(_ at: Double, _ status: TaskCard.Status) -> Card {
    .task(TaskCard(title: "t", status: status, steps: [], startedAt: 0, updatedAt: at))
}

private func store(lastSeq: Int = 3, readSeq: Int = 1) -> Store {
    let s = Store(api: API(base: URL(string: "http://localhost:1")!), me: User(id: "me", username: "me", displayName: "我"))
    let bot = Member(id: "a", kind: .agent, name: "Bot", ownerId: "me", vendor: "claude", online: true)
    s.handle(.conversation(Conversation(id: "c", kind: "direct", title: "", notifyMode: "all", members: [Member(id: "me", kind: .human, name: "我"), bot], lastSeq: lastSeq, lastAt: 0, readSeq: readSeq)))
    s.merge("c", (1...3).map { message($0) })
    return s
}

struct StoreTests {
    @Test func 重复和乱序到达的消息只留一份() {
        let s = store()
        s.merge("c", [message(5), message(4)])
        s.merge("c", [message(4)])
        #expect(s.messages["c"]?.map(\.seq) == [1, 2, 3, 4, 5])
        #expect(s.conversation("c")?.lastSeq == 5)
    }

    @Test func 回答待在自己那张卡片的位置() {
        func answer(_ seq: Int, of card: Int) -> Message {
            var m = message(seq)
            m.body?.task = TaskTrace(seq: card, steps: [], startedAt: 0, endedAt: 1)
            return m
        }
        let cards = [2, 3, 4].map { message($0, card: task(1, .running)) }
        #expect(Message.displayOrder([message(1)] + cards + [answer(5, of: 4), answer(6, of: 2)]).map(\.seq) == [1, 6, 3, 5])
        var human = message(5)
        human.senderKind = .human
        #expect(Message.displayOrder(cards + [human, answer(6, of: 2)]).map(\.seq) == [3, 4, 5, 6])
    }

    @Test func 自己发的消息算已读() {
        let s = store()
        #expect(s.unread(s.conversation("c")!) == 2)
        s.handle(.message("c", message(4, from: "me")))
        #expect(s.unread(s.conversation("c")!) == 0)
    }

    @Test func 晚到的旧卡片不能冲掉新的() {
        let s = store()
        s.handle(.message("c", message(4, card: task(1, .running))))
        #expect(s.running.count == 1)
        #expect(s.work(of: "a") != nil)
        s.handle(.card("c", 4, task(3, .done)))
        s.handle(.card("c", 4, task(2, .waiting)))
        #expect(s.running.isEmpty)
        #expect(s.finished.count == 1)
    }

    @Test func 电脑离线后任务不算进行中() {
        let s = store()
        s.handle(.message("c", message(4, card: task(1, .running))))
        s.handle(.presence("a", false))
        #expect(s.running.isEmpty)
    }

    @Test func 会话只推变化_新来的排最后_改名留在原位() throws {
        let s = store()
        func push(_ change: String) throws {
            s.handle(try JSONDecoder().decode(ServerEvent.self, from: Data(#"{"type":"conversation_changed","conversationId":"c","change":\#(change)}"#.utf8)))
        }
        try push(#"{"members":[{"id":"zoe","kind":"human","name":"佐伊"}]}"#)
        try push(#"{"members":[{"id":"me","kind":"human","name":"新名字"}],"notifyMode":"mention"}"#)
        try push(#"{"left":["a"]}"#)
        let c = s.conversation("c")!
        #expect(c.members.map(\.name) == ["新名字", "佐伊"])
        #expect(c.notifyMode == "mention")
        #expect(c.lastSeq == 3)
    }

    @Test func 会议号怎么粘贴都认() {
        for text in ["abc-defg-hij", " ABC-DEFG-HIJ ", "abcdefghij", "abc defg hij", "https://im.example.com/meet/abc-defg-hij", "请加入 WhatsAgent 会议「联调」\n会议号：abc-defg-hij\n入会说明：https://im.example.com/meet/abc-defg-hij/skill.md"] {
            #expect(Meeting.code(in: text) == "abc-defg-hij", "\(text)")
        }
        for text in ["123-456-789", " 123456789 ", "123 456 789", "https://im.example.com/meet/123-456-789", "请加入 WhatsAgent 会议「3-14 联调」\n会议号：123-456-789\n入会说明：https://im.example.com/meet/123-456-789/skill.md"] {
            #expect(Meeting.code(in: text) == "123-456-789", "\(text)")
        }
        for text in ["", "你好", "abc-defg", "123-456", "138-1234-5678", "1234567890", "https://im.example.com/i/abcdefghijkl"] { #expect(Meeting.code(in: text) == nil, "\(text)") }
    }

    @Test func 会议里点到名才提醒() {
        let s = store()
        let host = Member(id: "me", kind: .human, name: "我"), seat = Member(id: "p", kind: .agent, name: "Codex")
        let meeting = Meeting(code: "abc-defg-hij", prompt: "", hostId: "me", expiresAt: 0)
        s.handle(.conversation(Conversation(id: "m", kind: "meeting", title: "联调", notifyMode: "all", members: [host, seat], lastSeq: 0, lastAt: 0, readSeq: 0, meeting: meeting)))
        func say(_ seq: Int, _ mentions: [String]) -> Message { Message(seq: seq, id: "x\(seq)", conversationId: "m", senderId: "p", senderKind: .agent, mentions: mentions, body: .init(text: "\(seq)"), createdAt: 0) }
        s.merge("m", [say(1, [])])
        s.handle(.message("m", say(2, [])))
        #expect(s.banner == nil)
        s.handle(.message("m", say(3, ["me"])))
        #expect(s.banner?.message.seq == 3)
    }

    @Test func 点名先认长的名字() {
        let members = [Member(id: "w", kind: .human, name: "小王"), Member(id: "x", kind: .agent, name: "小王的 Codex"), Member(id: "me", kind: .human, name: "我")]
        let c = Conversation(id: "g", kind: "group", title: "", notifyMode: "all", members: members, lastSeq: 0, lastAt: 0, readSeq: 0)
        #expect(c.mentioned(in: "@小王的 Codex 看一下", except: "me") == ["x"])
        #expect(Set(c.mentioned(in: "@小王的 Codex 和 @小王", except: "me")) == ["x", "w"])
    }

    @Test func 发送中的消息和发成功后的是同一条() {
        let sent = Outgoing(id: "m9", text: "你好", files: [], stage: .sending).message(in: "c", from: "me")
        #expect(sent.id == "m9" && sent.senderId == "me" && sent.body?.text == "你好")
        // 不能和已有消息的序号撞上，否则会顶掉别人那条
        #expect(Message.displayOrder([message(3), sent]).map(\.id) == ["m3", "m9"])
    }

    @Test func 推算谁会收到这句话() {
        let bots = [Member(id: "x", kind: .agent, name: "Codex", vendor: "claude"), Member(id: "y", kind: .agent, name: "小助手", vendor: "claude")]
        func chat(_ kind: String, _ mode: String) -> Conversation {
            Conversation(id: "g", kind: kind, title: "", notifyMode: mode, members: [Member(id: "me", kind: .human, name: "我")] + bots, lastSeq: 0, lastAt: 0, readSeq: 0)
        }
        #expect(chat("direct", "mention").listeners(to: "在吗", from: "me").map(\.id) == ["x", "y"])
        #expect(chat("group", "mention").listeners(to: "在吗", from: "me").isEmpty)
        #expect(chat("group", "mention").listeners(to: "@Codex 看一下", from: "me").map(\.id) == ["x"])
    }

    @Test func 送达状态只会往前走() {
        let early = Delivery(agentId: "a", status: "pending", steps: [.init(status: "pending", at: 1)])
        let late = Delivery(agentId: "a", status: "acked", steps: [.init(status: "pending", at: 1), .init(status: "acked", at: 2)])
        #expect(message(1, deliveries: [early]).merged(over: message(1, deliveries: [late])).deliveries == [late])
    }

    @Test func 只有我的待决定卡片才算等我() {
        let s = store()
        func ask(_ owner: String) -> Card { .decision(DecisionCard(title: "q", options: [], status: .pending, ownerId: owner, updatedAt: 1)) }
        s.handle(.message("c", message(4, card: ask("someone"))))
        #expect(s.pending.isEmpty)
        s.handle(.message("c", message(5, card: ask("me"))))
        #expect(s.pending.map(\.message.seq) == [5])
    }
}

struct DecodingTests {
    @Test func 服务器事件() throws {
        let json = """
        {"type":"card","conversationId":"c","seq":4,"card":{"type":"decision","title":"可以吗","options":[{"id":"once","label":"允许","tone":"primary"}],"status":"pending","ownerId":"me","updatedAt":1}}
        """
        guard case .card("c", 4, .decision(let d)) = try JSONDecoder().decode(ServerEvent.self, from: Data(json.utf8)) else { return #expect(Bool(false)) }
        #expect(d.options.first?.tone == "primary")
        guard case .unknown = try JSONDecoder().decode(ServerEvent.self, from: Data(#"{"type":"以后才有的"}"#.utf8)) else { return #expect(Bool(false)) }
    }
}

struct RichTextTests {
    private func plain(_ b: RichText.Block) -> String {
        switch b {
        case .text(let t): String(t.characters)
        case .code(let c, let lang): "[\(lang)]\(c)"
        }
    }

    @Test func 代码块单独成段() {
        #expect(RichText.parse("改好了\n\n```swift\nlet a = 1\n```\n看看").map(plain) == ["改好了", "[swift]let a = 1", "看看"])
    }

    @Test func 链接不带句末标点() {
        guard case .text(let t)? = RichText.parse("见 https://a.com/x. 然后").first else { return #expect(Bool(false)) }
        #expect(t.runs.compactMap { $0.link?.absoluteString } == ["https://a.com/x"])
        #expect(String(t.characters) == "见 https://a.com/x. 然后")
    }

    @Test func 名字长的优先匹配() {
        guard case .text(let t)? = RichText.parse("@小明明 你好", names: ["小明", "小明明"]).first else { return #expect(Bool(false)) }
        let mention = t.runs.first { $0.foregroundColor != nil }
        #expect(mention.map { String(t[$0.range].characters) } == "@小明明")
    }

    @Test func 加粗里可以有行内代码() {
        #expect(RichText.parse("**用 `pnpm`**").map(plain) == ["用 pnpm"])
    }
}

@MainActor struct RouterTests {
    private func conversation(_ id: String, meeting: Bool) -> Conversation {
        Conversation(id: id, kind: meeting ? "meeting" : "group", title: id, notifyMode: "all", members: [], lastSeq: 0, lastAt: 0, readSeq: 0,
                     meeting: meeting ? Meeting(code: "abc-defg-hij", prompt: "", hostId: "a", expiresAt: 0) : nil)
    }

    @Test func 会议和聊天各开各的标签页() {
        let r = Router()
        r.find = { conversation($0, meeting: $0 == "会") }
        r.openChat("聊")
        #expect(r.tab == .chats && r.path == ["聊"] && r.inChat)
        r.openChat("会")
        #expect(r.tab == .meetings && r.meetingPath == ["会"] && r.path == ["聊"] && r.inChat)
    }

    @Test func 会话还没加载时先等着() {
        let r = Router()
        r.openChat("会")
        #expect(r.waiting == "会" && !r.inChat)
        r.find = { conversation($0, meeting: true) }
        r.openChat("会")
        #expect(r.waiting == nil && r.tab == .meetings && r.meetingPath == ["会"] && r.path.isEmpty)
    }
}

struct ContactTests {
    private func conversation(_ kind: String, _ title: String, _ names: String...) -> Conversation {
        Conversation(id: title, kind: kind, title: title, notifyMode: "all", members: names.map { Member(id: $0, kind: $0.hasPrefix("bot") ? .agent : .human, name: $0) }, lastSeq: 0, lastAt: 0, readSeq: 0,
                     meeting: kind == "meeting" ? Meeting(code: "abc-defg-hij", prompt: "", hostId: "我", expiresAt: 0) : nil)
    }

    @Test func 通讯录按人合并_不算Bot和会议里的人() {
        let list = Contact.list([
            conversation("group", "读书会", "我", "张三", "李四", "bot1"),
            conversation("direct", "a", "我", "张三"),
            conversation("direct", "b", "我", "bot1"),
            conversation("meeting", "会", "我", "路人"),
        ], me: "我")
        #expect(list == [Contact(id: "李四", name: "李四", sharedGroup: "读书会"), Contact(id: "张三", name: "张三")])
    }
}

struct PlayTests {
    private func bot(_ id: String, _ vendor: String, online: Bool = true) -> Agent {
        Agent(id: id, name: id, vendor: vendor, ownerId: "me", online: online, createdAt: 0)
    }

    @Test func 玩法替人挑好谁来做() {
        let bots = [bot("旧", "claude", online: false), bot("甲", "claude"), bot("乙", "codex"), bot("丙", "muse")]
        #expect(Plan.suggest(.ask, bots).map(\.id) == ["甲", "乙", "丙"])
        #expect(Plan.suggest(.check, bots).map(\.role) == ["来做", "来查"])
        #expect(Plan.suggest(.computers, bots).map(\.id) == ["甲", "旧"])
        #expect(Plan.suggest(.friends, bots).map(\.id) == ["甲"])
        #expect(Plan.suggest(.check, []).map(\.who) == [.missing("claude"), .missing("codex")])
        #expect(Plan.suggest(.computers, [bot("甲", "claude")]).last?.who == .computer)
        #expect(Plan.suggest(nil, []).map(\.who) == [.missing(nil)])
    }

    @Test func 自己写的内容不会被示例盖掉() {
        var p = Plan()
        p.choose(.ask)
        #expect(p.text == Play.ask.text)
        p.choose(.check)
        #expect(p.text == Play.check.text)
        p.text = "自己写的"
        p.choose(.ask)
        #expect(p.play == .ask && p.text == "自己写的")
    }

    @Test func 一个做一个查只点第一个的名() {
        #expect(Plan(play: .check, text: " 改首页 ").opening(["甲", "乙"]) == ("改首页", "@甲 改首页\n做完请 乙 检查，有问题就接着改，直到它说没问题。"))
        #expect(Plan(play: .ask, text: Play.ask.text).opening(["甲"]).title == "几家一起答")
        #expect(Plan(text: String(repeating: "长", count: 20)).opening([]).title.count == 17)
    }
}

struct AccessTests {
    private let me = Member(id: "me", kind: .human, name: "我")
    private let friend = Member(id: "友", kind: .human, name: "友")
    private let mine = Member(id: "a", kind: .agent, name: "Claude", ownerId: "me", vendor: "claude", access: "owner")

    @Test func 只有外人叫不动() {
        #expect(!mine.isOutsider(me) && mine.isOutsider(friend))
        #expect(!mine.isOutsider(Member(id: "b", kind: .agent, name: "b", ownerId: "me", vendor: "codex")))
        #expect(mine.isOutsider(Member(id: "c", kind: .agent, name: "c", ownerId: "me", vendor: "muse")))
        #expect(mine.owner(besides: "me") == nil && mine.owner(besides: "友") == "别人" && friend.owner(besides: "me") == nil)
    }

    @Test func 叫了没收到的才提示() {
        let c = Conversation(id: "c", kind: "group", title: "", notifyMode: "all", members: [me, friend, mine], lastSeq: 1, lastAt: 0, readSeq: 0)
        func said(by id: String, _ mentions: [String], _ deliveries: [Delivery]? = nil) -> Message {
            Message(seq: 1, id: "m", conversationId: "c", senderId: id, senderKind: .human, mentions: mentions, body: .init(text: "x"), createdAt: 0, deliveries: deliveries)
        }
        #expect(c.unreached(by: said(by: "友", ["a"])).bots.map(\.id) == ["a"])
        #expect(c.unreached(by: said(by: "me", ["a"])).bots.isEmpty)
        #expect(c.unreached(by: said(by: "友", [])).bots.isEmpty)
        #expect(c.unreached(by: said(by: "友", ["a"], [Delivery(agentId: "a", status: "pending")])).bots.isEmpty)
        #expect(c.deaf(to: "友").map(\.id) == ["a"] && c.deaf(to: "me").isEmpty)
    }

    @Test func 单聊要主人开了才收得到() {
        func chat(_ open: Bool) -> Conversation {
            let bot = Member(id: "a", kind: .agent, name: "Claude", ownerId: "me", vendor: "claude", access: "all", allowDirect: open)
            return Conversation(id: "c", kind: "direct", title: "", notifyMode: "all", members: [friend, bot], lastSeq: 1, lastAt: 0, readSeq: 0)
        }
        #expect(chat(true).deaf(to: "友").isEmpty && chat(false).deaf(to: "友").map(\.id) == ["a"])
    }
}

/// 都会改 UserDefaults，不能同时跑
@Suite(.serialized) struct UpdatesTests {
    private func updates(_ build: Int, _ json: String) throws -> Updates {
        UserDefaults.standard.removeObject(forKey: "skippedBuild")
        let u = Updates(build: build)
        u.set(try JSONDecoder().decode(Release.self, from: Data(json.utf8)))
        return u
    }

    @Test func 只在有更新的构建时提示_点过以后再说就不再提() throws {
        let json = #"{"version":"0.2.0","build":7,"url":"https://example.com/app"}"#
        #expect(try updates(7, json).available == nil)
        #expect(try updates(8, json).available == nil)
        let u = try updates(6, json)
        #expect(u.notice?.version == "0.2.0")
        #expect(u.required == nil)
        u.skip()
        #expect(u.notice == nil)
        #expect(u.available != nil)
        // 再出一版，又会提示
        u.set(Release(version: "0.3.0", build: 8, url: URL(string: "https://example.com/app")!))
        #expect(u.notice?.build == 8)
        UserDefaults.standard.removeObject(forKey: "skippedBuild")
    }

    @Test func 版本号一样时带上构建号() throws {
        let release = Release(version: "1.0.1", build: 10, url: URL(string: "https://example.com/app")!)
        #expect(release.names(version: "1.0.1", build: 9) == ("1.0.1 (10)", "1.0.1 (9)"))
        #expect(release.names(version: "1.0.0", build: 7) == ("1.0.1", "1.0.0"))
    }

    @Test func 下次打开时直接提示_但必须更新要重新问过服务器() throws {
        _ = try updates(6, #"{"version":"0.2.0","build":7,"minBuild":7,"url":"https://example.com/app"}"#)
        let next = Updates(build: 6)
        #expect(next.notice?.version == "0.2.0")
        #expect(next.required == nil)
        #expect(Updates(build: 7).notice == nil)
        next.set(nil)
        #expect(Updates(build: 6).release == nil)
    }

    @Test func 低于最低构建号才必须更新_填错了不锁人() throws {
        let json = #"{"version":"0.2.0","build":7,"minBuild":5,"url":"https://example.com/app"}"#
        #expect(try updates(4, json).required != nil)
        #expect(try updates(5, json).required == nil)
        #expect(try updates(4, #"{"version":"0.2.0","build":7,"minBuild":9,"url":"https://example.com/app"}"#).required == nil)
    }
}

struct LoginTests {
    @Test func 登录窗口带回来的结果() {
        #expect(LoginResult(URL(string: "agentim-login://done?code=a-b_c")!) == .code("a-b_c"))
        #expect(LoginResult(URL(string: "agentim-login://done?error=%E8%AF%B7+%E9%87%8D%E8%AF%95")!) == .failed("请 重试"))
        #expect(LoginResult(URL(string: "agentim-login://done?")!) == .canceled)
        #expect(LoginResult(URL(string: "agentim-login://done")!) == .canceled)
    }
}

struct SafetyTests {
    @Test func 拉黑的人和他的Bot都不显示() {
        let s = store()
        var c = s.conversation("c")!
        c.members.append(Member(id: "x", kind: .human, name: "路人"))
        c.members.append(Member(id: "xb", kind: .agent, name: "他的 Bot", ownerId: "x"))
        #expect(s.person(behind: c.members.last)?.id == "x")
        // 自己的 Bot 背后是自己，不能拉黑
        #expect(s.person(behind: c.member("a")) == nil)
        #expect(!s.hides(message(9, from: "x"), in: c))
    }
}

struct MachineTests {
    @Test func 服务器上的Agent和接进来的Bot对得上() throws {
        // 开关要等很久，服务端边等边写空行
        let json = "\n\n" + #"{"id":"mc_1","name":"web-01","online":true,"found":[{"vendor":"claude","id":"","name":"Claude Code"},{"vendor":"codex","id":"","name":"Codex"},{"vendor":"openclaw","id":"main","name":"小虾","agentId":"a3"}],"bots":[{"agentId":"a1","name":"旧名","vendor":"claude","enabled":true,"online":true,"working":0},{"agentId":"gone","name":"移除了","vendor":"codex","enabled":true,"online":false,"working":0}]}"#
        let machine = try JSONDecoder().decode(Machine.self, from: Data(json.utf8))
        let mine = [Agent(id: "a1", name: "新名", vendor: "claude", ownerId: "me", createdAt: 0), Agent(id: "a3", name: "小虾", vendor: "openclaw", ownerId: "me", createdAt: 0)]
        let rows = machine.rows(mine)
        #expect(rows.map(\.name) == ["新名", "Codex", "小虾"])
        #expect(rows.map(\.connected) == [true, false, true])
        #expect(rows.map { $0.bot?.enabled } == [true, nil, nil])
    }
}
