import SwiftUI

enum Route: Hashable {
    case caseDetail(String)
    case allCases
    case settings
    case search
    case template(String)
    case panel(String)
    case artifact(String)
}

@Observable
final class Nav {
    var path: [Route] = []
    func home() { path.removeAll() }
}

@main
struct TsuzukiApp: App {
    @UIApplicationDelegateAdaptor(AppDelegate.self) var delegate
    @State private var model = Model()
    @State private var nav = Nav()

    var body: some Scene {
        WindowGroup {
            Group {
                if model.paired { RootView() } else { PairingView() }
            }
            .environment(model)
            .environment(nav)
            .task {
                PushRegistrar.shared.model = model
                if model.paired {
                    model.startStream()
                    await model.refreshHome()
                    await PushRegistrar.shared.registerIfNeeded()
                }
            }
        }
    }
}

struct RootView: View {
    @Environment(Model.self) var model
    @Environment(Nav.self) var nav

    var body: some View {
        @Bindable var nav = nav
        NavigationStack(path: $nav.path) {
            HomeView()
                .navigationDestination(for: Route.self) { r in
                    switch r {
                    case .caseDetail(let id): CaseView(caseId: id)
                    case .allCases: AllCasesView()
                    case .settings: SettingsView()
                    case .search: SearchView()
                    case .template(let id): TemplateDetailView(templateId: id)
                    case .panel(let id): PanelView(templateId: id)
                    case .artifact(let id): ArtifactView(artifactId: id)
                    }
                }
        }
        .overlay(alignment: .top) { ToastView() }
        .onChange(of: model.openCaseId) { _, id in
            if let id { nav.path = [.caseDetail(id)]; model.openCaseId = nil }
        }
    }
}

struct PairingView: View {
    @Environment(Model.self) var model
    @State private var url = UserDefaults.standard.string(forKey: "serverURL") ?? ""
    @State private var code = ""
    @State private var busy = false
    @State private var error: String?

    var body: some View {
        VStack(alignment: .leading, spacing: 16) {
            Spacer()
            Text("つづき").font(.largeTitle.bold())
            Text("一度決めた目標を、終わるまで手放さない。").foregroundStyle(.secondary)
            VStack(alignment: .leading, spacing: 6) {
                Text("サーバーのURL").font(.caption).foregroundStyle(.secondary)
                TextField("tsuzuki.example.com", text: $url).textInputAutocapitalization(.never).autocorrectionDisabled().keyboardType(.URL)
                    .padding(12).background(.quaternary, in: RoundedRectangle(cornerRadius: 10))
                Text("ペアリングコード（サーバーを起動したときに表示されます）").font(.caption).foregroundStyle(.secondary)
                TextField("6桁の数字", text: $code).keyboardType(.numberPad)
                    .padding(12).background(.quaternary, in: RoundedRectangle(cornerRadius: 10))
            }
            if let error { Text(error).foregroundStyle(.red).font(.callout) }
            Button {
                busy = true; error = nil
                Task {
                    do { try await model.pair(serverURL: url, code: code) } catch { self.error = error.localizedDescription }
                    busy = false
                }
            } label: { Text(busy ? "つないでいます…" : "つなぐ").frame(maxWidth: .infinity).padding(.vertical, 6) }
            .buttonStyle(.borderedProminent).disabled(busy || url.isEmpty || code.isEmpty)
            Spacer()
        }
        .padding(24)
    }
}
