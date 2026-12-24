import SwiftUI

/// 消息列表顶上的一条：有新版本
struct UpdateRow: View {
    @Environment(Updates.self) private var updates
    @Environment(\.openURL) private var openURL
    var release: Release

    var body: some View {
        let names = release.names()
        HStack(spacing: 12) {
            VStack(alignment: .leading, spacing: 2) {
                Text("有新版本 \(names.new)").font(.subheadline.weight(.semibold))
                Text("现在用的是 \(names.current)").font(.caption).foregroundStyle(Theme.secondary)
            }
            Spacer(minLength: 0)
            Button("更新") { openURL(release.url) }.font(.subheadline).buttonStyle(SolidStyle())
            Button("以后再说", systemImage: "xmark") { withAnimation(Theme.spring) { updates.skip() } }
                .labelStyle(.iconOnly).font(.footnote.weight(.semibold)).foregroundStyle(Theme.secondary)
                .frame(width: 32, height: 44).contentShape(.rect).buttonStyle(.plain)
        }
        .padding(.leading, 16).padding(.trailing, 8).padding(.vertical, 8)
        .card(18)
        .padding(.horizontal, 16).padding(.vertical, 6)
    }
}

/// 这一版已经用不了，只能更新
struct UpdateRequired: View {
    @Environment(\.openURL) private var openURL
    var release: Release

    var body: some View {
        let names = release.names()
        ContentUnavailableView {
            Label("需要更新", systemImage: "arrow.down.circle")
        } description: {
            Text("WhatsAgent \(names.current) 已经不能用了，请更新到 \(names.new)。登录和聊天记录都会保留。")
        } actions: {
            Button("更新") { openURL(release.url) }.buttonStyle(SolidStyle())
        }
        .background { Backdrop() }
    }
}

/// 「我」里的版本号。有新版本时点它更新
struct VersionRow: View {
    @Environment(Updates.self) private var updates
    @Environment(\.openURL) private var openURL

    var body: some View {
        LabeledContent("版本") {
            if let new = updates.available {
                Button("更新到 \(new.names().new)") { openURL(new.url) }.foregroundStyle(Theme.link)
            } else {
                Text("\(Updates.version) (\(Updates.build))").foregroundStyle(Theme.secondary)
            }
        }
    }
}
