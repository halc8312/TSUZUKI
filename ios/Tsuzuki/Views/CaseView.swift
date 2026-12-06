import SwiftUI

struct CaseView: View {
    let caseId: String
    @Environment(Model.self) var model
    @Environment(Nav.self) var nav
    @State private var d: JSON = .null
    @State private var tab = 0
    @State private var text = ""
    @State private var sending = false
    @State private var showGoal = false
    @State private var showSleep = false
    @State private var showTemplate = false
    @State private var resumeAfterGoal = false
    @State private var opened = false

    var body: some View {
        let c = d["case"]
        VStack(spacing: 0) {
            if !d.isNull {
                header(c)
                bannerView(d["banner"], c)
                Picker("", selection: $tab) {
                    Text("経過").tag(0); Text("成果物").tag(1); Text("資料").tag(2); Text("概要").tag(3)
                }.pickerStyle(.segmented).padding(.horizontal, 12).padding(.vertical, 6)
                ScrollView {
                    VStack(alignment: .leading, spacing: 10) {
                        switch tab {
                        case 0: TimelineTab(d: d, caseId: caseId, reload: { await load() }, showSleep: { showSleep = true }, showTemplate: { showTemplate = true })
                        case 1: ArtifactsTab(d: d, caseId: caseId, reload: { await load() })
                        case 2: MaterialsTab(d: d, caseId: caseId, reload: { await load() })
                        default: OverviewTab(d: d, caseId: caseId, reload: { await load() }, showGoal: { showGoal = true }, showSleep: { showSleep = true })
                        }
                    }.padding(12)
                }
                InputBar(placeholder: "指示・相談する", text: $text, busy: sending) { send() }
            } else {
                ProgressView().frame(maxHeight: .infinity)
            }
        }
        .navigationTitle(c["title"].string).navigationBarTitleDisplayMode(.inline)
        .toolbar { HomeButton(nav: nav) }
        .task { await load(open: true) }
        .onChange(of: model.eventTick) { _, _ in
            if model.lastEvent["caseId"].string == caseId { Task { await load() } }
        }
        .sheet(isPresented: $showGoal, onDismiss: { if resumeAfterGoal { resumeAfterGoal = false; post("/api/cases/\(caseId)/resume") } }) {
            GoalSheet(caseId: caseId, onChange: { await load() })
        }
        .sheet(isPresented: $showSleep) { SleepSheet(caseId: caseId, onDone: { await load() }) }
        .sheet(isPresented: $showTemplate) { TemplateSaveSheet(caseId: caseId) }
    }

    private func load(open: Bool = false) async {
        do {
            d = try await model.api.get("/api/cases/\(caseId)\(open && !opened ? "?open=1" : "")")
            if open { opened = true }
        } catch { model.say(error.localizedDescription) }
    }
    private func post(_ path: String, _ body: JSON = [:]) {
        act(model) { _ = try await model.api.post(path, body); await load() }
    }
    private func send() {
        let t = text.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !t.isEmpty else { return }
        sending = true
        Task {
            defer { sending = false }
            do {
                let r = try await model.api.post("/api/cases/\(caseId)/instruct", ["text": .text(t)])
                text = ""
                if r["kind"].str == "asked" { tab = 0 }
                await load()
            } catch { model.say(error.localizedDescription) }
        }
    }

    // ── 目標札（常に最上部に固定。押すと目標札） ──
    private func header(_ c: JSON) -> some View {
        Button { showGoal = true } label: {
            HStack(alignment: .top) {
                VStack(alignment: .leading, spacing: 2) {
                    Text("目標：\(c["goal"]["purpose"].string)").font(.subheadline.bold()).foregroundStyle(.primary).lineLimit(2).multilineTextAlignment(.leading)
                    Text(c["conditionLine"].string).font(.caption).foregroundStyle(.secondary)
                }
                Spacer()
                if c["state"].string == "running" {
                    Button("止") { post("/api/cases/\(caseId)/stop") }.buttonStyle(.bordered).tint(.red)
                } else { StateBadge(state: c["state"].string, label: c["stateLabel"].string) }
            }.padding(.horizontal, 12).padding(.vertical, 8).background(.bar)
        }.buttonStyle(.plain)
    }

    private func bannerView(_ b: JSON, _ c: JSON) -> some View {
        VStack(alignment: .leading, spacing: 6) {
            if !b["text"].string.isEmpty { Text(b["text"].string).font(.callout) }
            if c["state"].string == "stopped", !b["detail"]["line"].string.isEmpty {
                Text("最後に済んだところ：\(b["detail"]["lastDone"].str ?? "まだありません")　残り：\(b["detail"]["remaining"].strings.joined(separator: "、"))").font(.caption).foregroundStyle(.secondary)
            }
            if !b["buttons"].array.isEmpty {
                ScrollView(.horizontal, showsIndicators: false) {
                    HStack { ForEach(b["buttons"].strings, id: \.self) { l in Button(l) { bannerAction(l, b) }.buttonStyle(.bordered) } }
                }
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading).padding(.horizontal, 12).padding(.vertical, 6)
        .background(StateStyle.color(c["state"].string).opacity(0.08))
    }

    private func bannerAction(_ label: String, _ b: JSON) {
        if let qid = b["qid"].str, !qid.isEmpty, label != "任せる", label != "あとで" {
            post("/api/cases/\(caseId)/answer", ["qid": .text(qid), "choice": .text(label)]); return
        }
        switch label {
        case "このまま始める": post("/api/cases/\(caseId)/start")
        case "止める": post("/api/cases/\(caseId)/stop")
        case "つづきから再開": post("/api/cases/\(caseId)/resume")
        case "条件を変えて再開": resumeAfterGoal = true; showGoal = true
        case "ここまでで終える": post("/api/cases/\(caseId)/finish")
        case "今すぐ起こす": post("/api/cases/\(caseId)/wake")
        case "任せる": post("/api/cases/\(caseId)/delegate")
        case "次の一手": post("/api/cases/\(caseId)/actions/propose"); tab = 0
        case "範囲を変える": showGoal = true
        case "別の方法": post("/api/cases/\(caseId)/retry")
        case "終える": post("/api/cases/\(caseId)/shelve")
        case "取り出す": post("/api/cases/\(caseId)/unshelve")
        default: break
        }
    }
}

struct SleepSheet: View {
    let caseId: String
    let onDone: () async -> Void
    @Environment(Model.self) var model
    @Environment(\.dismiss) var dismiss
    @State private var mode = 0
    @State private var date = Calendar.current.date(byAdding: .day, value: 7, to: Date()) ?? Date()
    @State private var eventText = ""

    var body: some View {
        NavigationStack {
            Form {
                Picker("起こす条件", selection: $mode) { Text("日付").tag(0); Text("出来事").tag(1) }.pickerStyle(.segmented)
                if mode == 0 { DatePicker("この日に起こす", selection: $date, in: Date()..., displayedComponents: .date) }
                else {
                    TextField("例：返信が来たら", text: $eventText)
                    Text("メールはまだつながっていません。出来事は、合図のURLか［今すぐ起こす］で伝えられます。").font(.caption).foregroundStyle(.secondary)
                }
                Section { Text("寝かせた案件は、起こす条件か本人の操作がない限り進みません。起きたときは通知します。").font(.caption).foregroundStyle(.secondary) }
            }
            .navigationTitle("寝かせる").toolbar {
                ToolbarItem(placement: .cancellationAction) { Button("閉じる") { dismiss() } }
                ToolbarItem(placement: .confirmationAction) {
                    Button("寝かせる") {
                        act(model) {
                            let body: JSON = mode == 0 ? ["until": .text(ISO8601DateFormatter().string(from: date))] : ["event": "signal", "text": .text(eventText.isEmpty ? "出来事" : eventText)]
                            _ = try await model.api.post("/api/cases/\(caseId)/sleep", body)
                            await onDone(); dismiss()
                        }
                    }
                }
            }
        }.presentationDetents([.medium])
    }
}
