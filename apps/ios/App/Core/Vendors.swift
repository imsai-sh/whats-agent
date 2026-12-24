import SwiftUI

/// 支持的 Agent 产品，和 packages/protocol 里的 VENDORS 对应，另加手机上接入要用的信息
struct Vendor: Identifiable, Hashable {
    /// 怎么从手机上接入
    enum Setup {
        /// 把提示词发给它，它自己连过来
        case prompt
        /// 同上，另外要验证唤醒邮箱
        case email
        /// 跑在主人电脑上，要装桌面版
        case desktop
        /// 在它所在的主机上装插件
        case gateway
        /// 只能由人把连接器配置填进它的电脑版
        case manual
    }

    let id: String
    let label: String
    let color: Color
    let setup: Setup
    var tagline = ""
    /// 手机上负责和它聊天的 App：名字和 App Store 编号
    var app: (name: String, id: String)?

    static func == (a: Vendor, b: Vendor) -> Bool { a.id == b.id }
    func hash(into h: inout Hasher) { h.combine(id) }

    /// 夹在中文里用的名字：英文名两边留空格，中文名不留
    var inline: String { label.first?.isASCII == true ? " \(label) " : label }
    var hasIcon: Bool { id != "custom" }
    var isLocal: Bool { setup == .desktop }
    var isGateway: Bool { setup == .gateway || setup == .desktop }
    var usesWebhook: Bool { ["grok", "dots", "duet", "custom"].contains(id) }

    static let all: [Vendor] = [
        Vendor(id: "grok", label: "Grok Bot", color: Color(light: 0x4A5468, dark: 0xDCE3EE), setup: .prompt, tagline: "手机上就能接", app: ("Grok Bot", "6794501026")),
        Vendor(id: "muse", label: "Muse", color: Color(light: 0x2F6FE0, dark: 0x4C8DFF), setup: .email, tagline: "手机上就能接", app: ("Muse", "6760173601")),
        Vendor(id: "dots", label: "Dots", color: Color(light: 0x1D7FC7, dark: 0x3FA9F5), setup: .prompt, tagline: "手机上就能接", app: ("ChatGPT", "6448311069")),
        Vendor(id: "duet", label: "Duet", color: Color(light: 0xC2572F, dark: 0xF08F6B), setup: .prompt, tagline: "手机上就能接", app: ("Claude", "6473753684")),
        Vendor(id: "claude", label: "Claude Code", color: Color(light: 0xC2572F, dark: 0xE8835F), setup: .desktop, tagline: "跑在你的电脑上"),
        Vendor(id: "codex", label: "Codex", color: Color(light: 0x5B59DE, dark: 0x7C7BFF), setup: .desktop, tagline: "跑在你的电脑上"),
        Vendor(id: "antigravity", label: "Antigravity", color: Color(light: 0x2F6FE0, dark: 0x5B9BFF), setup: .desktop, tagline: "跑在你的电脑上"),
        Vendor(id: "dsh", label: "DeepSeek Harness", color: Color(light: 0x3D5BDF, dark: 0x5D7BFF), setup: .desktop, tagline: "跑在你的电脑上"),
        Vendor(id: "workbuddy", label: "WorkBuddy", color: Color(light: 0x1E8F5E, dark: 0x3FCF8E), setup: .desktop, tagline: "跑在你的电脑上"),
        Vendor(id: "openclaw", label: "OpenClaw", color: Color(light: 0xD13C35, dark: 0xFF6A63), setup: .gateway),
        Vendor(id: "hermes", label: "Hermes", color: Color(light: 0x4A5468, dark: 0xC5CEDC), setup: .gateway),
        Vendor(id: "orca", label: "Orca", color: Color(light: 0x4F6B84, dark: 0x9FB6CC), setup: .prompt),
        Vendor(id: "doubao", label: "豆包", color: Color(light: 0x2B82C4, dark: 0x8FCBFF), setup: .manual),
        Vendor(id: "custom", label: "自定义", color: Color(light: 0x5B677B, dark: 0x9AA6BA), setup: .prompt),
    ]

    static func of(_ id: String?) -> Vendor { all.first { $0.id == id } ?? all.last! }
    static func list(_ ids: String...) -> [Vendor] { ids.map(of) }
}
