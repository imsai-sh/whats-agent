import SwiftUI

/// 接入时的一行：选谁可以找它
struct AccessField: View {
    var vendor: Vendor
    @Binding var access: Access
    var body: some View {
        VStack(alignment: .leading, spacing: 6) {
            HStack {
                Text("谁可以找它")
                Spacer()
                Picker("谁可以找它", selection: $access) { ForEach(Access.allCases) { Text($0.label).tag($0) } }.labelsHidden()
            }
            Text(access.hint(vendor)).font(.footnote).foregroundStyle(Theme.secondary)
        }.frame(maxWidth: .infinity, alignment: .leading).padding(16).card()
    }
}

/// 接入后随时能改
struct AccessSettings: View {
    @Environment(Store.self) private var store
    var agent: Agent
    @State private var runner = Runner()

    var body: some View {
        let v = Vendor.of(agent.vendor)
        VStack(alignment: .leading, spacing: 14) {
            VStack(alignment: .leading, spacing: 4) {
                Text("谁可以找它").font(.headline)
                Text("包括群里的其他人，和他们的 Agent。").font(.footnote).foregroundStyle(Theme.secondary)
            }
            ForEach(Access.allCases) { a in
                let on = agent.whoCanReach == a
                Button { if !on { runner.run { try await store.setAccess(agent.id, a) } } } label: {
                    HStack(alignment: .top, spacing: 12) {
                        Image(systemName: on ? "checkmark.circle.fill" : "circle").font(.title3).foregroundStyle(on ? Theme.link : Theme.secondary.opacity(0.5))
                        VStack(alignment: .leading, spacing: 3) {
                            Text(a.label)
                            Text(a.hint(v)).font(.footnote).foregroundStyle(Theme.secondary).multilineTextAlignment(.leading)
                        }
                        Spacer(minLength: 0)
                    }.contentShape(.rect)
                }.buttonStyle(.plain).accessibilityAddTraits(on ? .isSelected : [])
            }
            ErrorText(text: runner.error)
        }
        .disabled(runner.busy).padding(16).card().sensoryFeedback(.selection, trigger: agent.access)
    }
}

/// 叫了只听主人的 Bot：它收不到，要说清楚。它的主人看到了可以顺手放行
struct UnreachedNote: View {
    @Environment(Store.self) private var store
    var m: Message
    var conversation: Conversation
    @State private var runner = Runner()

    var body: some View {
        let (bots, named) = conversation.unreached(by: m)
        // 没点名时说不清是在找谁，只在点了名时让主人放行
        let mine = bots.filter { $0.ownerId == store.me.id && (named || m.followUpTo == $0.id) }
        let others = bots.filter { !mine.contains($0) }
        if !bots.isEmpty {
            VStack(alignment: m.senderId == store.me.id ? .trailing : .leading, spacing: 5) {
                if !others.isEmpty { Text("\(others.map(\.name).joined(separator: "、")) 只听主人的，没有收到这条") }
                ForEach(mine) { x in
                    HStack(spacing: 8) {
                        Text("\(x.name) 只听你的，没有收到这条")
                        Button("改成先问我") { runner.run { try await store.setAccess(x.id, .ask, blocked: m) } }.buttonStyle(.plain).foregroundStyle(Theme.link).disabled(runner.busy)
                    }
                }
                ErrorText(text: runner.error)
            }.font(.caption).foregroundStyle(Theme.secondary)
        }
    }
}
