import SwiftUI

struct ChatsView: View {
    @Environment(Store.self) private var store
    @Environment(Router.self) private var router
    @Environment(Updates.self) private var updates
    @Environment(\.scenePhase) private var scene
    /// 一直没连上。打开 App 和回到前台时都要重连一下，很快就好的不用说
    @State private var offline = false

    var body: some View {
        @Bindable var router = router
        let chats = store.conversations.filter { $0.meeting == nil }
        NavigationStack(path: $router.path) {
            List {
                if let release = updates.notice { UpdateRow(release: release).plainRow() }
                if store.loaded, !chats.isEmpty, !chats.contains(where: \.isGroup) { StartRow().plainRow() }
                ForEach(chats) { c in
                    Button { router.path = [c.id] } label: { ConversationRow(conversation: c) }
                        .buttonStyle(RowStyle()).plainRow()
                }
            }
            .listStyle(.plain)
            .scrollContentBackground(.hidden)
            .background { Backdrop(live: store.running.first.map { Vendor.of($0.sender?.vendor).color }) }
            .refreshable { try? await store.refresh(reload: true) }
            .overlay { if store.loaded, chats.isEmpty { Welcome() } }
            // 写在标题里，不另起一行，免得列表上下跳
            .navigationTitle(offline ? "正在连接…" : "消息")
            .task(id: scene == .active && !store.connected) {
                offline = false
                guard scene == .active, !store.connected, (try? await Task.sleep(for: .seconds(2))) != nil else { return }
                offline = true
            }
            .toolbar {
                ToolbarItem(placement: .primaryAction) {
                    Menu("新建", systemImage: "plus") {
                        Button("拉个群做件事", systemImage: "person.3") { router.sheet = .start }
                        Button("接入新 Bot", systemImage: "sparkles") { router.sheet = .connect }
                        Button("发起聊天", systemImage: "bubble.left.and.bubble.right") { router.sheet = .newChat }
                        Button("添加朋友", systemImage: "person.badge.plus") { router.sheet = .addFriend }
                        Button("用邀请链接加入", systemImage: "link") { router.sheet = .join("") }
                    }
                }
            }
            .navigationDestination(for: String.self) { ChatView(id: $0).id($0) }
        }
    }
}

extension View {
    /// 列表里不要系统自带的边距、分隔线和底色
    func plainRow() -> some View {
        listRowInsets(.init(top: 0, leading: 0, bottom: 0, trailing: 0)).listRowSeparator(.hidden).listRowBackground(Color.clear)
    }
}

struct RowStyle: ButtonStyle {
    func makeBody(configuration: Configuration) -> some View {
        configuration.label
            .contentShape(.rect)
            .background(configuration.isPressed ? Theme.fill : .clear)
            .scaleEffect(configuration.isPressed ? 0.98 : 1)
            .animation(Theme.spring, value: configuration.isPressed)
    }
}

struct ConversationRow: View {
    @Environment(Store.self) private var store
    @Environment(Router.self) private var router
    var conversation: Conversation

    var body: some View {
        let c = conversation
        let unread = store.unread(c)
        let last = store.shown(c.id).last
        HStack(spacing: 14) {
            ConversationAvatar(conversation: c, size: 54)
            VStack(alignment: .leading, spacing: 4) {
                HStack(alignment: .firstTextBaseline) {
                    Text(c.title(for: store.me.id)).font(.headline).lineLimit(1)
                    Spacer()
                    Text(Format.listTime(c.lastAt)).font(.caption).foregroundStyle(Theme.secondary)
                }
                HStack(spacing: 6) {
                    if let machine = store.agent(c.other(than: store.me.id)?.id)?.machine {
                        // 预览再长也不能把它挤掉
                        MachineTag(name: machine).layoutPriority(1)
                    } else if let bot = c.other(than: store.me.id), bot.owner(besides: store.me.id) != nil {
                        BotTag(member: bot, me: store.me.id).layoutPriority(1)
                    }
                    preview(last)
                    Spacer(minLength: 0)
                    if unread > 0 {
                        Text("\(min(unread, 99))").font(.caption2.weight(.bold)).monospacedDigit().foregroundStyle(Theme.onSolid)
                            .contentTransition(.numericText())
                            .padding(.horizontal, 7).padding(.vertical, 3)
                            .background(Theme.solid, in: .capsule)
                            .transition(.scale.combined(with: .opacity))
                            .accessibilityLabel("\(unread) 条未读")
                    }
                }
            }
        }
        .padding(.horizontal, 20).padding(.vertical, 11)
        .contentShape(.rect)
    }

    @ViewBuilder private func preview(_ last: Message?) -> some View {
        let me = store.me.id
        let draft = router.drafts[conversation.id] ?? ""
        Group {
            if let ref = store.pending.first(where: { $0.conversation.id == conversation.id }), case .decision(let d)? = ref.message.card {
                Label(d.title, systemImage: "hand.raised.fill").foregroundStyle(Theme.amber)
            } else if let ref = store.running.first(where: { $0.conversation.id == conversation.id }), case .task(let t)? = ref.message.card {
                Label(t.steps.last?.label ?? t.title, systemImage: "sparkle").foregroundStyle(Vendor.of(ref.sender?.vendor).color).shimmer()
            } else if !draft.isEmpty {
                Text("草稿：\(draft)").foregroundStyle(Theme.link)
            } else if let last {
                let who = conversation.isGroup && last.system == nil ? (last.senderId == me ? "我：" : "\(conversation.member(last.senderId)?.name ?? "")：") : ""
                Text(who + (last.system.map { Format.system($0, conversation, me: me) } ?? Store.line(last))).foregroundStyle(Theme.secondary)
            } else {
                // 消息还没加载到，先把这一行占住，免得名字跳一下
                Text(" ")
            }
        }
        .font(.subheadline).lineLimit(1).labelIconToTitleSpacing(5)
    }
}

/// 有了 Bot 但还没拉过群的人，不知道接下来能做什么
private struct StartRow: View {
    @Environment(Router.self) private var router
    var body: some View {
        Button { router.sheet = .start } label: {
            HStack(spacing: 14) {
                VStack(alignment: .leading, spacing: 4) {
                    Text("拉个群，让它们一起做").font(.headline)
                    Text("几家一起答、一个做一个查、和朋友一起做").font(.subheadline).foregroundStyle(Theme.secondary)
                }
                Spacer(minLength: 0)
                Image(systemName: "chevron.right").font(.footnote.weight(.semibold)).foregroundStyle(Theme.secondary)
            }.padding(16).card(20)
        }.buttonStyle(RowStyle()).padding(.horizontal, 16).padding(.vertical, 8)
    }
}

private struct Welcome: View {
    @Environment(Router.self) private var router
    var body: some View {
        VStack(spacing: 18) {
            HStack(spacing: -14) {
                ForEach(Array(Vendor.list("muse", "grok", "duet").enumerated()), id: \.element) { i, v in
                    Avatar(name: v.label, id: v.id, kind: .agent, vendor: v.id, size: 72).rotationEffect(.degrees(Double(i - 1) * 9)).zIndex(i == 1 ? 1 : 0)
                }
            }
            Text("还没有人在这儿").font(.title2.bold())
            Text("先接入一个 Bot。Grok Bot、Muse、Dots、Duet\n在手机上就能接好。").multilineTextAlignment(.center).foregroundStyle(Theme.secondary)
            PrimaryButton(title: "接入 Bot", icon: "sparkles") { router.sheet = .connect }.frame(width: 220)
            Button("先看看能做什么") { router.sheet = .start }.font(.subheadline).foregroundStyle(Theme.link)
        }
    }
}
