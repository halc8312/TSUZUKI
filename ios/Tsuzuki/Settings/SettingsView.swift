import SwiftUI

struct SettingsView: View {
    @Environment(Model.self) var model
    @Environment(Nav.self) var nav
    @State private var settings: JSON = .null
    @State private var quietOn = false
    @State private var from = Calendar.current.date(bySettingHour: 22, minute: 0, second: 0, of: Date()) ?? Date()
    @State private var to = Calendar.current.date(bySettingHour: 7, minute: 0, second: 0, of: Date()) ?? Date()
    @State private var limitText = ""
    @State private var apnsText: String? = nil

    var body: some View {
        List {
            Section("AI") {
                NavigationLink("接続先（OpenAI・Claude・Gemini・DeepSeek・任意のモデル）") { ConnectionsView() }
            }
            Section("任せ方") {
                NavigationLink("先回り・読ませる範囲・外への行動") { DelegationEditor(caseId: nil) }
                NavigationLink("確認なしにする宛先（許可）") { GrantsView() }
            }
            Section("自分のこと") {
                NavigationLink("覚え書き") { MemoryView() }
                NavigationLink("型とパネルの棚") { TemplatesShelf() }
                NavigationLink("見本") { ExemplarsView() }
            }
            Section("通知") {
                if let t = apnsText { Text(t).font(.caption).foregroundStyle(.orange) }
                Toggle("静かな時間", isOn: $quietOn).onChange(of: quietOn) { _, _ in saveQuiet() }
                if quietOn {
                    DatePicker("から", selection: $from, displayedComponents: .hourAndMinute).onChange(of: from) { _, _ in saveQuiet() }
                    DatePicker("まで", selection: $to, displayedComponents: .hourAndMinute).onChange(of: to) { _, _ in saveQuiet() }
                    Text("この間の通知は、明けにまとめて1件で届きます。").font(.caption).foregroundStyle(.secondary)
                }
            }
            Section("利用の目安") {
                TextField("1案件あたりのトークン数（空欄なら置かない）", text: $limitText).keyboardType(.numberPad)
                Button("保存") { act(model) { _ = try await model.api.put("/api/settings/usage-limit", ["tokens": Int(limitText).map { JSON.num(Double($0)) } ?? .null]); model.say("保存しました") } }
                Text("近づくと、実績・残りの見積り・不明分と、「このまま仕上げる／範囲を狭める／止める」を出します。").font(.caption).foregroundStyle(.secondary)
            }
            Section("端末") {
                Button("このサーバーとのつながりを解除", role: .destructive) { model.unpair() }
            }
        }
        .navigationTitle("設定").toolbar { HomeButton(nav: nav) }
        .task {
            do {
                settings = try await model.api.get("/api/settings")
                if !settings["quiet"].isNull { quietOn = true
                    let f = DateFormatter(); f.dateFormat = "HH:mm"
                    if let a = f.date(from: settings["quiet"]["from"].string) { from = a }
                    if let b = f.date(from: settings["quiet"]["to"].string) { to = b } }
                if settings["usageLimit"].int > 0 { limitText = String(settings["usageLimit"].int) }
                apnsText = try await model.api.get("/api/connections")["apns"]["text"].str
            } catch { model.say(error.localizedDescription) }
        }
    }

    private func saveQuiet() {
        let f = DateFormatter(); f.dateFormat = "HH:mm"
        let body: JSON = quietOn ? ["quiet": ["from": .text(f.string(from: from)), "to": .text(f.string(from: to))]] : ["quiet": .null]
        act(model) { _ = try await model.api.put("/api/settings/quiet", body) }
    }
}

// ── 接続先：AI提供元・モデル・役割 ──
struct ConnectionsView: View {
    @Environment(Model.self) var model
    @State private var data: JSON = .null
    @State private var showAdd = false
    @State private var addModelFor: JSON? = nil

    var body: some View {
        List {
            Section {
                Text("日々の依頼ではAIを選ぶ必要はありません。最初にキーを1つ入れると、使える役割すべてに自動で割り当てます。").font(.caption).foregroundStyle(.secondary)
            }
            Section("接続先") {
                ForEach(data["providers"].array) { p in
                    VStack(alignment: .leading, spacing: 6) {
                        HStack { Text(p["name"].string).font(.subheadline.bold()); Spacer(); Text("キー …\(p["keyTail"].string)").font(.caption).foregroundStyle(.secondary) }
                        ForEach(p["models"].array) { m in
                            VStack(alignment: .leading, spacing: 2) {
                                Text(m["label"].string).font(.callout)
                                HStack { ForEach(m["caps"].strings, id: \.self) { c in Text(capLabel(c)).font(.caption2).padding(.horizontal, 6).padding(.vertical, 2).background(.quaternary, in: Capsule()) } }
                                let unc = m["note"]["unconfirmed"].strings
                                if !unc.isEmpty { Text("確認できず：\(unc.map(capLabel).joined(separator: "、"))").font(.caption2).foregroundStyle(.orange) }
                                if m["priceIn"].isNull { Text("料金：不明").font(.caption2).foregroundStyle(.secondary) }
                            }
                            .swipeActions { Button("削除", role: .destructive) { act(model) { _ = try await model.api.delete("/api/models/\(m["id"].string)"); await load() } } }
                        }
                        HStack {
                            Button("モデルを足す") { addModelFor = p }.font(.caption)
                            Spacer()
                            Button("接続先を消す", role: .destructive) { act(model) { _ = try await model.api.delete("/api/providers/\(p["id"].string)"); await load() } }.font(.caption)
                        }
                    }
                }
                Button("接続先を足す") { showAdd = true }
            }
            Section("役割ごとのモデル") {
                ForEach(data["roles"].array) { r in
                    VStack(alignment: .leading, spacing: 4) {
                        Text(r["label"].string).font(.subheadline.bold())
                        Text(r["use"].string).font(.caption).foregroundStyle(.secondary)
                        if !r["connected"].bool { Text(r["role"].string == "research" ? "未接続：検索できるモデルがありません。本人が渡した資料だけで進めます" : "未接続").font(.caption).foregroundStyle(.orange) }
                        Menu {
                            Button("つなげない") { assign(r["role"].string, nil) }
                            ForEach(r["options"].array) { o in
                                Button(o["label"].string + (o["selectable"].bool ? "" : "（\(o["reason"].string)）")) { assign(r["role"].string, o["modelId"].string) }.disabled(!o["selectable"].bool)
                            }
                        } label: {
                            Text(label(for: r)).font(.callout)
                        }
                    }
                }
            }
            Section("利用量（全体）") {
                let u = data["usage"]
                Text("呼び出し \(u["calls"].int)回　入力 \(u["inTokens"].int)　出力 \(u["outTokens"].int)").font(.caption)
                Text(u["cost"].isNull ? "金額：不明（料金が分からないモデルを使っています）" : "金額：約\(String(format: "%.2f", u["cost"].double))ドル（料金が分かる分のみ）").font(.caption).foregroundStyle(.secondary)
            }
            Section("つながっていないもの") {
                ForEach(data["connectors"].array.filter { !$0["connected"].bool }) { c in Text(c["text"].string).font(.caption).foregroundStyle(.secondary) }
                if let t = data["apns"]["text"].str { Text(t).font(.caption).foregroundStyle(.secondary) }
            }
        }
        .navigationTitle("接続先")
        .task { await load() }
        .sheet(isPresented: $showAdd) { AddProviderSheet(kinds: data["kinds"].array, onDone: { await load() }) }
        .sheet(item: $addModelFor) { p in NavigationStack { AddModelView(provider: p, available: nil, onDone: { await load() }) } }
    }

    private func label(for r: JSON) -> String {
        let id = r["assigned"].str
        return id.flatMap { id in r["options"].array.first(where: { $0["modelId"].string == id })?["label"].str } ?? "選ばれていません"
    }
    private func capLabel(_ c: String) -> String { ["text": "文章", "json": "構造化した出力", "search": "Web検索", "long": "長い入力"][c] ?? c }
    private func assign(_ role: String, _ id: String?) { act(model) { _ = try await model.api.put("/api/roles/\(role)", ["modelId": id.map { JSON.text($0) } ?? .null]); await load() } }
    private func load() async { do { data = try await model.api.get("/api/connections") } catch { model.say(error.localizedDescription) } }
}

struct AddProviderSheet: View {
    let kinds: [JSON]
    let onDone: () async -> Void
    @Environment(Model.self) var model
    @Environment(\.dismiss) var dismiss
    @State private var kind = "openai"
    @State private var name = ""
    @State private var baseUrl = ""
    @State private var apiKey = ""
    @State private var created: JSON? = nil
    @State private var busy = false

    var body: some View {
        NavigationStack {
            if let created {
                AddModelView(provider: ["id": created["providerId"], "kind": .text(kind)], available: created["available"].strings, onDone: { await onDone(); dismiss() })
            } else {
                Form {
                    Picker("提供元", selection: $kind) { ForEach(kinds) { k in Text(k["label"].string).tag(k["id"].string) } }
                    TextField("名前（任意）", text: $name)
                    if kind == "custom" { TextField("接続URL（OpenAI互換）例：https://…/v1", text: $baseUrl).textInputAutocapitalization(.never).keyboardType(.URL) }
                    SecureField("APIキー", text: $apiKey)
                    Text("キーはサーバーに暗号化して保存し、端末には残しません。画面には末尾4文字だけ出します。").font(.caption).foregroundStyle(.secondary)
                    if kind == "deepseek" || kind == "custom" { Text("この提供元にはWeb検索がないため、調査の役割には選べません。").font(.caption).foregroundStyle(.orange) }
                    Button(busy ? "つないでいます…" : "つぎへ") {
                        busy = true
                        act(model) { defer { busy = false }
                            created = try await model.api.post("/api/providers", ["kind": .text(kind), "name": .text(name), "baseUrl": .text(baseUrl), "apiKey": .text(apiKey)]) }
                    }.disabled(apiKey.isEmpty || busy || (kind == "custom" && baseUrl.isEmpty))
                }
                .navigationTitle("接続先を足す").toolbar { ToolbarItem(placement: .cancellationAction) { Button("閉じる") { dismiss() } } }
            }
        }.presentationDetents([.large])
    }
}

struct AddModelView: View {
    let provider: JSON
    let available: [String]?
    let onDone: () async -> Void
    @Environment(Model.self) var model
    @Environment(\.dismiss) var dismiss
    @State private var options: [String] = []
    @State private var modelName = ""
    @State private var label = ""
    @State private var priceIn = ""
    @State private var priceOut = ""
    @State private var declaredLong = false
    @State private var result: JSON? = nil
    @State private var busy = false

    var body: some View {
        Form {
            if let r = result {
                Section("接続テストの結果") {
                    ForEach(r["caps"].strings, id: \.self) { Label($0 == "long" ? "長い入力（申告・既知の値）" : capLabel($0), systemImage: "checkmark.circle").foregroundStyle(.green) }
                    ForEach(r["unconfirmed"].strings, id: \.self) { Label("\(capLabel($0))：確認できず", systemImage: "questionmark.circle").foregroundStyle(.orange) }
                    if let e = r["error"].str { Text(e).font(.caption).foregroundStyle(.red) }
                    Text("確かめられた能力だけを付けました。役割への割り当ては自動で行い、設定の「接続先」から変えられます。").font(.caption).foregroundStyle(.secondary)
                }
                Button("完了") { Task { await onDone(); dismiss() } }
            } else {
                if !options.isEmpty {
                    Picker("モデル", selection: $modelName) { Text("選んでください").tag(""); ForEach(options, id: \.self) { Text($0).tag($0) } }
                }
                TextField("モデル名（一覧にないとき・手入力）", text: $modelName).textInputAutocapitalization(.never).autocorrectionDisabled()
                TextField("表示名（任意）", text: $label)
                Section("料金（任意・100万トークンあたりのドル）") {
                    TextField("入力", text: $priceIn).keyboardType(.decimalPad)
                    TextField("出力", text: $priceOut).keyboardType(.decimalPad)
                    Text("入れないと、金額は「不明」と表示します。").font(.caption).foregroundStyle(.secondary)
                }
                if provider["kind"].string == "custom" { Toggle("長い資料を一度に読める（申告）", isOn: $declaredLong) }
                Button(busy ? "確かめています…" : "追加して接続テスト") {
                    busy = true
                    act(model) { defer { busy = false }
                        var b: [String: JSON] = ["modelName": .text(modelName), "label": .text(label.isEmpty ? modelName : label), "declared": declaredLong ? ["long"] : []]
                        if let v = Double(priceIn) { b["priceIn"] = .num(v) }
                        if let v = Double(priceOut) { b["priceOut"] = .num(v) }
                        result = try await model.api.post("/api/providers/\(provider["id"].string)/models", .dict(b)) }
                }.disabled(modelName.isEmpty || busy)
            }
        }
        .navigationTitle("モデルを足す")
        .toolbar { ToolbarItem(placement: .cancellationAction) { Button("閉じる") { Task { await onDone(); dismiss() } } } }
        .task {
            if let a = available { options = a }
            else { do { options = try await model.api.get("/api/providers/\(provider["id"].string)/available")["available"].strings } catch { } }
        }
    }
    private func capLabel(_ c: String) -> String { ["text": "文章", "json": "構造化した出力", "search": "Web検索", "long": "長い入力"][c] ?? c }
}

// ── 任せ方（全体・案件ごと）。各選択肢に「こうすると、こうなります」 ──
struct DelegationEditor: View {
    let caseId: String?
    @Environment(Model.self) var model
    @State private var v: JSON = .null
    @State private var connectors: [JSON] = []

    private let modeLabels = [("off", "出さない"), ("show", "開いたときに見せる"), ("notify", "通知する")]
    private let readLabels = [("never", "読まない"), ("ask", "頼んだときだけ"), ("case", "この案件だけ"), ("always", "いつも")]
    private let actLabels = [("never", "しない"), ("draft", "下書きまで"), ("confirm", "確認して実行"), ("auto", "決めた範囲内は任せる")]
    private let readNames = ["mail": "メール", "calendar": "予定", "files": "ファイル", "notes": "メモ", "web": "Web"]
    private let actNames = ["task": "タスクの追加", "event": "予定の登録", "mail": "メールの送信"]

    var body: some View {
        List {
            if !v.isNull {
                let e = v["effective"]
                Section {
                    Picker("プリセット", selection: Binding(get: { e["preset"].string }, set: { setPreset($0) })) {
                        Text("控えめ").tag("quiet"); Text("ふつう").tag("normal"); Text("積極的").tag("active")
                    }.pickerStyle(.segmented)
                    if caseId != nil { Button("全体設定に戻す") { act(model) { v = try await model.api.put("/api/cases/\(caseId!)/delegation", ["override": [:]]) } }.font(.caption) }
                }
                Section("先回り") {
                    ForEach(v["kinds"].array) { k in
                        let kid = k["id"].string
                        let cur = e["proactive"][kid]
                        VStack(alignment: .leading, spacing: 4) {
                            Text(k["label"].string).font(.subheadline.bold())
                            Picker("", selection: Binding(get: { cur["mode"].string }, set: { send(["proactive": [kid: ["mode": .text($0)]]]) })) {
                                ForEach(modeLabels, id: \.0) { Text($0.1).tag($0.0) }
                            }.pickerStyle(.segmented)
                            Text(v["examples"]["mode"][cur["mode"].string].string).font(.caption).foregroundStyle(.secondary)
                            Toggle("下ごしらえをする", isOn: Binding(get: { cur["prepare"].bool }, set: { send(["proactive": [kid: ["prepare": .flag($0)]]]) })).font(.callout)
                            Text(v["examples"]["prepare"][cur["prepare"].bool ? "true" : "false"].string).font(.caption2).foregroundStyle(.secondary)
                        }
                    }
                }
                Section("読ませる範囲（情報の種類ごと）") {
                    ForEach(v["readTypes"].strings, id: \.self) { t in
                        let cur = e["read"][t].string
                        VStack(alignment: .leading, spacing: 4) {
                            HStack { Text(readNames[t] ?? t).font(.subheadline.bold()); if t == "mail" || t == "calendar" { Text("未接続").font(.caption2).foregroundStyle(.orange) } }
                            Picker("", selection: Binding(get: { cur }, set: { send(["read": [t: .text($0)]]) })) { ForEach(readLabels, id: \.0) { Text($0.1).tag($0.0) } }
                            Text(v["examples"]["read"][cur].string).font(.caption).foregroundStyle(.secondary)
                        }
                    }
                }
                Section("外への行動（種類ごと）") {
                    ForEach(v["actTypes"].strings, id: \.self) { t in
                        let cur = e["act"][t].string
                        let conn = connectors.first(where: { $0["kind"].string == t })
                        VStack(alignment: .leading, spacing: 4) {
                            Text(actNames[t] ?? t).font(.subheadline.bold())
                            if let conn, !conn["connected"].bool { Text(conn["text"].string).font(.caption).foregroundStyle(.orange) }
                            Picker("", selection: Binding(get: { cur }, set: { send(["act": [t: .text($0)]]) })) { ForEach(actLabels, id: \.0) { Text($0.1).tag($0.0) } }
                            Text(v["examples"]["act"][cur].string).font(.caption).foregroundStyle(.secondary)
                        }
                    }
                }
                Section("AIの切り替え") {
                    Toggle("失敗が続いたとき、同じ能力を持つ別のモデルで試す", isOn: Binding(get: { e["fallbackModels"].bool }, set: { send(["fallbackModels": .flag($0)]) }))
                    Text("切り替えたときは、報告の「試したこと」に残します。").font(.caption).foregroundStyle(.secondary)
                }
            }
        }
        .navigationTitle(caseId == nil ? "任せ方" : "この目標の任せ方")
        .task { await load() }
    }

    private func load() async {
        do {
            v = try await model.api.get("/api/delegation\(caseId.map { "?caseId=\($0)" } ?? "")")
            connectors = try await model.api.get("/api/connections")["connectors"].array
        } catch { model.say(error.localizedDescription) }
    }
    private func setPreset(_ p: String) {
        act(model) {
            if let c = caseId { v = try await model.api.patch("/api/cases/\(c)/delegation", ["preset": .text(p)]) }
            else { _ = try await model.api.put("/api/delegation/preset", ["preset": .text(p)]); await load() }
        }
    }
    private func send(_ body: JSON) {
        act(model) {
            if let c = caseId { v = try await model.api.patch("/api/cases/\(c)/delegation", body) }
            else { _ = try await model.api.patch("/api/delegation", body); await load() }
        }
    }
}

struct GrantsView: View {
    @Environment(Model.self) var model
    @State private var grants: [JSON] = []
    @State private var target = ""
    var body: some View {
        List {
            Text("同じ宛先・同じ種類の行動だけ、確認なしで実行できます。宛先や種類が変われば、確認に戻ります。（外への行動の設定が「決めた範囲内は任せる」のとき有効）").font(.caption).foregroundStyle(.secondary)
            ForEach(grants) { g in
                HStack { Text("メール → \(g["target"].string)"); Spacer() }
                    .swipeActions { Button("取り消す", role: .destructive) { act(model) { grants = try await model.api.delete("/api/grants/\(g["id"].string)").array } } }
            }
            HStack { TextField("宛先（メールアドレス）", text: $target).textInputAutocapitalization(.never).keyboardType(.emailAddress)
                Button("許可") { act(model) { grants = try await model.api.post("/api/grants", ["kind": "mail", "target": .text(target)]).array; target = "" } }.disabled(target.isEmpty) }
        }
        .navigationTitle("許可")
        .task { act(model) { grants = try await model.api.get("/api/grants").array } }
    }
}
