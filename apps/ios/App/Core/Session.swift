import AuthenticationServices
import CryptoKit
import Foundation
import Observation
import Security

/// 登录状态：服务器地址、令牌、当前账号
@Observable
final class Session {
    enum Phase { case loading, signedOut, signedIn(Store) }

    private(set) var phase: Phase = .loading
    /// 启动时连不上服务器：保留登录状态，让人重试
    private(set) var startError: String?

    static let defaultServer = Bundle.main.object(forInfoDictionaryKey: "ServerURL") as? String ?? "http://localhost:8787"
    var server: String {
        didSet { UserDefaults.standard.set(server, forKey: "server") }
    }

    init() {
        server = UserDefaults.standard.string(forKey: "server") ?? Self.defaultServer
    }

    var api: API? {
        let text = server.trimmingCharacters(in: .whitespacesAndNewlines).trimmingCharacters(in: ["/"])
        guard let url = URL(string: text), let scheme = url.scheme, ["http", "https"].contains(scheme), url.host() != nil else { return nil }
        return API(base: url)
    }

    private nonisolated struct Me: Decodable { var user: User; var email: String?; var apple: Bool?; var google: Bool?; var phoneOnly: Bool?; var appleRevoke: Bool? }
    private nonisolated struct Login: Decodable { var token: String }
    nonisolated struct Challenge: Decodable { var challenge: String; var retryAfterSeconds: Int }

    func restore() async {
        startError = nil
        guard var api, let token = Keychain.token else { return phase = .signedOut }
        api.token = token
        do {
            try await enter(api)
        } catch let e as APIError where e.status == 401 {
            Keychain.token = nil
            phase = .signedOut
        } catch {
            startError = error.localizedDescription
        }
    }

    private func connection() throws -> API {
        guard let api else { throw APIError(status: 0, code: "server", message: "服务器地址不正确") }
        return api
    }

    /// 站点要不要邮箱登录。问不到就当要，免得没有办法登录
    func emailLoginOpen() async -> Bool {
        nonisolated struct Methods: Decodable { var email: Bool }
        guard let api, let methods: Methods = try? await api.get("/auth/methods") else { return true }
        return methods.email
    }

    func requestCode(_ email: String) async throws -> Challenge {
        try await connection().send("POST", "/auth/email/request", ["email": .string(email)])
    }

    func verify(email: String, challenge: String, code: String) async throws {
        let api = try connection()
        try await signIn(api, api.send("POST", "/auth/email/verify", ["email": .string(email), "challenge": .string(challenge), "code": .string(code)]))
    }

    // MARK: 苹果账号

    /// 这次登录的随机数：给苹果的是哈希，给服务器的是原文，别人截到令牌也用不了
    private var nonce = ""

    func prepareApple(_ request: ASAuthorizationAppleIDRequest) {
        nonce = SymmetricKey(size: .bits256).withUnsafeBytes { Data($0) }.map { String(format: "%02x", $0) }.joined()
        request.requestedScopes = [.fullName, .email]
        request.nonce = SHA256.hash(data: Data(nonce.utf8)).map { String(format: "%02x", $0) }.joined()
    }

    func finishApple(_ result: Result<ASAuthorization, any Error>) async throws {
        let auth: ASAuthorization
        do { auth = try result.get() } catch let e as ASAuthorizationError where e.code == .canceled { return } catch {
            throw APIError(status: 0, code: "apple", message: "苹果登录没有完成。请确认这台手机已登录 Apple 账号，或换一种方式登录。")
        }
        guard let id = auth.credential as? ASAuthorizationAppleIDCredential, let token = id.identityToken.flatMap({ String(data: $0, encoding: .utf8) }) else { return }
        // 苹果只在第一次登录时给名字
        let name = id.fullName.map { PersonNameComponentsFormatter.localizedString(from: $0, style: .default) } ?? ""
        let api = try connection()
        try await signIn(api, api.send("POST", "/auth/apple", ["identityToken": .string(token), "nonce": .string(nonce), "displayName": .string(name)]))
    }

    // MARK: Google 账号

    /// 在系统的登录窗口里去 Google 登录。交给服务器的是凭据的哈希，换登录状态时才拿出原文：别人截到登录码也用不了
    func signInWithGoogle(_ open: (URL) async throws -> URL) async throws {
        let api = try connection()
        let verifier = SymmetricKey(size: .bits256).withUnsafeBytes { Data($0) }.base64URL
        let start = api.base.appending(path: "login/google").appending(queryItems: [.init(name: "app", value: Data(SHA256.hash(data: Data(verifier.utf8))).base64URL)])
        let back: URL
        do { back = try await open(start) } catch let e as ASWebAuthenticationSessionError where e.code == .canceledLogin { return } catch {
            throw APIError(status: 0, code: "google", message: "Google 登录没有完成，请再试一次，或改用其他方式。")
        }
        switch LoginResult(back) {
        case .canceled: return
        case .failed(let message): throw APIError(status: 0, code: "google", message: message)
        case .code(let code): try await signIn(api, api.send("POST", "/auth/browser", ["code": .string(code), "verifier": .string(verifier)]))
        }
    }

    private func signIn(_ api: API, _ login: Login) async throws {
        var api = api
        api.token = login.token
        Keychain.token = login.token
        try await enter(api)
    }

    private func enter(_ api: API) async throws {
        let me: Me = try await api.get("/me")
        var api = api
        api.userId = me.user.id
        let store = Store(api: api, me: me.user, email: me.email,
                          account: me.google == true ? "Google 账号" : me.apple == true ? "Apple 账号" : nil, phoneOnly: me.phoneOnly ?? (me.email == nil), appleRevoke: me.appleRevoke == true)
        store.onSessionEnd = { [weak self] in self?.leave() }
        phase = .signedIn(store)
        store.start()
        Task { await store.enablePush() }
    }

    func logout() async {
        guard case .signedIn(let store) = phase else { return }
        _ = try? await store.api.send("POST", "/auth/logout", as: Ignored.self)
        leave()
    }

    /// 服务器连不上时也能退出
    func forget() { leave() }

    private func leave() {
        if case .signedIn(let store) = phase { store.stop() }
        Keychain.token = nil
        phase = .signedOut
    }
}

/// 登录窗口带回来的地址：agentim-login://done?code=…，出错时是 error，点了取消两样都没有
nonisolated enum LoginResult: Equatable {
    static let scheme = "agentim-login"
    case code(String), failed(String), canceled

    init(_ url: URL) {
        let items = URLComponents(url: url, resolvingAgainstBaseURL: false)?.queryItems ?? []
        // 服务器按表单的写法编码，空格是加号
        func value(_ name: String) -> String? { items.first { $0.name == name }?.value?.replacing("+", with: " ") }
        if let code = value("code"), !code.isEmpty { self = .code(code) } else if let error = value("error"), !error.isEmpty { self = .failed(error) } else { self = .canceled }
    }
}

nonisolated extension Data {
    var base64URL: String { base64EncodedString().replacing("+", with: "-").replacing("/", with: "_").replacing("=", with: "") }
}

enum Keychain {
    private static let query: [CFString: Any] = [kSecClass: kSecClassGenericPassword, kSecAttrService: "agent-im", kSecAttrAccount: "session"]

    static var token: String? {
        get {
            var out: CFTypeRef?
            let q = query.merging([kSecReturnData: true]) { $1 }
            guard SecItemCopyMatching(q as CFDictionary, &out) == errSecSuccess, let data = out as? Data else { return nil }
            return String(data: data, encoding: .utf8)
        }
        set {
            SecItemDelete(query as CFDictionary)
            guard let newValue else { return }
            let item = query.merging([kSecValueData: Data(newValue.utf8), kSecAttrAccessible: kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly]) { $1 }
            SecItemAdd(item as CFDictionary, nil)
        }
    }
}
