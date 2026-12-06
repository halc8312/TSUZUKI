import Foundation
import Observation
import SwiftUI

/// アプリ全体の状態。データの正本はサーバーにあり、ここは表示用の控え。
@Observable
final class Model {
    let api = APIClient()
    var paired = false
    var offline = false
    var home: JSON = .null
    var lastEvent: JSON = .null          // サーバーからの即時配信（画面が自分で必要なら読み直す）
    var eventTick = 0
    var openCaseId: String? = nil        // 通知から開く案件
    var toast: String? = nil
    private var streamTask: Task<Void, Never>?

    init() {
        if let u = UserDefaults.standard.string(forKey: "serverURL"), let t = Keychain.load("deviceToken") {
            api.baseURL = URL(string: u)
            api.token = t
            paired = true
        }
    }

    func pair(serverURL: String, code: String) async throws {
        var s = serverURL.trimmingCharacters(in: .whitespacesAndNewlines)
        if !s.hasPrefix("http") { s = "https://" + s }
        guard let url = URL(string: s) else { throw APIError(message: "URLが正しくありません", status: 0) }
        api.baseURL = url
        let r = try await api.request("POST", "/api/pair", body: ["code": .text(code), "name": .text(deviceName())], authorized: false)
        guard let token = r["token"].str else { throw APIError(message: "ペアリングに失敗しました", status: 0) }
        api.token = token
        Keychain.save(token, for: "deviceToken")
        UserDefaults.standard.set(s, forKey: "serverURL")
        paired = true
        startStream()
        await refreshHome()
        await PushRegistrar.shared.registerIfNeeded()
    }

    func unpair() {
        streamTask?.cancel()
        Keychain.delete("deviceToken")
        UserDefaults.standard.removeObject(forKey: "serverURL")
        api.token = nil
        paired = false
        home = .null
    }

    private func deviceName() -> String {
        #if canImport(UIKit)
        return UIDevice.current.name
        #else
        return "iPhone"
        #endif
    }

    func refreshHome() async {
        do { home = try await api.get("/api/home"); offline = false }
        catch let e as APIError { if e.status == 0 { offline = true } else { toast = e.message } }
        catch { offline = true }
    }

    func startStream() {
        streamTask?.cancel()
        streamTask = Task { [weak self] in
            var delay: UInt64 = 1_000_000_000
            while !Task.isCancelled {
                guard let self else { return }
                do {
                    let bytes = try await self.api.stream()
                    self.offline = false
                    delay = 1_000_000_000
                    for try await line in bytes.lines {
                        guard line.hasPrefix("data: "), let d = line.dropFirst(6).data(using: .utf8),
                              let j = try? JSONDecoder().decode(JSON.self, from: d) else { continue }
                        self.lastEvent = j
                        self.eventTick += 1
                        await self.refreshHome()
                    }
                } catch {
                    self.offline = true
                }
                try? await Task.sleep(nanoseconds: delay)
                delay = min(delay * 2, 30_000_000_000)
            }
        }
    }

    func say(_ message: String) { toast = message }
}

/// 状態の表示ラベルと色
enum StateStyle {
    static func color(_ state: String) -> Color {
        switch state {
        case "running": return .blue
        case "your_turn": return .orange
        case "stopped": return .red
        case "sleeping": return .indigo
        case "complete": return .green
        case "partial": return .teal
        case "failed": return .gray
        default: return .secondary
        }
    }
}
