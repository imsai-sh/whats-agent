import SwiftUI

struct MachineIcon: View {
    var size: CGFloat
    var body: some View {
        Image(systemName: "server.rack").font(.system(size: size * 0.4, weight: .medium))
            .frame(width: size, height: size).background(Theme.fill, in: .rect(cornerRadius: size * 0.28, style: .continuous))
            .accessibilityHidden(true)
    }
}

/// 给出安装命令，等服务器连上来，再直接在这里打开上面的 Agent。全程不用电脑
struct AddMachineView: View {
    @Environment(Store.self) private var store
    @Environment(\.dismiss) private var dismiss
    @Environment(Router.self) private var router
    @State private var before: Set<String>?
    @State private var install: Store.Install?
    @State private var copied = 0
    @State private var runner = Runner()

    private var added: Machine? { before.flatMap { old in store.machines.first { !old.contains($0.id) } } }

    var body: some View {
        ScrollView {
            VStack(spacing: 18) {
                MachineIcon(size: 76).padding(.top, 12)
                VStack(spacing: 8) {
                    Text(added.map { "「\($0.name)」已连上" } ?? "添加服务器").font(.title.bold()).multilineTextAlignment(.center)
                    Text(added == nil ? "在 Linux 服务器上运行一行命令，上面的 Agent 就能在手机上用。" : "打开开关就能用，以后在「通讯录」里管理。")
                        .font(.subheadline).foregroundStyle(Theme.secondary).multilineTextAlignment(.center)
                }
                if let added {
                    MachineAgents(machine: added)
                    PrimaryButton(title: "完成") { router.sheet = nil }
                } else {
                    waiting
                }
                ErrorText(text: runner.error)
            }
            .padding(.horizontal, 20).padding(.bottom, 30)
        }
        .background { Backdrop() }
        .navigationBarTitleDisplayMode(.inline)
        .animation(Theme.soft, value: added?.id)
        .sensoryFeedback(.success, trigger: added?.id) { _, new in new != nil }
        .sensoryFeedback(.selection, trigger: copied)
        .task {
            if before == nil { before = Set(store.machines.map(\.id)); renew() }
            // 推送断了也能等到
            while !Task.isCancelled, added == nil {
                try? await Task.sleep(for: .seconds(3))
                if !store.connected { try? await store.refresh() }
            }
        }
    }

    private func renew() { runner.run { install = try await store.machineCommand() } }

    @ViewBuilder private var waiting: some View {
        let command = install?.command ?? ""
        VStack(alignment: .leading, spacing: 12) {
            HStack {
                Text("安装命令").foregroundStyle(Theme.secondary)
                Spacer()
                if let install {
                    TimelineView(.periodic(from: .now, by: 1)) { t in
                        let left = install.expiresAt - t.date.timeIntervalSince1970 * 1000
                        if left > 0 { Text(Format.duration(left)).monospacedDigit().foregroundStyle(Theme.secondary) }
                        else { Button("换一条", action: renew).foregroundStyle(Theme.amber) }
                    }
                } else if runner.busy { ProgressView() } else { Button("重试", action: renew).foregroundStyle(Theme.amber) }
            }.font(.subheadline)
            Text(command.isEmpty ? " " : command).font(.system(.footnote, design: .monospaced)).lineSpacing(3).textSelection(.enabled)
        }.frame(maxWidth: .infinity, alignment: .leading).padding(16).card()
        if store.api.isPrivate {
            Text("现在连的是本机或局域网的站点，外面的服务器访问不到，连不上来。").font(.footnote).foregroundStyle(Theme.amber).frame(maxWidth: .infinity, alignment: .leading)
        }
        PrimaryButton(title: copied > 0 ? "已复制，再复制一次" : "复制命令", icon: "doc.on.doc.fill") {
            UIPasteboard.general.string = command
            copied += 1
        }.disabled(command.isEmpty)
        VStack(alignment: .leading, spacing: 12) {
            step(1, "打开服务器的终端：云厂商 App 或网页里的「远程连接」，或 SSH App")
            step(2, "用平时跑 Agent 的那个用户，粘贴运行")
            step(3, "回到这里，等它连上来")
        }.frame(maxWidth: .infinity, alignment: .leading).padding(16).card()
        Text("命令只能用一次。服务器上不用登录你的账号，也不用开放端口。").font(.footnote).foregroundStyle(Theme.secondary).frame(maxWidth: .infinity, alignment: .leading)
        if !command.isEmpty { ShareLink(item: command) { Label("发到别的设备", systemImage: "square.and.arrow.up").font(.subheadline.weight(.medium)) } }
    }

    private func step(_ n: Int, _ text: String) -> some View {
        HStack(alignment: .firstTextBaseline, spacing: 12) {
            Text("\(n)").font(.system(.footnote, design: .rounded).weight(.bold)).foregroundStyle(Theme.secondary).frame(width: 14)
            Text(text).font(.subheadline)
        }
    }
}

/// 一台服务器：开关上面的 Agent，改名，移除
struct MachineView: View {
    var id: String
    @Environment(Store.self) private var store
    @Environment(\.dismiss) private var dismiss
    @State private var runner = Runner()
    @State private var renaming = false
    @State private var removing = false
    @State private var newName = ""

    var body: some View {
        NavigationStack {
            Group {
                if let m = store.machines.first(where: { $0.id == id }) { content(m) } else { ContentUnavailableView("这台服务器已移除", systemImage: "server.rack") }
            }.closable()
        }.presentationDragIndicator(.visible)
    }

    private func content(_ m: Machine) -> some View {
        ScrollView {
            VStack(spacing: 18) {
                MachineIcon(size: 76).padding(.top, 12)
                VStack(spacing: 8) {
                    Button { newName = m.name; renaming = true } label: {
                        HStack(spacing: 8) {
                            Text(m.name).font(.title.bold())
                            Image(systemName: "pencil").font(.subheadline.weight(.semibold)).foregroundStyle(Theme.secondary)
                        }.contentShape(.rect)
                    }.buttonStyle(.plain).accessibilityLabel("给 \(m.name) 改名")
                    HStack(spacing: 7) {
                        Circle().fill(m.online ? Theme.green : Theme.secondary).frame(width: 8, height: 8)
                        Text(m.online ? "在线" : "离线，开机联网后会自动恢复").foregroundStyle(Theme.secondary)
                    }.font(.subheadline)
                }
                MachineAgents(machine: m)
                ErrorText(text: runner.error)
                Button("移除服务器", role: .destructive) { removing = true }.foregroundStyle(Theme.red).padding(.top, 8).disabled(runner.busy)
                    .confirmationDialog("移除「\(m.name)」？", isPresented: $removing, titleVisibility: .visible) {
                        Button("移除", role: .destructive) { runner.run { try await store.removeMachine(id); dismiss() } }
                    } message: { Text("从它接进来的 Bot 会断开，聊天记录还在。") }
            }
            .padding(.horizontal, 20).padding(.bottom, 30)
        }
        .background { Backdrop() }
        .alert("改名", isPresented: $renaming) {
            TextField("服务器名字", text: $newName)
            Button("取消", role: .cancel) {}
            Button("保存") { runner.run { try await store.renameMachine(id, newName) } }
        }
    }
}

private struct MachineAgents: View {
    @Environment(Store.self) private var store
    var machine: Machine
    @State private var open = false

    var body: some View {
        let rows = machine.rows(store.agents)
        let orca = rows.filter { $0.found.vendor == "orca" }
        let others = rows.filter { $0.found.vendor != "orca" }
        VStack(spacing: 0) {
            if rows.isEmpty {
                Text(machine.online ? "没找到 Agent。在服务器上装好并登录后，会自动出现。" : "连上后会列出上面的 Agent。")
                    .font(.subheadline).foregroundStyle(Theme.secondary).frame(maxWidth: .infinity, alignment: .leading).padding(.vertical, 14)
            }
            ForEach(others) { r in
                MachineAgentRow(machine: machine, row: r)
                if r.id != others.last?.id || !orca.isEmpty { Divider() }
            }
            // Orca 里常有很多 Bot，收进一组，点开才展开
            if !orca.isEmpty {
                Button { withAnimation(.snappy) { open.toggle() } } label: {
                    HStack(spacing: 12) {
                        Avatar(name: "Orca", id: "orca", kind: .agent, vendor: "orca", size: 40)
                        VStack(alignment: .leading, spacing: 2) {
                            Text("Orca").font(.headline)
                            Text("\(orca.count) 个 Bot").font(.caption).foregroundStyle(Theme.secondary)
                        }
                        Spacer(minLength: 8)
                        Image(systemName: "chevron.right").font(.footnote.weight(.semibold)).foregroundStyle(Theme.secondary).rotationEffect(.degrees(open ? 90 : 0))
                    }.padding(.vertical, 12).contentShape(.rect)
                }.buttonStyle(.plain).accessibilityValue(open ? "已展开" : "已收起")
                if open { ForEach(orca) { MachineAgentRow(machine: machine, row: $0).padding(.leading, 52) } }
            }
        }.padding(.horizontal, 16).card()
    }
}

private struct MachineAgentRow: View {
    @Environment(Store.self) private var store
    var machine: Machine
    var row: Machine.Row
    /// 正在切换到的状态。先拨过去，没成再弹回来
    @State private var target: Bool?
    @State private var note: String?
    /// 要发给 Orca Bot 的话
    @State private var prompt: String?
    @State private var copied = false
    @State private var asking = false
    @State private var runner = Runner()

    private var vendor: Vendor { .of(row.found.vendor) }
    private var on: Bool { row.bot?.enabled ?? false }
    private var inOrca: Bool { vendor.id == "orca" }

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            HStack(spacing: 12) {
                // 组里都是同一个图标，不重复显示
                if !inOrca { Avatar(name: row.name, id: row.id, kind: .agent, vendor: vendor.id, size: 40) }
                VStack(alignment: .leading, spacing: 2) {
                    Text(row.name).font(inOrca ? .body : .headline).lineLimit(1)
                    if !hint.isEmpty { Text(hint).font(.caption).foregroundStyle(row.bot?.error != nil && on ? Theme.amber : Theme.secondary).lineLimit(2) }
                }
                Spacer(minLength: 8)
                control
            }
            if let note, !(prompt != nil && row.connected) { Text(note).font(.footnote).foregroundStyle(Theme.amber) }
            if let prompt, !row.connected {
                Button(copied ? "已复制" : "复制提示词", systemImage: copied ? "checkmark" : "doc.on.doc") { UIPasteboard.general.string = prompt; copied = true }
                    .buttonStyle(.glass).font(.subheadline)
            }
            ErrorText(text: runner.error)
        }
        .padding(.vertical, inOrca ? 7 : 12)
        .confirmationDialog(vendor.isLocal ? "停用「\(row.name)」？" : "接入「\(row.name)」？", isPresented: $asking, titleVisibility: .visible) {
            if vendor.isLocal { Button("停用", role: .destructive) { apply(false) } } else { Button("接入") { apply(true) } }
        } message: {
            Text(vendor.isLocal ? "它还在干活。现在停用会中断它，重新启用后从头开始。"
                : "会给 \(vendor.label) 装上 WhatsAgent 插件，然后重启它的 Gateway，要等一两分钟。\(row.found.elsewhere.map { "它现在接在 \($0)，会改接到这里。" } ?? "")")
        }
    }

    @ViewBuilder private var control: some View {
        if vendor.isLocal {
            Toggle("启用 \(row.name)", isOn: Binding(get: { target ?? on }, set: { next in
                if !next, let n = row.bot?.working, n > 0 { asking = true } else { apply(next) }
            })).labelsHidden().tint(Theme.green).disabled(!machine.online || runner.busy)
        } else if row.connected {
            Image(systemName: "checkmark").foregroundStyle(Theme.green).accessibilityLabel("已接入")
        } else if runner.busy {
            ProgressView()
        } else {
            Button("接入") { if inOrca { apply(true) } else { asking = true } }.buttonStyle(.glass).font(.subheadline.weight(.medium)).disabled(!machine.online)
        }
    }

    private var hint: String {
        if runner.busy { return target == false ? "正在停用…" : "正在接入，别的先忙着…" }
        if inOrca { return row.connected ? "已接入" : "" }
        if !vendor.isLocal { return row.connected ? "已接入" : "\(vendor.label) 里的 Bot\(row.found.elsewhere.map { "，现在接在 \($0)" } ?? "")" }
        guard let bot = row.bot, bot.enabled else { return "未启用" }
        return bot.error ?? (bot.working > 0 ? "正在干活" : "已启用")
    }

    private func apply(_ next: Bool) {
        target = next
        note = nil
        prompt = nil
        copied = false
        runner.run {
            defer { target = nil }
            let r = if let bot = row.bot {
                try await store.operate(machine.id, ["agentId": .string(bot.agentId), "enabled": .bool(next)])
            } else {
                try await store.operate(machine.id, ["vendor": .string(row.found.vendor), "agent": .string(row.found.id)])
            }
            note = r.note
            prompt = r.prompt
        }
    }
}

extension View {
    /// 弹出页左上角的关闭按钮
    func closable() -> some View { modifier(Closable()) }
}

private struct Closable: ViewModifier {
    @Environment(\.dismiss) private var dismiss
    func body(content: Content) -> some View {
        content.toolbar { ToolbarItem(placement: .cancellationAction) { Button("关闭", systemImage: "xmark") { dismiss() } } }
    }
}
