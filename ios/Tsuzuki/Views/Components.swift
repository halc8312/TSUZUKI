import SwiftUI

/// エラーは、画面の上に短く出す。つながっているふりはしない。
func act(_ model: Model, _ work: @escaping () async throws -> Void) {
    Task {
        do { try await work() }
        catch { await MainActor.run { model.say(error.localizedDescription) } }
    }
}

struct ToastView: View {
    @Environment(Model.self) var model
    var body: some View {
        if let t = model.toast {
            Text(t).font(.callout).padding(.horizontal, 14).padding(.vertical, 10)
                .background(.thinMaterial, in: Capsule()).padding(.top, 8)
                .transition(.move(edge: .top).combined(with: .opacity))
                .task(id: t) { try? await Task.sleep(nanoseconds: 3_500_000_000); model.toast = nil }
        }
    }
}

/// 画面下部の入力欄。片手の親指で届く位置に固定する。
struct InputBar: View {
    let placeholder: String
    @Binding var text: String
    var busy: Bool = false
    let onSend: () -> Void
    @FocusState private var focused: Bool

    var body: some View {
        HStack(alignment: .bottom, spacing: 8) {
            TextField(placeholder, text: $text, axis: .vertical).lineLimit(1...4).focused($focused)
                .padding(.horizontal, 12).padding(.vertical, 10)
                .background(.quaternary, in: RoundedRectangle(cornerRadius: 18))
            Button { onSend(); focused = false } label: {
                Image(systemName: busy ? "hourglass" : "arrow.up.circle.fill").font(.system(size: 32))
            }.disabled(busy || text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
        }
        .padding(.horizontal, 12).padding(.vertical, 8)
        .background(.bar)
    }
}

struct StateBadge: View {
    let state: String
    let label: String
    var body: some View {
        Text(label).font(.caption2.bold()).padding(.horizontal, 8).padding(.vertical, 3)
            .background(StateStyle.color(state).opacity(0.15), in: Capsule()).foregroundStyle(StateStyle.color(state))
    }
}

struct CardBox<Content: View>: View {
    @ViewBuilder var content: () -> Content
    var body: some View {
        VStack(alignment: .leading, spacing: 6) { content() }
            .frame(maxWidth: .infinity, alignment: .leading)
            .padding(12).background(.background.secondary, in: RoundedRectangle(cornerRadius: 14))
    }
}

struct SectionHeader: View {
    let title: String
    var count: Int? = nil
    var body: some View {
        HStack { Text(title).font(.headline); if let count { Text("\(count)").foregroundStyle(.secondary) }; Spacer() }
            .padding(.top, 8)
    }
}

/// どの画面からもホームへ1操作で戻る
struct HomeButton: ToolbarContent {
    let nav: Nav
    var body: some ToolbarContent {
        ToolbarItem(placement: .topBarLeading) { Button { nav.home() } label: { Image(systemName: "house") } }
    }
}

// ── 確かさの印（凡例は初回に一度だけ） ──
enum Certainty {
    static func color(_ mark: String) -> Color {
        switch mark {
        case "unconfirmed", "detached": return .gray
        case "conflict": return .orange
        default: return .primary
        }
    }
    /// 無印＝確認済み／点線の下線＝推測／灰色＝未確認／橙＝食い違い
    static func text(_ s: String, mark: String) -> Text {
        var a = AttributedString(s)
        switch mark {
        case "inferred": a.underlineStyle = Text.LineStyle(pattern: .dot, color: .secondary)
        case "unconfirmed", "detached": a.foregroundColor = .gray
        case "conflict": a.foregroundColor = .orange
        default: break
        }
        return Text(a)
    }
    static func label(_ mark: String) -> String {
        switch mark {
        case "ok", "user": return "確認済み"
        case "inferred": return "推測"
        case "unconfirmed": return "未確認"
        case "conflict": return "食い違い"
        case "detached": return "根拠が外れました"
        default: return ""
        }
    }
}

struct LegendSheet: View {
    @Environment(\.dismiss) var dismiss
    var body: some View {
        VStack(alignment: .leading, spacing: 14) {
            Text("確かさの印").font(.headline)
            row(Text("無印"), "資料で確認済み")
            row(Certainty.text("点線の下線", mark: "inferred"), "推測")
            row(Certainty.text("灰色", mark: "unconfirmed"), "未確認")
            row(Certainty.text("橙", mark: "conflict"), "資料どうしが食い違う（両方を残してあります）")
            Button("わかった") { UserDefaults.standard.set(true, forKey: "legendSeen"); dismiss() }.buttonStyle(.borderedProminent)
        }
        .padding(24).presentationDetents([.medium])
    }
    private func row(_ t: Text, _ d: String) -> some View { HStack { t.frame(width: 100, alignment: .leading); Text(d).foregroundStyle(.secondary) } }
}

func dateLabel(_ ms: Double) -> String {
    let d = Date(timeIntervalSince1970: ms / 1000)
    let f = DateFormatter(); f.locale = Locale(identifier: "ja_JP"); f.dateFormat = "M月d日 H:mm"
    return f.string(from: d)
}
