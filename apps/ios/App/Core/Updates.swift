import Foundation
import Observation
import StoreKit

/// 现在能装到的版本，由服务器公布（deploy/aliyun.mjs ios）
nonisolated struct Release: Codable, Equatable, Sendable {
    var version: String
    /// 构建号每次发布都递增，新旧只看它
    var build: Int
    /// 比这还旧的已经用不了，必须更新
    var minBuild: Int?
    /// TestFlight 或 App Store 的链接
    var url: URL

    /// 提示里怎么写新版和现在这版。版本号一样、只是构建号变了时，要带上构建号，不然看着是同一个版本
    func names(version: String = Updates.version, build: Int = Updates.build) -> (new: String, current: String) {
        self.version == version ? ("\(self.version) (\(self.build))", "\(version) (\(build))") : (self.version, version)
    }
}

/// 新版本检测：启动和回到前台时看一眼，最多每小时一次
@Observable
final class Updates {
    nonisolated static let version = Bundle.main.object(forInfoDictionaryKey: "CFBundleShortVersionString") as? String ?? ""
    nonisolated static let build = Int(Bundle.main.object(forInfoDictionaryKey: "CFBundleVersion") as? String ?? "") ?? 0

    let build: Int
    private(set) var release: Release?
    /// 点过「以后再说」的构建号，同一版不再提示
    private var skipped = UserDefaults.standard.integer(forKey: "skippedBuild")
    @ObservationIgnored private var checked: (server: URL, at: Date)?

    init(build: Int = Updates.build) {
        self.build = build
        // 上次查到的先用着，免得列表出来之后才在顶上插进一条
        release = UserDefaults.standard.data(forKey: "release").flatMap { try? JSONDecoder().decode(Release.self, from: $0) }
    }

    /// 有新版本
    var available: Release? { release.flatMap { $0.build > build ? $0 : nil } }
    /// 要在消息页提示的新版本
    var notice: Release? { available.flatMap { $0.build > skipped ? $0 : nil } }
    /// 太旧了，必须更新。最低构建号比新版还大是填错了，不能把人锁在外面
    var required: Release? { available.flatMap { ($0.minBuild ?? 0) > build && $0.minBuild! <= $0.build ? $0 : nil } }

    func check(_ api: API?, now: Date = .now) async {
        guard let api else { return }
        if let checked, checked.server == api.base, now.timeIntervalSince(checked.at) < 3600 { return }
        // 连不上就算了，下次回到前台再看
        guard let found = try? await api.release() else { return }
        checked = (api.base, now)
        // 从 App Store 装的，不能提示去装测试版
        if found.url.host() == "testflight.apple.com", await !Self.isBeta { return }
        set(found)
    }

    /// 是不是从 TestFlight 装的
    private static var isBeta: Bool {
        get async { (try? await AppTransaction.shared)?.unsafePayloadValue.environment == .sandbox }
    }

    func set(_ release: Release?) {
        self.release = release
        // 「必须更新」以服务器当时说的为准，不记下来
        var saved = release
        saved?.minBuild = nil
        UserDefaults.standard.set(saved.flatMap { try? JSONEncoder().encode($0) }, forKey: "release")
    }

    func skip() {
        guard let release else { return }
        skipped = release.build
        UserDefaults.standard.set(skipped, forKey: "skippedBuild")
    }
}
