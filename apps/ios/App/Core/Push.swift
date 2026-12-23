import UIKit
import UserNotifications

/// 系统通知：向苹果要这台手机的标识，以及点通知打开对应的会话
final class AppDelegate: NSObject, UIApplicationDelegate, UNUserNotificationCenterDelegate {
    /// 拿到标识后交给谁
    static var onToken: (String) -> Void = { _ in }

    var onTap: ((String) -> Void)? {
        didSet {
            guard let onTap, let id = waiting else { return }
            waiting = nil
            onTap(id)
        }
    }
    /// 点通知启动 App 时，界面还没准备好：先记着
    private var waiting: String?

    func application(_ application: UIApplication, didFinishLaunchingWithOptions options: [UIApplication.LaunchOptionsKey: Any]? = nil) -> Bool {
        UNUserNotificationCenter.current().delegate = self
        return true
    }

    func application(_ application: UIApplication, didRegisterForRemoteNotificationsWithDeviceToken token: Data) {
        Self.onToken(token.map { String(format: "%02x", $0) }.joined())
    }

    func application(_ application: UIApplication, didFailToRegisterForRemoteNotificationsWithError error: any Error) {
        print("拿不到推送标识：\(error.localizedDescription)")
    }

    /// 不能写成 async 的那种：它会在后台线程收尾，系统要求在主线程，一点通知就崩
    nonisolated func userNotificationCenter(_ center: UNUserNotificationCenter, didReceive response: UNNotificationResponse, withCompletionHandler done: @escaping () -> Void) {
        let id = response.notification.request.content.userInfo["conversation"] as? String
        MainActor.assumeIsolated {
            guard let id else { return }
            if let onTap { onTap(id) } else { waiting = id }
        }
        done()
    }
}

enum Notices {
    private static var center: UNUserNotificationCenter { .current() }

    /// 这个会话已经看过了：通知中心里的也收掉
    static func clear(_ conversation: String) {
        Task {
            let ids = await center.deliveredNotifications().filter { $0.request.content.userInfo["conversation"] as? String == conversation }.map(\.request.identifier)
            if !ids.isEmpty { center.removeDeliveredNotifications(withIdentifiers: ids) }
        }
    }

    static func badge(_ count: Int) { center.setBadgeCount(count) }

    /// 没问过才会弹出询问。返回现在能不能发通知
    static func allowed(ask: Bool) async -> Bool {
        if ask { _ = try? await center.requestAuthorization(options: [.alert, .sound, .badge]) }
        return await center.notificationSettings().authorizationStatus == .authorized
    }
}
