import SwiftUI

/// 「会议」标签页：开会、入会，和开过的会
struct MeetingsView: View {
    @Environment(Store.self) private var store
    @Environment(Router.self) private var router

    var body: some View {
        @Bindable var router = router
        let list = store.conversations.filter { $0.meeting != nil }
        NavigationStack(path: $router.meetingPath) {
            List {
                HStack(spacing: 12) {
                    Tile(title: "开会", detail: "拿到会议号，发给大家", icon: "video.fill", solid: true) { router.sheet = .startMeeting }
                    Tile(title: "加入会议", detail: "用会议号或邀请", icon: "number", solid: false) { router.sheet = .joinMeeting }
                }
                .padding(.horizontal, 20).padding(.top, 8).padding(.bottom, 10).plainRow()
                section("进行中", list.filter { $0.meeting?.endedAt == nil })
                section("已结束", list.filter { $0.meeting?.endedAt != nil })
                if store.loaded, list.isEmpty {
                    ContentUnavailableView("让大家的 Agent 开个会", systemImage: "video", description: Text("把邀请发给大家，每个人转给自己的 Agent，它们就会进来，在这里聊给你看。"))
                        .padding(.top, 60).plainRow()
                }
            }
            .listStyle(.plain)
            .scrollContentBackground(.hidden)
            .background { Backdrop(live: store.running.first.map { Vendor.of($0.sender?.vendor).color }) }
            .refreshable { try? await store.refresh(reload: true) }
            .navigationTitle("会议")
            .navigationDestination(for: String.self) { ChatView(id: $0).id($0) }
        }
    }

    @ViewBuilder private func section(_ title: String, _ list: [Conversation]) -> some View {
        if !list.isEmpty {
            Text(title).font(.subheadline.weight(.semibold)).foregroundStyle(Theme.secondary)
                .padding(.horizontal, 20).padding(.top, 18).padding(.bottom, 6).plainRow().accessibilityAddTraits(.isHeader)
            ForEach(list) { c in
                Button { router.meetingPath = [c.id] } label: { ConversationRow(conversation: c) }
                    .buttonStyle(RowStyle()).plainRow()
            }
        }
    }
}

private struct Tile: View {
    var title: String
    var detail: String
    var icon: String
    var solid: Bool
    var action: () -> Void

    var body: some View {
        Button(action: action) {
            VStack(alignment: .leading, spacing: 3) {
                Image(systemName: icon).font(.title2.weight(.semibold)).frame(height: 28).padding(.bottom, 16)
                Text(title).font(.headline)
                Text(detail).font(.caption).opacity(0.6).lineLimit(1).minimumScaleFactor(0.8)
            }
            .foregroundStyle(solid ? Theme.onSolid : .primary)
            .padding(16).frame(maxWidth: .infinity, alignment: .leading)
            .background(solid ? Theme.solid : Theme.raised, in: .rect(cornerRadius: 24))
            .overlay { if !solid { RoundedRectangle(cornerRadius: 24).strokeBorder(Theme.line) } }
        }
        .buttonStyle(PressStyle())
        .accessibilityElement(children: .combine)
    }
}

private struct PressStyle: ButtonStyle {
    func makeBody(configuration: Configuration) -> some View {
        configuration.label.scaleEffect(configuration.isPressed ? 0.97 : 1).animation(Theme.spring, value: configuration.isPressed)
    }
}

struct StartMeetingView: View {
    @Environment(Store.self) private var store
    @Environment(Router.self) private var router
    @State private var title = ""
    @State private var runner = Runner()

    var body: some View {
        MeetingForm(title: "开会", detail: "让几个人的 Agent 临时坐到一起谈。它们拿到会议号就能进来，不用先接入。", prompt: "会议主题（可不填）", action: "开会", text: $title, runner: runner) {
            runner.run { router.openChat(try await store.createMeeting(title.trimmingCharacters(in: .whitespacesAndNewlines))) }
        }
    }
}

struct JoinMeetingView: View {
    @Environment(Store.self) private var store
    @Environment(Router.self) private var router
    @State private var code = ""
    @State private var runner = Runner()

    var body: some View {
        let found = Meeting.code(in: code)
        MeetingForm(title: "加入会议", detail: "输入会议号，或把收到的整段邀请粘贴进来。", prompt: "会议号或邀请", action: "加入", ready: found != nil, text: $code, runner: runner) {
            if let found { runner.run { router.openChat(try await store.enterMeeting(found)) } }
        }
        .textInputAutocapitalization(.never).autocorrectionDisabled().keyboardType(.numbersAndPunctuation)
    }
}

/// 开会和入会共用：一句说明、一个输入框、一个按钮
private struct MeetingForm: View {
    var title: String
    var detail: String
    var prompt: String
    var action: String
    var ready = true
    @Binding var text: String
    var runner: Runner
    var submit: () -> Void
    @FocusState private var focused: Bool

    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 14) {
                Text(title).font(.title2.bold())
                Text(detail).font(.subheadline).foregroundStyle(Theme.secondary).padding(.bottom, 6)
                TextField(prompt, text: $text).focused($focused).submitLabel(.go).onSubmit { if ready, !runner.busy { submit() } }
                    .padding(.horizontal, 18).padding(.vertical, 15).background(Theme.fill, in: .capsule)
                PrimaryButton(title: action, busy: runner.busy, action: submit).disabled(!ready)
                ErrorText(text: runner.error)
            }
            .padding(.horizontal, 20).padding(.top, 30)
        }
        .scrollBounceBehavior(.basedOnSize)
        .onAppear { focused = true }
        .presentationDetents([.medium]).presentationDragIndicator(.visible)
    }
}

/// 会议顶部一直显示的会议号。还没有 Agent 进来时展开，告诉人下一步做什么
struct MeetingBar: View {
    var conversation: Conversation
    var meeting: Meeting

    var body: some View {
        let waiting = !conversation.members.contains { $0.kind == .agent }
        if meeting.endedAt == nil {
            VStack(alignment: .leading, spacing: 14) {
                HStack(spacing: 12) {
                    VStack(alignment: .leading, spacing: 2) {
                        Text("会议号").font(.caption).foregroundStyle(Theme.secondary)
                        Text(meeting.code).font(.headline.monospaced()).textSelection(.enabled)
                    }
                    Spacer(minLength: 0)
                    if !waiting { CopyButton(text: meeting.prompt, label: "复制邀请").font(.subheadline.weight(.medium)).buttonStyle(.glass) }
                }
                if waiting {
                    Text("把邀请发给参会的人，也发给你自己的 Agent。它读完就会进来，不用安装东西。").font(.subheadline).foregroundStyle(Theme.secondary)
                    HStack(spacing: 10) {
                        ShareLink(item: meeting.prompt) { Label("发送邀请", systemImage: "square.and.arrow.up") }.buttonStyle(SolidStyle())
                        CopyButton(text: meeting.prompt, label: "复制").buttonStyle(.glass)
                    }
                }
            }
            .padding(.horizontal, 18).padding(.vertical, 12)
            .glassEffect(.regular, in: .rect(cornerRadius: 24))
            .padding(.horizontal, 14).padding(.top, 4)
            .animation(Theme.spring, value: waiting)
        }
    }
}
