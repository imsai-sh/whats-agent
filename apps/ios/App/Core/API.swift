import Foundation

nonisolated struct APIError: LocalizedError {
    var status: Int
    var code: String
    var message: String
    var errorDescription: String? { message }
}

/// REST 接口。登录令牌放在请求头里，每个请求都写明"我以为自己是谁"，换账号时不会用错身份
nonisolated struct API: Sendable {
    let base: URL
    var token: String?
    var userId: String?

    /// 站点在本机或局域网里，外面的机器访问不到
    var isPrivate: Bool {
        guard let h = base.host() else { return false }
        return h == "localhost" || h.hasPrefix("127.") || h.hasPrefix("192.168.") || h.hasPrefix("10.") || h.hasSuffix(".local")
    }

    private static let session: URLSession = {
        let c = URLSessionConfiguration.default
        c.timeoutIntervalForRequest = 30
        c.waitsForConnectivity = false
        c.httpCookieStorage = nil
        c.urlCache = nil
        return URLSession(configuration: c)
    }()

    private func request(_ path: String, _ method: String) -> URLRequest {
        var r = URLRequest(url: URL(string: base.absoluteString + "/api" + path)!)
        r.httpMethod = method
        if let token { r.setValue("Bearer \(token)", forHTTPHeaderField: "Authorization") }
        if let userId { r.setValue(userId, forHTTPHeaderField: "X-Agent-User") }
        return r
    }

    private func run(_ r: URLRequest, body: Data? = nil) async throws -> Data {
        let data: Data, res: URLResponse
        do {
            (data, res) = if let body { try await Self.session.upload(for: r, from: body) } else { try await Self.session.data(for: r) }
        } catch is CancellationError {
            throw CancellationError()
        } catch let e as URLError where e.code == .cancelled {
            throw CancellationError()
        } catch {
            throw APIError(status: 0, code: "network", message: "连不上服务器，请检查网络")
        }
        let status = (res as? HTTPURLResponse)?.statusCode ?? 0
        guard (200..<300).contains(status) else {
            nonisolated struct Failure: Decodable { var error: String?; var message: String? }
            let f = try? JSONDecoder().decode(Failure.self, from: data)
            throw APIError(status: status, code: f?.error ?? "error", message: f?.message ?? "请求失败（\(status)）")
        }
        return data
    }

    @concurrent func get<T: Decodable & Sendable>(_ path: String, as: T.Type = T.self) async throws -> T {
        try JSONDecoder().decode(T.self, from: await run(request(path, "GET")))
    }

    @concurrent func data(_ path: String) async throws -> Data { try await run(request(path, "GET")) }

    /// 头像图片，不用登录就能取
    @concurrent func avatar(_ id: String) async throws -> Data { try await run(URLRequest(url: base.appending(path: "avatars/\(id)"))) }

    /// 现在能装到的 App 版本，不用登录。站点没公布时返回 nil
    @concurrent func release() async throws -> Release? {
        do {
            return try JSONDecoder().decode(Release.self, from: await run(URLRequest(url: base.appending(path: "download/ios.json"))))
        } catch let e as APIError where e.status == 404 { return nil }
    }

    /// 微信用户反馈群，不用登录。站点没有，或者二维码过期了，返回 nil
    @concurrent func group() async throws -> FeedbackGroup? {
        do {
            return try JSONDecoder().decode(FeedbackGroup.self, from: await run(URLRequest(url: base.appending(path: "download/group.json"))))
        } catch let e as APIError where e.status == 404 { return nil }
    }

    @concurrent func groupImage() async throws -> Data { try await run(URLRequest(url: base.appending(path: "download/group.png"))) }

    @discardableResult
    @concurrent func send<T: Decodable & Sendable>(_ method: String, _ path: String, _ json: [String: JSON] = [:], as: T.Type = T.self) async throws -> T {
        var r = request(path, method)
        r.setValue("application/json", forHTTPHeaderField: "Content-Type")
        return try JSONDecoder().decode(T.self, from: await run(r, body: JSONEncoder().encode(json)))
    }

    @concurrent func upload(_ path: String, _ data: Data, mime: String) async throws -> String {
        nonisolated struct Uploaded: Decodable { var id: String }
        var r = request(path, "POST")
        r.setValue(mime, forHTTPHeaderField: "Content-Type")
        r.timeoutInterval = 180
        return try JSONDecoder().decode(Uploaded.self, from: await run(r, body: data)).id
    }

    func socket() -> URLSessionWebSocketTask {
        var r = request("/ws", "GET")
        var c = URLComponents(url: r.url!, resolvingAgainstBaseURL: false)!
        c.scheme = base.scheme == "https" ? "wss" : "ws"
        r.url = c.url
        let ws = Self.session.webSocketTask(with: r)
        ws.maximumMessageSize = 16 * 1024 * 1024
        return ws
    }
}

/// 不关心返回内容的请求
nonisolated struct Ignored: Decodable, Sendable { init(from: Decoder) {} }

/// 请求体里用到的几种值
nonisolated enum JSON: Encodable, Sendable, ExpressibleByStringLiteral, ExpressibleByBooleanLiteral, ExpressibleByIntegerLiteral {
    case string(String), bool(Bool), int(Int), array([JSON]), object([String: JSON]), value(any Encodable & Sendable)

    init(stringLiteral v: String) { self = .string(v) }
    init(booleanLiteral v: Bool) { self = .bool(v) }
    init(integerLiteral v: Int) { self = .int(v) }

    func encode(to encoder: Encoder) throws {
        var c = encoder.singleValueContainer()
        switch self {
        case .string(let v): try c.encode(v)
        case .bool(let v): try c.encode(v)
        case .int(let v): try c.encode(v)
        case .array(let v): try c.encode(v)
        case .object(let v): try c.encode(v)
        case .value(let v): try v.encode(to: encoder)
        }
    }
}

nonisolated func randomId(_ prefix: String, bytes: Int = 12) -> String {
    let raw = Data((0..<bytes).map { _ in UInt8.random(in: 0...255) })
    return prefix + raw.base64EncodedString().replacing("+", with: "-").replacing("/", with: "_").replacing("=", with: "")
}
