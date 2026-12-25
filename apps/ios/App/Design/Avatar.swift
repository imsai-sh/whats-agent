import SwiftUI

struct Avatar: View {
    /// 登录页上没有
    @Environment(Store.self) private var store: Store?
    var name: String
    var id: String
    var kind: MemberKind = .human
    /// 人的头像编号
    var avatar: String?
    var vendor: String?
    var size: CGFloat = 44
    /// nil = 不显示在线状态
    var online: Bool?
    var working = false

    init(name: String, id: String, kind: MemberKind = .human, avatar: String? = nil, vendor: String? = nil, size: CGFloat = 44, online: Bool? = nil, working: Bool = false) {
        (self.name, self.id, self.kind, self.avatar, self.vendor, self.size, self.online, self.working) = (name, id, kind, avatar, vendor, size, online, working)
    }
    init(_ m: Member, size: CGFloat = 44, online: Bool? = nil, working: Bool = false) {
        self.init(name: m.name, id: m.id, kind: m.kind, avatar: m.avatar, vendor: m.vendor, size: size, online: online, working: working)
    }
    init(_ u: User, size: CGFloat = 44) {
        self.init(name: u.displayName, id: u.id, avatar: u.avatar, size: size)
    }
    init(_ a: Agent, size: CGFloat = 44, showOnline: Bool = false, working: Bool = false) {
        self.init(name: a.name, id: a.id, kind: .agent, vendor: a.vendor, size: size, online: showOnline ? a.isOnline : nil, working: working)
    }

    private static let palette: [UInt32] = [0x6B7F9E, 0x9E7468, 0x5F8A7C, 0x83789E, 0x9A8560, 0x94697A, 0x5E8794, 0x737A99]

    static func color(_ id: String) -> Color {
        let h = id.utf16.reduce(Int32(0)) { $0 &* 31 &+ Int32($1) }
        return Color(hex: palette[Int(h.magnitude) % palette.count])
    }

    private var tint: Color { kind == .agent ? Vendor.of(vendor).color : Self.color(id) }

    /// 图片还没取到时先显示名字首字
    private var photo: UIImage? { avatar.flatMap { store?.photos[$0] } }

    var body: some View {
        let shape = RoundedRectangle(cornerRadius: size * 0.3, style: .continuous)
        Group {
            if kind == .agent, Vendor.of(vendor).hasIcon {
                Image("Vendors/\(vendor!)").resizable().scaledToFill().scaleEffect(1.04)
            } else if let photo {
                Image(uiImage: photo).resizable().scaledToFill()
            } else {
                Text(name.trimmingCharacters(in: .whitespaces).prefix(1).uppercased())
                    .font(.system(size: size * 0.42, weight: .semibold, design: .rounded))
                    .foregroundStyle(.white)
                    .frame(maxWidth: .infinity, maxHeight: .infinity)
                    .background(kind == .agent ? Color(hex: 0x4A5568) : tint)
            }
        }
        .frame(width: size, height: size)
        .clipShape(shape)
        .overlay { shape.strokeBorder(Color.primary.opacity(0.08), lineWidth: 0.5) }
        .livingBorder(tint, radius: size * 0.3, active: working, width: max(1.5, size * 0.03))
        .overlay(alignment: .bottomTrailing) {
            if let online {
                Circle().fill(online ? Theme.green : Color(light: 0xA9A9B2, dark: 0x5C6577))
                    .frame(width: size * 0.25, height: size * 0.25)
                    .overlay { Circle().stroke(Theme.ink, lineWidth: max(1.5, size * 0.045)) }
                    .offset(x: size * 0.05, y: size * 0.05)
            }
        }
        .accessibilityHidden(true)
        .task(id: avatar) { if let avatar { store?.loadPhoto(avatar) } }
    }
}

/// 会话头像：私聊是对方，群聊用成员头像拼成
struct ConversationAvatar: View {
    @Environment(Store.self) private var store
    var conversation: Conversation
    var size: CGFloat = 52

    var body: some View {
        if let other = conversation.other(than: store.me.id) {
            let agent = store.agent(other.id)
            Avatar(other, size: size, online: other.kind == .agent ? agent?.isOnline ?? (other.online == true) : nil, working: store.work(of: other.id) != nil)
        } else {
            let busy = store.running.first { $0.conversation.id == conversation.id }?.sender
            let shown = Array((conversation.members.filter { $0.kind == .agent } + conversation.members.filter { $0.kind != .agent }).prefix(4))
            let tile = (size - 9) / 2
            LazyVGrid(columns: [GridItem(.fixed(tile), spacing: 3), GridItem(.fixed(tile), spacing: 3)], spacing: 3) {
                ForEach(shown) { Avatar($0, size: tile) }
            }
            .frame(width: size, height: size)
            .background(Theme.fill, in: .rect(cornerRadius: size * 0.3, style: .continuous))
            .livingBorder(Vendor.of(busy?.vendor).color, radius: size * 0.3, active: busy != nil, width: 2)
            .accessibilityHidden(true)
        }
    }
}

/// 列表里标出 Bot 在哪台机器上。太长时从中间省略，留住结尾的编号
struct MachineTag: View {
    var name: String

    var body: some View {
        HStack(spacing: 4) {
            Image(systemName: "desktopcomputer").font(.system(size: 10, weight: .semibold)).accessibilityHidden(true)
            Text(name).font(.caption.weight(.semibold)).lineLimit(1).truncationMode(.middle)
        }
        .foregroundStyle(.primary)
        .padding(.horizontal, 7).padding(.vertical, 2.5)
        .background(.primary.opacity(0.19), in: .rect(cornerRadius: 6))
    }
}

/// 太长的机器名省略中间，留住结尾的编号。和网页一致
nonisolated func shortMachine(_ name: String) -> String { name.count > 14 ? "\(name.prefix(6))…\(name.suffix(4))" : name }

/// 聊天页里的机器名只是补充说明：一行灰色小字，不抢名字和消息
struct MachineNote: View {
    var name: String

    var body: some View {
        Text(shortMachine(name)).font(.caption).foregroundStyle(Theme.secondary).lineLimit(1).truncationMode(.middle)
            .accessibilityLabel("在 \(name) 上运行")
    }
}

/// Bot 的名字，下面标出它在哪台机器上。云端的没有第二行
struct BotName: View {
    var name: String
    var machine: String?

    var body: some View {
        VStack(alignment: .leading, spacing: 2) {
            Text(name)
            if let machine { MachineNote(name: machine) }
        }.lineLimit(1)
    }
}

/// 名字后面的说明：别人的写「谁的 Bot」，自己的写是哪家的、在哪台机器上。名字和图标已经说清楚了就不显示
struct BotTag: View {
    var member: Member
    var me: String
    var machine: String?

    var body: some View {
        let label = Vendor.of(member.vendor).label
        let text = member.owner(besides: me).map { "\($0) 的 Bot" }
            ?? [member.name.contains(label) ? nil : label, machine.map(shortMachine)].compactMap(\.self).joined(separator: " · ")
        if !text.isEmpty { Text(text).font(.caption).foregroundStyle(Theme.secondary).lineLimit(1).truncationMode(.middle) }
    }
}
