import AuthenticationServices
import SwiftUI

/// 站点上的几个说明页
enum Pages {
    static func url(_ base: URL?, _ path: String) -> URL { (base ?? URL(string: Session.defaultServer)!).appending(path: path) }

    /// 「继续即表示同意…」，条款和隐私政策能点开
    static func agreement(_ base: URL?, _ lead: String) -> AttributedString {
        (try? AttributedString(markdown: "\(lead)[使用条款](\(url(base, "terms")))和[隐私政策](\(url(base, "privacy")))")) ?? AttributedString(lead)
    }
}

/// 登录后第一次使用前：说清楚内容会交给谁，同意了才能用
struct ConsentView: View {
    @Environment(Session.self) private var session
    var agree: () -> Void

    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 26) {
                Text("开始之前").font(.system(size: 36, weight: .bold)).padding(.top, 48)
                item("sparkles", "Bot 背后是第三方 AI", "你发给 Bot 的消息和附件，以及它所在聊天的上下文，会交给它背后的服务商处理：Anthropic、OpenAI、Google、xAI、Meta、字节跳动、腾讯、DeepSeek，或你自己接入的其他服务。")
                item("hand.raised", "交给谁由你决定", "不接入 Bot，就不会有内容交给它们。随时可以在通讯录里移除 Bot。")
                item("shield", "对违规内容零容忍", "不能发布违法、色情、暴力、仇恨或骚扰别人的内容。长按消息可以举报，在聊天详情里可以拉黑。")
            }
            .padding(.horizontal, 28).frame(maxWidth: .infinity, alignment: .leading)
        }
        .scrollBounceBehavior(.basedOnSize)
        .safeAreaInset(edge: .bottom) {
            VStack(spacing: 12) {
                Text(Pages.agreement(session.api?.base, "点「同意并继续」，表示你同意把内容交给你接入的 Bot 的服务商，并同意"))
                    .font(.footnote).foregroundStyle(Theme.secondary).tint(Theme.link).multilineTextAlignment(.center)
                PrimaryButton(title: "同意并继续", icon: "arrow.right", action: agree)
                Button("不同意，退出登录") { Task { await session.logout() } }.font(.footnote).foregroundStyle(Theme.secondary).buttonStyle(.plain).frame(minHeight: 36)
            }.padding(.horizontal, 24).padding(.bottom, 8)
        }
        .background { Backdrop() }
    }

    private func item(_ icon: String, _ title: String, _ text: String) -> some View {
        HStack(alignment: .top, spacing: 16) {
            Image(systemName: icon).font(.title2).frame(width: 32).accessibilityHidden(true)
            VStack(alignment: .leading, spacing: 5) {
                Text(title).font(.headline)
                Text(text).font(.subheadline).foregroundStyle(Theme.secondary).lineSpacing(3)
            }
        }
    }
}

/// 要举报的是哪条消息，或者哪个成员
struct Reported: Hashable {
    var conversation: String
    var message: Message?
    var member: Member?
}

struct ReportView: View {
    @Environment(Store.self) private var store
    @Environment(\.dismiss) private var dismiss
    var target: Reported
    @State private var reason: String?
    @State private var block = false
    @State private var sent = false
    @State private var runner = Runner()

    private static let reasons = ["骚扰或威胁", "色情低俗", "仇恨或暴力", "垃圾信息或诈骗", "侵犯隐私或冒充他人", "其他"]

    var body: some View {
        let person = store.person(behind: target.member)
        NavigationStack {
            Group {
                if sent {
                    ContentUnavailableView {
                        Label("已收到举报", systemImage: "checkmark.circle")
                    } description: { Text("我们会在 24 小时内处理。" + (target.message == nil ? "" : "这条消息不再显示给你。")) } actions: { Button("好") { dismiss() }.buttonStyle(SolidStyle()) }
                } else {
                    List {
                        Section("有什么问题") {
                            ForEach(Self.reasons, id: \.self) { r in
                                Button { reason = r } label: {
                                    HStack { Text(r); Spacer(); if reason == r { Image(systemName: "checkmark").foregroundStyle(Theme.link) } }.contentShape(.rect)
                                }.foregroundStyle(.primary).accessibilityAddTraits(reason == r ? .isSelected : [])
                            }
                        }.listRowBackground(Theme.raised)
                        if let person {
                            Section { Toggle("同时拉黑 \(person.name)", isOn: $block) } footer: { Text("不再看到对方和对方的 Bot 的消息，对方也不能私聊你。") }.listRowBackground(Theme.raised)
                        }
                        if let e = runner.error { ErrorText(text: e).listRowBackground(Color.clear) }
                    }
                    .scrollContentBackground(.hidden)
                    .safeAreaInset(edge: .bottom) {
                        PrimaryButton(title: "提交举报", icon: "arrow.right", busy: runner.busy) {
                            runner.run {
                                try await store.report(target, reason: reason ?? "")
                                if block, let person { try await store.block(person.id) }
                                sent = true
                            }
                        }.disabled(reason == nil).padding(.horizontal, 20).padding(.bottom, 8)
                    }
                }
            }
            .background(Theme.ink)
            .navigationTitle(target.message == nil ? "举报 \(target.member?.name ?? "")" : "举报消息").navigationBarTitleDisplayMode(.inline)
            .toolbar { ToolbarItem(placement: .cancellationAction) { Button("关闭", systemImage: "xmark") { dismiss() } } }
        }
        .presentationDragIndicator(.visible)
    }
}

/// 我拉黑的人
struct BlockedView: View {
    @Environment(Store.self) private var store
    @State private var runner = Runner()

    var body: some View {
        List {
            ForEach(store.blocked) { u in
                HStack(spacing: 12) {
                    Avatar(u, size: 40)
                    Text(u.displayName)
                    Spacer()
                    Button("取消拉黑") { runner.run { try await store.unblock(u.id) } }.foregroundStyle(Theme.link).disabled(runner.busy)
                }
            }.listRowBackground(Theme.raised)
            if let e = runner.error { ErrorText(text: e).listRowBackground(Color.clear) }
        }
        .buttonStyle(.plain)
        .overlay { if store.blocked.isEmpty { ContentUnavailableView("没有拉黑任何人", systemImage: "person.slash") } }
        .scrollContentBackground(.hidden).background(Theme.ink)
        .navigationTitle("已拉黑的人").navigationBarTitleDisplayMode(.inline)
    }
}

/// 删除账号。先说清楚后果，再确认一次；用苹果账号登录的，还要请苹果确认，好撤销授权
struct DeleteAccountView: View {
    @Environment(Store.self) private var store
    @Environment(\.authorizationController) private var apple
    @State private var asking = false
    @State private var runner = Runner()

    var body: some View {
        List {
            Section {
                Label("账号、昵称和登录方式马上删除", systemImage: "person.crop.circle.badge.xmark")
                Label("你接入的 Bot 全部移除", systemImage: "sparkles")
                Label("私聊和只有你一个人的群整个删掉", systemImage: "bubble.left.and.bubble.right")
                Label("你和你的 Bot 在群里发过的内容会被抹掉", systemImage: "eraser")
            } header: { Text("删除账号后") } footer: { Text("马上生效，不能恢复。装在你电脑上的 Agent 和它们的文件不受影响。") }.listRowBackground(Theme.raised)
            Section {
                Button(role: .destructive) { asking = true } label: {
                    HStack { Text("删除账号"); Spacer(); if runner.busy { ProgressView() } }
                }.disabled(runner.busy)
            }.listRowBackground(Theme.raised)
            if let e = runner.error { ErrorText(text: e).listRowBackground(Color.clear) }
        }
        .scrollContentBackground(.hidden).background(Theme.ink)
        .navigationTitle("删除账号").navigationBarTitleDisplayMode(.inline)
        .confirmationDialog("确定删除账号？", isPresented: $asking, titleVisibility: .visible) {
            Button("永久删除", role: .destructive) {
                runner.run { try await store.deleteAccount(appleCode: store.appleRevoke ? await confirmWithApple() : nil) }
            }
        } message: { Text("所有内容都会删除，不能恢复。") }
    }

    private func confirmWithApple() async throws -> String? {
        do {
            guard case .appleID(let id) = try await apple.performRequest(ASAuthorizationAppleIDProvider().createRequest()) else { return nil }
            return id.authorizationCode.flatMap { String(data: $0, encoding: .utf8) }
        } catch let e as ASAuthorizationError where e.code == .canceled {
            throw CancellationError()
        } catch {
            throw APIError(status: 0, code: "apple", message: "没能向 Apple 确认，请再试一次")
        }
    }
}
