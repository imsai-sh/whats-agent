import SwiftUI

@main
struct AgentIMApp: App {
    @State private var session = Session()
    @State private var router = Router()
    @State private var updates = Updates()
    @AppStorage(Appearance.key) private var appearance = Appearance.system
    @UIApplicationDelegateAdaptor private var delegate: AppDelegate

    var body: some Scene {
        WindowGroup {
            RootView()
                .environment(session)
                .environment(router)
                .environment(updates)
                .onChange(of: appearance, initial: true) { appearance.apply() }
                .onOpenURL { router.open($0) }
                .task {
                    LiveTask.clear()
                    delegate.onTap = { router.openChat($0) }
                    await session.restore()
                }
        }
    }
}

/// 从哪里都能打开某个页面
@Observable
final class Router {
    enum Tab: Hashable { case chats, meetings, contacts, me }
    enum Sheet: Identifiable, Hashable {
        case start, connect, newChat, startMeeting, joinMeeting, addFriend, inviteTo(String), center, bot(String), addMachine, machine(String), join(String), report(Reported)
        var id: Self { self }
    }

    var tab = Tab.chats
    /// 「消息」和「会议」各自打开着的会话
    var path: [String] = []
    var meetingPath: [String] = []
    /// 要打开、但还没加载到的会话。比如点通知启动 App 时
    private(set) var waiting: String?
    @ObservationIgnored var find: (String) -> Conversation? = { _ in nil }
    var sheet: Sheet?
    var drafts: [String: String] = [:]
    /// 「拉个群做件事」里写到一半的内容
    var plan = Plan()

    func openChat(_ id: String) {
        sheet = nil
        // 先得知道它是聊天还是会议，才知道去哪个标签页
        guard let c = find(id) else { return waiting = id }
        waiting = nil
        if c.meeting != nil {
            tab = .meetings
            if meetingPath != [id] { meetingPath = [id] }
        } else {
            tab = .chats
            if path != [id] { path = [id] }
        }
    }

    /// 正在看某个会话，标签栏是收起的
    var inChat: Bool {
        switch tab { case .chats: !path.isEmpty; case .meetings: !meetingPath.isEmpty; case .contacts, .me: false }
    }

    /// 换了账号，从头开始
    func reset() { (tab, path, meetingPath, waiting, sheet, drafts, plan) = (.chats, [], [], nil, nil, [:], Plan()) }

    /// agentim://c/<会话>
    func open(_ url: URL) {
        guard url.scheme == "agentim", url.host() == "c", url.pathComponents.count > 1 else { return }
        openChat(url.pathComponents[1])
    }
}

struct RootView: View {
    @Environment(Session.self) private var session
    @Environment(Router.self) private var router
    @Environment(Updates.self) private var updates
    @Environment(\.scenePhase) private var scene
    /// 哪个账号同意过使用条款和把内容交给 AI 服务商
    @AppStorage("consent") private var consent = ""

    var body: some View {
        ZStack {
            Theme.ink.ignoresSafeArea()
            if let release = updates.required {
                UpdateRequired(release: release)
            } else {
                switch session.phase {
                case .loading: Launching()
                case .signedOut: LoginView().transition(.opacity)
                case .signedIn(let store):
                    if consent == store.me.id {
                        MainView().environment(store).id(store.me.id).transition(.opacity.combined(with: .scale(1.04)))
                    } else {
                        ConsentView { withAnimation(Theme.soft) { consent = store.me.id } }.transition(.opacity)
                    }
                }
            }
        }
        .onChange(of: scene, initial: true) { if scene == .active { Task { await updates.check(session.api) } } }
        .animation(Theme.soft, value: stage)
        .onChange(of: stage) { old, new in if old == 1, new == 2 { router.reset() } }
    }

    private var stage: Int {
        switch session.phase { case .loading: 0; case .signedOut: 1; case .signedIn: 2 }
    }
}

private struct Launching: View {
    @Environment(Session.self) private var session

    var body: some View {
        if let error = session.startError {
            ContentUnavailableView {
                Label("连不上服务器", systemImage: "wifi.exclamationmark")
            } description: { Text(error) } actions: {
                Button("重试") { Task { await session.restore() } }.buttonStyle(SolidStyle())
                Button("退出登录", role: .destructive) { session.forget() }
            }
        } else {
            ProgressView()
        }
    }
}
