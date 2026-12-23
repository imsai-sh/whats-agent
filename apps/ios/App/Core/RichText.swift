import SwiftUI

/**
 Agent 常用 Markdown 回复。规则和网页版的 richText.ts 一致：
 只识别代码块、行内代码、加粗、标题、链接和 @ 点名，其余原样显示。
 */
enum RichText {
    enum Block: Hashable {
        case text(AttributedString)
        case code(String, lang: String)
    }

    private static let fence = try! NSRegularExpression(pattern: "```([\\w+#.-]*)[ \\t]*\\n([\\s\\S]*?)\\n?```[ \\t]*\\n?")

    static func parse(_ text: String, names: [String] = [], me: String? = nil, tint: Color = Theme.link) -> [Block] {
        var out: [Block] = []
        let ns = text as NSString
        var at = 0
        func plain(_ range: NSRange) {
            let s = ns.substring(with: range).trimmingCharacters(in: .newlines)
            if !s.isEmpty { out.append(.text(inline(s, names: names, me: me, tint: tint))) }
        }
        for m in fence.matches(in: text, range: NSRange(location: 0, length: ns.length)) {
            plain(NSRange(location: at, length: m.range.location - at))
            out.append(.code(ns.substring(with: m.range(at: 2)), lang: ns.substring(with: m.range(at: 1))))
            at = m.range.location + m.range.length
        }
        plain(NSRange(location: at, length: ns.length - at))
        return out
    }

    private static func inline(_ text: String, names: [String], me: String?, tint: Color) -> AttributedString {
        // 名字长的优先，避免 @小明明 只匹配到 @小明
        let mention = names.filter { !$0.isEmpty }.sorted { $0.count > $1.count }.map(NSRegularExpression.escapedPattern).joined(separator: "|")
        let pattern = [
            "`([^`\\n]+)`",
            "\\*\\*(\\S(?:[^\\n]*?\\S)?)\\*\\*",
            "^#{1,6} +([^\\n]+)",
            "\\[([^\\]\\n]+)\\]\\((https?://[^\\s)]+)\\)",
            "(https?://[^\\s<>\"'`，。；：！？、）】」》]+)",
        ].joined(separator: "|") + (mention.isEmpty ? "" : "|(@(?:\(mention)))")
        guard let re = try? NSRegularExpression(pattern: pattern, options: [.anchorsMatchLines, .caseInsensitive]) else { return AttributedString(text) }

        let ns = text as NSString
        var out = AttributedString()
        var at = 0
        func group(_ m: NSTextCheckingResult, _ i: Int) -> String? {
            guard i < m.numberOfRanges, m.range(at: i).location != NSNotFound else { return nil }
            return ns.substring(with: m.range(at: i))
        }
        func link(_ label: String, _ href: String) -> AttributedString {
            var a = AttributedString(label)
            a.link = URL(string: href)
            a.foregroundColor = tint
            a.underlineStyle = .single
            return a
        }
        for m in re.matches(in: text, range: NSRange(location: 0, length: ns.length)) {
            out += AttributedString(ns.substring(with: NSRange(location: at, length: m.range.location - at)))
            at = m.range.location + m.range.length
            if let code = group(m, 1) {
                var a = AttributedString(code)
                a.font = .system(.callout, design: .monospaced)
                a.backgroundColor = Theme.fill
                out += a
            } else if let bold = group(m, 2) ?? group(m, 3) {
                var a = inline(bold, names: names, me: me, tint: tint)
                a.inlinePresentationIntent = .stronglyEmphasized
                out += a
            } else if let label = group(m, 4), let href = group(m, 5) {
                out += link(label, href)
            } else if let raw = group(m, 6) {
                // 句末的英文标点不算链接的一部分
                let href = raw.replacing(/[.,;:!?)\]*]+$/, with: "")
                at -= (raw as NSString).length - (href as NSString).length
                out += link(href, href)
            } else if let name = group(m, 7) {
                var a = AttributedString(name)
                a.font = .body.weight(.semibold)
                a.foregroundColor = name == me.map { "@\($0)" } ? Theme.amber : tint
                out += a
            }
        }
        return out + AttributedString(ns.substring(from: at))
    }
}
