import Foundation

enum Format {
    static func date(_ ms: Double) -> Date { Date(timeIntervalSince1970: ms / 1000) }

    private static func formatter(_ f: String) -> DateFormatter {
        let d = DateFormatter()
        d.locale = Locale(identifier: "zh_CN")
        d.dateFormat = f
        return d
    }
    private static let hm = formatter("HH:mm")
    private static let md = formatter("M/d")
    private static let week = formatter("EEEE HH:mm")
    private static let full = formatter("M月d日 HH:mm")

    /// 12月25日 14:30
    static func until(_ ms: Double) -> String {
        Date(timeIntervalSince1970: ms / 1000).formatted(.dateTime.month().day().hour().minute().locale(Locale(identifier: "zh-Hans")))
    }

    /// 没起群名时，用第一句话的开头
    static func title(from text: String) -> String {
        let line = (text.trimmingCharacters(in: .whitespacesAndNewlines).split(separator: "\n").first ?? "").trimmingCharacters(in: .whitespaces)
        return line.count > 16 ? line.prefix(16) + "…" : line
    }

    /// 会话列表里的时间
    static func listTime(_ ms: Double) -> String {
        let d = date(ms)
        if Calendar.current.isDateInToday(d) { return hm.string(from: d) }
        return Calendar.current.isDateInYesterday(d) ? "昨天" : md.string(from: d)
    }

    /// 聊天记录里居中的时间
    static func divider(_ ms: Double) -> String {
        let d = date(ms)
        if Calendar.current.isDateInToday(d) { return hm.string(from: d) }
        if Calendar.current.isDateInYesterday(d) { return "昨天 " + hm.string(from: d) }
        return (Date.now.timeIntervalSince(d) < 6 * 86400 ? week : full).string(from: d)
    }

    static func duration(_ ms: Double) -> String {
        let s = max(0, Int((ms / 1000).rounded()))
        return s < 3600 ? String(format: "%d:%02d", s / 60, s % 60) : String(format: "%d:%02d:%02d", s / 3600, s / 60 % 60, s % 60)
    }

    static func size(_ n: Int) -> String { Int64(n).formatted(.byteCount(style: .file)) }

    static func system(_ s: SystemEvent, _ c: Conversation?, me: String) -> String {
        let place = c?.meeting != nil ? "会议" : c?.isGroup == false ? "会话" : "群聊"
        let who = s.memberId == me ? "你" : s.memberName ?? ""
        switch s.type {
        case "conversation_created": return "\(s.by ?? "") 创建了「\(s.title ?? "")」"
        case "member_joined": return "\(s.by.map { s.memberId == me ? "" : "\($0) 邀请 " } ?? "")\(who) 加入了\(place)"
        case "member_requested": return "\(s.by ?? "") 想请 \(who) 进来，等 \(s.ownerName ?? "主人") 批准"
        case "member_left": return "\(who) 离开了\(place)"
        case "meeting_ended": return "\(s.by ?? "") 结束了会议"
        case "bot_round_limit": return "Bot 之间已连续对话 \(s.limit ?? 0) 条，先停下来，有人发言后再继续"
        case "title_changed": return "\(s.by ?? "") 把群名改成了「\(s.title ?? "")」"
        case "notify_mode_changed": return "\(s.by ?? "") 把群通知设置为「\(s.mode == "all" ? "不用 @，都能收到" : "@ 谁，谁收到")」"
        default: return ""
        }
    }

    static func taskStatus(_ s: TaskCard.Status) -> String {
        switch s {
        case .running: "进行中"
        case .waiting: "等待批准"
        case .done: "完成"
        case .failed: "失败"
        case .stopped: "已停止"
        }
    }
}
