import SwiftUI

// ── 覚え書き：読む・直す・消す・範囲を変える・しばらく使わない ──
struct MemoryView: View {
    @Environment(Model.self) var model
    @State private var data: JSON = .null
    @State private var editing: JSON? = nil
    @State private var newText = ""

    var body: some View {
        List {
            Section("いつも") {
                ForEach(data["always"].array) { m in row(m) }
                HStack { TextField("覚えてほしいことを足す", text: $newText); Button("足す") { act(model) { _ = try await model.api.post("/api/memory", ["scope": "always", "text": .text(newText)]); newText = ""; await load() } }.disabled(newText.isEmpty) }
            }
            Section("この案件だけ") {
                ForEach(data["byCase"].array) { g in
                    DisclosureGroup(g["title"].string.isEmpty ? "案件" : g["title"].string) { ForEach(g["items"].array) { m in row(m) } }
                }
            }
        }
        .navigationTitle("覚え書き")
        .task { await load() }
        .sheet(item: $editing) { m in MemoryEditSheet(item: m, onDone: { await load() }) }
    }

    private func row(_ m: JSON) -> some View {
        Button { editing = m } label: {
            VStack(alignment: .leading, spacing: 2) {
                Text(m["text"].string).foregroundStyle(m["paused"].bool ? .secondary : .primary)
                Text("\(m["sourceLabel"].string)　更新 \(dateLabel(m["updatedAt"].double))\(m["lastUsed"]["place"].str.map { "　直近の使用：\($0)" } ?? "")\(m["paused"].bool ? "　（しばらく使わない）" : "")").font(.caption2).foregroundStyle(.secondary)
            }
        }
        .swipeActions { Button("消す", role: .destructive) { act(model) { data = try await model.api.delete("/api/memory/\(m["id"].string)") } } }
    }
    private func load() async { do { data = try await model.api.get("/api/memory") } catch { model.say(error.localizedDescription) } }
}

struct MemoryEditSheet: View {
    let item: JSON
    let onDone: () async -> Void
    @Environment(Model.self) var model
    @Environment(\.dismiss) var dismiss
    @State private var text = ""
    @State private var paused = false
    @State private var always = true
    var body: some View {
        NavigationStack {
            Form {
                TextField("内容", text: $text, axis: .vertical)
                Picker("範囲", selection: $always) { Text("いつも").tag(true); Text("この案件だけ").tag(false) }.pickerStyle(.segmented)
                Toggle("しばらく使わない", isOn: $paused)
                Text("出所：\(item["sourceLabel"].string)").font(.caption).foregroundStyle(.secondary)
                Button("消す", role: .destructive) { act(model) { _ = try await model.api.delete("/api/memory/\(item["id"].string)"); await onDone(); dismiss() } }
            }
            .navigationTitle("覚え書き")
            .toolbar {
                ToolbarItem(placement: .cancellationAction) { Button("閉じる") { dismiss() } }
                ToolbarItem(placement: .confirmationAction) {
                    Button("保存") {
                        act(model) {
                            var b: [String: JSON] = ["text": .text(text), "paused": .flag(paused), "scope": .text(always ? "always" : "case")]
                            if !always, let c = item["caseId"].str { b["caseId"] = .text(c) }
                            _ = try await model.api.patch("/api/memory/\(item["id"].string)", .dict(b)); await onDone(); dismiss()
                        }
                    }
                }
            }
        }
        .onAppear { text = item["text"].string; paused = item["paused"].bool; always = item["scope"].string == "always" }
        .presentationDetents([.medium])
    }
}

// ── 型とパネルの棚。型は「入力／作るもの／自分のルール」の3欄 ──
struct TemplatesShelf: View {
    @Environment(Model.self) var model
    @Environment(Nav.self) var nav
    @State private var list: [JSON] = []
    var body: some View {
        List {
            if list.isEmpty { Text("完了した案件の「型にする」から作れます。").font(.callout).foregroundStyle(.secondary) }
            ForEach(list) { t in
                Button { nav.path.append(t["isPanel"].bool ? .panel(t["id"].string) : .template(t["id"].string)) } label: {
                    HStack { Image(systemName: t["isPanel"].bool ? "rectangle.grid.1x2" : "doc.on.doc"); VStack(alignment: .leading) { Text(t["name"].string).foregroundStyle(.primary); Text("使った回数 \(t["uses"].int)").font(.caption).foregroundStyle(.secondary) } }
                }
            }
        }
        .navigationTitle("型とパネル").toolbar { HomeButton(nav: nav) }
        .task { act(model) { list = try await model.api.get("/api/templates").array } }
    }
}

struct TemplateDetailView: View {
    let templateId: String
    @Environment(Model.self) var model
    @Environment(Nav.self) var nav
    @State private var t: JSON = .null
    @State private var topic = ""
    @State private var subjects = ""
    @State private var rules = ""
    @State private var name = ""

    var body: some View {
        Form {
            if !t.isNull {
                Section("名前") { TextField("名前", text: $name) }
                Section("入力（毎回差し替える）") {
                    ForEach(t["spec"]["inputs"].array) { i in Text(i["label"].string) }
                    TextField("題材", text: $topic)
                    TextField("対象（読点・カンマ区切り）", text: $subjects)
                    Button("この型で始める") {
                        act(model) {
                            let list = subjects.split(whereSeparator: { "、,，".contains($0) }).map { String($0).trimmingCharacters(in: .whitespaces) }.filter { !$0.isEmpty }
                            let r = try await model.api.post("/api/templates/\(templateId)/start", ["topic": .text(topic), "subjects": JSON(list)])
                            nav.path = [.caseDetail(r["caseId"].string)]
                        }
                    }.buttonStyle(.borderedProminent)
                }
                Section("作るもの") {
                    Text("観点：\(t["spec"]["aspects"].strings.joined(separator: "、"))").font(.callout)
                    ForEach(t["spec"]["conditions"].array) { c in Text("・\(c["text"].string)").font(.callout) }
                }
                Section("自分のルール（直せます）") { TextField("1行に1つ", text: $rules, axis: .vertical) }
                Section {
                    Button("保存") { save() }
                    if t["isPanel"].bool { Button("パネルを開く") { nav.path.append(.panel(templateId)) } }
                    else { Button("パネルにする") { act(model) { _ = try await model.api.post("/api/templates/\(templateId)/panel"); await load() } } }
                    Button("この型を消す（過去の案件は残ります）", role: .destructive) { act(model) { _ = try await model.api.delete("/api/templates/\(templateId)"); nav.path.removeLast() } }
                }
            }
        }
        .navigationTitle("型").toolbar { HomeButton(nav: nav) }
        .task { await load() }
    }
    private func load() async {
        do {
            t = try await model.api.get("/api/templates").array.first(where: { $0["id"].string == templateId }) ?? .null
            name = t["name"].string; rules = t["spec"]["rules"].strings.joined(separator: "\n")
        } catch { model.say(error.localizedDescription) }
    }
    private func save() {
        var spec = t["spec"].object
        spec["rules"] = JSON(rules.split(separator: "\n").map(String.init))
        act(model) { _ = try await model.api.patch("/api/templates/\(templateId)", ["name": .text(name), "spec": .dict(spec)]); model.say("保存しました") }
    }
}

/// パネル：一画面に、入力欄・前回までの結果・今回の結果
struct PanelView: View {
    let templateId: String
    @Environment(Model.self) var model
    @Environment(Nav.self) var nav
    @State private var p: JSON = .null
    @State private var inputs: [String: String] = [:]
    @State private var ask = ""

    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 12) {
                if !p.isNull {
                    CardBox {
                        Text("入力").font(.headline)
                        ForEach(p["template"]["panelSpec"]["fields"].array) { f in
                            TextField(f["label"].string, text: Binding(get: { inputs[f["key"].string] ?? "" }, set: { inputs[f["key"].string] = $0 })).textFieldStyle(.roundedBorder)
                        }
                        Button("実行") { run() }.buttonStyle(.borderedProminent)
                    }
                    if !p["current"].isNull { result("今回の結果", p["current"]) }
                    if !p["previous"].isNull { result("前回までの結果", p["previous"]) }
                    CardBox {
                        Text("言葉で項目を足す・直す").font(.headline)
                        HStack { TextField("例：評価の欄を足して", text: $ask).textFieldStyle(.roundedBorder); Button("頼む") { act(model) { p = try await model.api.post("/api/panels/\(templateId)/edit", ["text": .text(ask)]); ask = "" } }.disabled(ask.isEmpty) }
                    }
                    Button("パネルを外す（型と過去の案件は残ります）", role: .destructive) { act(model) { _ = try await model.api.delete("/api/templates/\(templateId)/panel"); nav.path.removeLast() } }.font(.caption)
                }
            }.padding(12)
        }
        .navigationTitle(p["template"]["name"].string).navigationBarTitleDisplayMode(.inline)
        .toolbar { HomeButton(nav: nav) }
        .task { await load() }
        .onChange(of: model.eventTick) { _, _ in Task { await load() } }
    }

    private func result(_ title: String, _ r: JSON) -> some View {
        CardBox {
            HStack { Text(title).font(.headline); Spacer(); Button("案件を開く") { nav.path.append(.caseDetail(r["caseId"].string)) }.font(.caption) }
            Text(r["progress"].string).font(.caption).foregroundStyle(.secondary)
            if let d = r["decision"].str { Text("結論：\(d)").font(.callout.bold()) }
            let subs = r["table"]["subjects"].array.filter { !$0["excluded"].bool }, asp = r["table"]["aspects"].array.filter { !$0["excluded"].bool }
            ScrollView(.horizontal) {
                Grid(alignment: .leading, horizontalSpacing: 12, verticalSpacing: 4) {
                    GridRow { Text(""); ForEach(asp) { Text($0["name"].string).font(.caption.bold()) } }
                    ForEach(subs) { s in
                        GridRow {
                            Text(s["name"].string).font(.caption)
                            ForEach(asp) { x in
                                let c = r["table"]["cells"].array.first(where: { $0["subjectId"].string == s["id"].string && $0["aspectId"].string == x["id"].string })
                                Certainty.text(c?["value"].string ?? "", mark: c?["mark"].string ?? "unconfirmed").font(.caption)
                            }
                        }
                    }
                }
            }
        }
    }
    private func load() async { do { p = try await model.api.get("/api/panels/\(templateId)") } catch { model.say(error.localizedDescription) } }
    private func run() {
        act(model) {
            var b: [String: JSON] = [:]
            for f in p["template"]["panelSpec"]["fields"].array {
                let k = f["key"].string, v = inputs[k] ?? ""
                if f["kind"].string == "list" { b[k] = JSON(v.split(whereSeparator: { "、,，".contains($0) }).map { String($0).trimmingCharacters(in: .whitespaces) }.filter { !$0.isEmpty }) }
                else { b[k] = .text(v) }
            }
            _ = try await model.api.post("/api/panels/\(templateId)/run", .dict(b)); await load()
        }
    }
}

struct ExemplarsView: View {
    @Environment(Model.self) var model
    @State private var list: [JSON] = []
    var body: some View {
        List {
            Text("言葉にしにくい好み（文体・並べ方・見た目）は、採用した文書の一部を見本として保存できます。文書の「…」メニューから保存し、次の成果物の出発点にします。").font(.caption).foregroundStyle(.secondary)
            ForEach(list) { e in
                VStack(alignment: .leading) { Text(e["name"].string).font(.subheadline.bold()); Text(e["text"].string).font(.caption).lineLimit(4).foregroundStyle(.secondary) }
                    .swipeActions { Button("消す", role: .destructive) { act(model) { _ = try await model.api.delete("/api/exemplars/\(e["id"].string)"); list = try await model.api.get("/api/exemplars").array } } }
            }
        }
        .navigationTitle("見本").task { act(model) { list = try await model.api.get("/api/exemplars").array } }
    }
}

struct SearchView: View {
    @Environment(Model.self) var model
    @Environment(Nav.self) var nav
    @State private var q = ""
    @State private var results: [JSON] = []
    var body: some View {
        List {
            ForEach(results) { r in
                Button { nav.path.append(.caseDetail(r["caseId"].string)) } label: {
                    VStack(alignment: .leading, spacing: 2) {
                        HStack { Text(kind(r["kind"].string)).font(.caption2).padding(.horizontal, 6).background(.quaternary, in: Capsule()); Text(r["caseTitle"].string).font(.caption).foregroundStyle(.secondary); if r["shelved"].bool { Text("しまった").font(.caption2).foregroundStyle(.secondary) } }
                        Text(r["title"].string).foregroundStyle(.primary)
                        Text(r["snippet"].string).font(.caption).foregroundStyle(.secondary).lineLimit(2)
                    }
                }
            }
        }
        .searchable(text: $q, prompt: "案件・成果物・資料を探す")
        .onSubmit(of: .search) { act(model) { results = try await model.api.get("/api/search?q=\(q.addingPercentEncoding(withAllowedCharacters: .urlQueryAllowed) ?? q)").array } }
        .navigationTitle("さがす").toolbar { HomeButton(nav: nav) }
    }
    private func kind(_ k: String) -> String { ["case": "案件", "artifact": "成果物", "material": "資料"][k] ?? k }
}
