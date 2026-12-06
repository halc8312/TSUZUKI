import Foundation
import UserNotifications
import UIKit

/// 通知（APNs）の登録と、通知からの画面遷移。サーバーが送るかどうかを決める。
final class PushRegistrar {
    static let shared = PushRegistrar()
    var model: Model?
    private(set) var deviceToken: String?

    func registerIfNeeded() async {
        let center = UNUserNotificationCenter.current()
        let view = UNNotificationAction(identifier: "view", title: "見る", options: [.foreground])
        let later = UNNotificationAction(identifier: "later", title: "あとで", options: [])
        center.setNotificationCategories([UNNotificationCategory(identifier: "TSUZUKI_ACTION", actions: [view, later], intentIdentifiers: [], options: [])])
        let granted = (try? await center.requestAuthorization(options: [.alert, .sound, .badge])) ?? false
        guard granted else { return }
        await MainActor.run { UIApplication.shared.registerForRemoteNotifications() }
        if let t = deviceToken { await upload(t) }
    }

    func didRegister(_ data: Data) {
        let t = data.map { String(format: "%02x", $0) }.joined()
        deviceToken = t
        Task { await upload(t) }
    }

    private func upload(_ token: String) async {
        guard let model, model.paired else { return }
        _ = try? await model.api.put("/api/device", ["apnsToken": .text(token)])
    }
}

final class AppDelegate: NSObject, UIApplicationDelegate, UNUserNotificationCenterDelegate {
    func application(_ application: UIApplication, didFinishLaunchingWithOptions launchOptions: [UIApplication.LaunchOptionsKey: Any]? = nil) -> Bool {
        UNUserNotificationCenter.current().delegate = self
        return true
    }
    func application(_ application: UIApplication, didRegisterForRemoteNotificationsWithDeviceToken deviceToken: Data) {
        PushRegistrar.shared.didRegister(deviceToken)
    }
    func userNotificationCenter(_ center: UNUserNotificationCenter, willPresent notification: UNNotification) async -> UNNotificationPresentationOptions {
        [.banner, .sound]
    }
    func userNotificationCenter(_ center: UNUserNotificationCenter, didReceive response: UNNotificationResponse) async {
        guard response.actionIdentifier != "later" else { return }
        if let caseId = response.notification.request.content.userInfo["caseId"] as? String {
            await MainActor.run { PushRegistrar.shared.model?.openCaseId = caseId }
        }
    }
}
