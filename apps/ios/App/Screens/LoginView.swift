import AuthenticationServices
import SwiftUI

struct LoginView: View {
    @Environment(Session.self) private var session
    @State private var email = UserDefaults.standard.string(forKey: "email") ?? ""
    @State private var challenge: Session.Challenge?
    /// 用 Google、苹果账号登录的忙碌和出错状态
    @State private var runner = Runner()
    @State private var editingServer = false
    /// 站点没开启 Google、苹果登录时才显示邮箱登录
    @State private var emailOpen = false
    @State private var byEmail = false
    @FocusState private var focus: EmailForm.Field?
    @Environment(\.colorScheme) private var scheme
    @Environment(\.webAuthenticationSession) private var webLogin

    var body: some View {
        @Bindable var session = session
        ZStack {
            Backdrop()
            VStack(alignment: .leading, spacing: 0) {
                Constellation()
                    .frame(maxHeight: .infinity)
                    .opacity(focus == nil ? 1 : 0.35)
                Text(challenge == nil ? "你的 Agent，\n都在一个群里。" : "查收验证码")
                    .font(.system(size: 36, weight: .bold))
                    .contentTransition(.numericText())
                    // 应用商店审核员用演示账号登录的入口，写在审核备注里
                    .onLongPressGesture(minimumDuration: 2) { openEmail() }
                    .padding(.bottom, 8)
                Text(challenge == nil ? "手机上说一句，它们就开始干活。" : "已发到 \(email)")
                    .foregroundStyle(Theme.secondary)
                    .padding(.bottom, 22)
                if byEmail {
                    EmailForm(email: $email, challenge: $challenge, focus: $focus) { mail in
                        let c = try await session.requestCode(mail)
                        UserDefaults.standard.set(mail, forKey: "email")
                        return c
                    } submit: { try await session.verify(email: $0, challenge: $1, code: $2) }
                    if challenge == nil { quiet("通过 Google 或 Apple 登录") { byEmail = false; focus = nil } }
                } else {
                    accounts
                    if emailOpen { quiet("使用邮箱验证码登录", action: openEmail).disabled(runner.busy) }
                }
                Text(Pages.agreement(session.api?.base, "登录即表示同意"))
                    .font(.caption).foregroundStyle(Theme.secondary).tint(Theme.link).frame(maxWidth: .infinity).padding(.top, byEmail || emailOpen ? 2 : 20)
            }
            .padding(.horizontal, 24)
            .padding(.bottom, 12)
        }
        .animation(Theme.spring, value: challenge?.challenge)
        .animation(Theme.spring, value: byEmail)
        .animation(Theme.spring, value: emailOpen)
        .task(id: session.server) { emailOpen = await session.emailLoginOpen() }
        .animation(Theme.spring, value: runner.error)
        .animation(Theme.soft, value: focus)
        .overlay(alignment: .topTrailing) {
            Button("服务器", systemImage: "server.rack") { editingServer = true }
                .labelStyle(.iconOnly).buttonStyle(.glass).padding(.trailing, 20)
        }
        .alert("服务器地址", isPresented: $editingServer) {
            TextField("https://", text: $session.server).textInputAutocapitalization(.never).keyboardType(.URL)
            Button("好") {}
            Button("恢复默认") { session.server = Session.defaultServer }
        } message: { Text("默认连接打包时指定的站点") }
    }

    private func openEmail() {
        guard !runner.busy, !byEmail else { return }
        runner.error = nil; byEmail = true; focus = .email
    }

    /// 一个描边一个实心，免得两块黑叠在一起
    private var accounts: some View {
        VStack(spacing: 12) {
            Button { runner.run { try await session.signInWithGoogle { try await webLogin.authenticate(using: $0, callback: .customScheme(LoginResult.scheme), additionalHeaderFields: [:]) } } } label: {
                HStack(spacing: 7) {
                    Image("GoogleLogo").resizable().frame(width: 17, height: 17)
                    Text("通过 Google 继续").font(.system(size: 19, weight: .medium))
                }
                .foregroundStyle(.primary).frame(maxWidth: .infinity).frame(height: 50)
                .background(Color(light: 0xFFFFFF, dark: 0x131314), in: .capsule)
                .overlay { Capsule().strokeBorder(.primary.opacity(scheme == .dark ? 0.28 : 0.16)) }
                .contentShape(.capsule)
            }.buttonStyle(.plain)
            SignInWithAppleButton(.continue) { session.prepareApple($0) } onCompletion: { r in runner.run { try await session.finishApple(r) } }
                .signInWithAppleButtonStyle(scheme == .dark ? .white : .black).id(scheme)
                .frame(height: 50).clipShape(.capsule)
            ErrorText(text: runner.error)
        }
        .disabled(runner.busy)
        .transition(.opacity)
    }

    /// 次要的登录方式，只是一行小字
    private func quiet(_ title: String, action: @escaping () -> Void) -> some View {
        Button(title, action: action)
            .font(.footnote).foregroundStyle(Theme.secondary).buttonStyle(.plain)
            .frame(maxWidth: .infinity, minHeight: 44).contentShape(.rect)
            .padding(.top, 6)
    }
}

/// 填邮箱 → 填验证码。登录和绑定邮箱共用
struct EmailForm: View {
    enum Field { case email, code }
    @Binding var email: String
    @Binding var challenge: Session.Challenge?
    @FocusState.Binding var focus: Field?
    var request: (String) async throws -> Session.Challenge
    var submit: (_ email: String, _ challenge: String, _ code: String) async throws -> Void

    @State private var code = ""
    @State private var resendAt = Date.distantPast
    @State private var runner = Runner()

    var body: some View {
        VStack(spacing: 14) {
            if challenge == nil {
                TextField("邮箱", text: $email)
                    .keyboardType(.emailAddress).textContentType(.emailAddress)
                    .textInputAutocapitalization(.never).autocorrectionDisabled()
                    .submitLabel(.go).onSubmit(send)
                    .focused($focus, equals: .email)
                    .font(.title3)
                    .padding(.horizontal, 20).padding(.vertical, 16)
                    .glassEffect(.regular.interactive(), in: .capsule)
                    .transition(.blurReplace)
                ErrorText(text: runner.error)
                PrimaryButton(title: "获取验证码", icon: "arrow.right", busy: runner.busy, action: send).disabled(email.isEmpty)
            } else {
                CodeField(code: $code).focused($focus, equals: .code)
                    .transition(.blurReplace)
                    .onChange(of: code) { if code.count == 6 { verify() } }
                ErrorText(text: runner.error)
                HStack {
                    Button("换个邮箱") { challenge = nil; code = ""; runner.error = nil; focus = .email }
                    Spacer()
                    if runner.busy { ProgressView() }
                    Spacer()
                    TimelineView(.periodic(from: .now, by: 1)) { t in
                        let wait = Int(resendAt.timeIntervalSince(t.date).rounded(.up))
                        Button(wait > 0 ? "\(wait) 秒后重发" : "重新发送", action: send).disabled(wait > 0).monospacedDigit()
                    }
                }
                .font(.subheadline)
            }
        }
        .animation(Theme.spring, value: challenge?.challenge)
        .animation(Theme.spring, value: runner.error)
    }

    private func send() {
        runner.run {
            let mail = email.trimmingCharacters(in: .whitespaces).lowercased()
            let c = try await request(mail)
            (email, challenge, code) = (mail, c, "")
            resendAt = .now + Double(c.retryAfterSeconds)
            focus = .code
        }
    }

    private func verify() {
        guard let challenge else { return }
        runner.run {
            do { try await submit(email, challenge.challenge, code) } catch { code = ""; throw error }
        }
    }
}

/// 账号还没有邮箱的人（比如用苹果账号登录时隐藏了）可以绑一个
struct BindEmail: View {
    @Environment(Store.self) private var store
    @FocusState.Binding var focus: EmailForm.Field?
    @State private var email = ""
    @State private var challenge: Session.Challenge?

    var body: some View {
        VStack(spacing: 14) {
            Text(challenge == nil ? "绑定常用邮箱（推荐 Gmail），之后在电脑和网页上也能用它登录这个账号。" : "验证码已发到 \(email)")
                .font(.footnote).foregroundStyle(Theme.secondary).multilineTextAlignment(.center)
            EmailForm(email: $email, challenge: $challenge, focus: $focus, request: store.requestCode) { try await store.bindEmail($0, challenge: $1, code: $2) }
        }
    }
}

/// 六位验证码：一格一个数字，系统能自动填充
struct CodeField: View {
    @Binding var code: String
    @FocusState private var focused: Bool

    var body: some View {
        let digits = Array(code)
        TextField("", text: $code)
            .keyboardType(.numberPad).textContentType(.oneTimeCode)
            .focused($focused)
            .foregroundStyle(.clear).tint(.clear)
            .frame(height: 60)
            .accessibilityLabel("验证码")
            .overlay {
                GlassEffectContainer(spacing: 4) {
                    HStack(spacing: 8) {
                        ForEach(0..<6, id: \.self) { i in
                            Text(i < digits.count ? String(digits[i]) : " ")
                                .font(.system(size: 28, weight: .semibold, design: .rounded)).monospacedDigit()
                                .contentTransition(.numericText())
                                .frame(maxWidth: .infinity, minHeight: 60)
                                .glassEffect(i == digits.count ? .regular.tint(.primary.opacity(0.18)) : .regular, in: .rect(cornerRadius: 16))
                        }
                    }
                }
                .allowsHitTesting(false)
                .accessibilityHidden(true)
            }
            .animation(Theme.spring, value: code)
            .sensoryFeedback(.selection, trigger: code)
            .onChange(of: code) { _, new in
                let clean = String(new.filter(\.isNumber).prefix(6))
                if clean != new { code = clean }
            }
    }
}

/// 登录页上缓缓转动的一圈 Bot
private struct Constellation: View {
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    private let vendors = Vendor.list("grok", "claude", "muse", "codex", "dots", "openclaw", "duet", "hermes", "doubao", "orca")

    var body: some View {
        GeometryReader { geo in
            TimelineView(.animation(minimumInterval: 1 / 40, paused: reduceMotion)) { time in
                let t = time.date.timeIntervalSinceReferenceDate * 0.16
                ZStack {
                    ForEach(Array(vendors.enumerated()), id: \.element) { i, v in
                        let inner = i % 2 == 1
                        let a = Double(i / 2) / Double(vendors.count / 2) * 2 * .pi + (inner ? -t * 0.8 : t)
                        let depth = (sin(a) + 1) / 2
                        let r = geo.size.width * (inner ? 0.24 : 0.46)
                        Avatar(name: v.label, id: v.id, kind: .agent, vendor: v.id, size: inner ? 50 : 64)
                            .shadow(color: Theme.shadow.opacity(depth), radius: 14, y: 8)
                            .scaleEffect(0.5 + depth * 0.55)
                            .blur(radius: (1 - depth) * 3)
                            .opacity(0.35 + depth * 0.65)
                            .position(x: geo.size.width / 2 + cos(a) * r, y: geo.size.height / 2 + sin(a) * r * 0.55 + cos(a) * 34)
                            .zIndex(depth)
                    }
                }
            }
        }
        .accessibilityHidden(true)
    }
}
