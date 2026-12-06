import SwiftUI

struct MaterialsTab: View {
    let d: JSON
    let caseId: String
    let reload: () async -> Void
    @Environment(Model.self) var model
    @State private var showAdd = false

    var body: some View {
        let mats = d["materials"].array
        HStack { Text("資料").font(.headline); Spacer(); Button("追加") { showAdd = true }.buttonStyle(.bordered) }
        if mats.isEmpty { Text("資料はまだありません。URLや文章を渡すと、判断の根拠として使います。").font(.callout).foregroundStyle(.secondary) }
        ForEach(mats) { m in
            CardBox {
                HStack {
                    Text(m["title"].string).font(.subheadline.bold()).lineLimit(2)
                    Spacer()
                    Toggle("", isOn: Binding(get: { !m["excluded"].bool }, set: { on in
                        act(model) { _ = try await model.api.patch("/api/materials/\(m["id"].string)", ["excluded": .flag(!on)]); await reload() }
                    })).labelsHidden()
                }
                Text(m["source"].string == "user" ? "本人が渡した" : "AIが見つけた").font(.caption).foregroundStyle(.secondary)
                if m["status"].string != "ok" { Text("読めませんでした：\(m["error"].string)").font(.caption).foregroundStyle(.red) }
                else { Text("根拠にした箇所：\(m["usedIn"].int)").font(.caption).foregroundStyle(.secondary) }
                if m["excluded"].bool { Text("除外中。根拠にした箇所には「根拠が外れました」が付きます").font(.caption2).foregroundStyle(.gray) }
                if let u = m["url"].str, let url = URL(string: u) { Link(u, destination: url).font(.caption2).lineLimit(1) }
            }
        }
        .sheet(isPresented: $showAdd) { AddMaterialSheet(caseId: caseId, onDone: { await reload() }) }
    }
}

struct AddMaterialSheet: View {
    let caseId: String
    let onDone: () async -> Void
    @Environment(Model.self) var model
    @Environment(\.dismiss) var dismiss
    @State private var mode = 0
    @State private var url = ""
    @State private var title = ""
    @State private var text = ""
    var body: some View {
        NavigationStack {
            Form {
                Picker("", selection: $mode) { Text("URL").tag(0); Text("文章").tag(1) }.pickerStyle(.segmented)
                if mode == 0 { TextField("https://…", text: $url).textInputAutocapitalization(.never).keyboardType(.URL) }
                else { TextField("題名", text: $title); TextEditor(text: $text).frame(minHeight: 160) }
            }
            .navigationTitle("資料を渡す")
            .toolbar {
                ToolbarItem(placement: .cancellationAction) { Button("閉じる") { dismiss() } }
                ToolbarItem(placement: .confirmationAction) {
                    Button("追加") {
                        act(model) {
                            _ = try await model.api.post("/api/cases/\(caseId)/materials", mode == 0 ? ["url": .text(url)] : ["title": .text(title), "text": .text(text)])
                            await onDone(); dismiss()
                        }
                    }.disabled(mode == 0 ? url.isEmpty : text.isEmpty)
                }
            }
        }.presentationDetents([.medium, .large])
    }
}

struct OverviewTab: View {
    let d: JSON
    let caseId: String
    let reload: () async -> Void
    let showGoal: () -> Void
    let showSleep: () -> Void
    @Environment(Model.self) var model
    @State private var showDelegation = false
    @State private var showModels = false

    var body: some View {
        let c = d["case"]
        VStack(alignment: .leading, spacing: 10) {
        CardBox {
            Text("目標札").font(.headline)
            Text(c["goal"]["purpose"].string)
            ForEach(c["conditions"].array) { i in
                HStack(alignment: .top) {
                    Text(i["status"].string == "done" ? "✔" : "□")
                    Text(i["text"].string + (i["assumed"].bool ? "（仮置き）" : "")).font(.callout)
                }
            }
            Button("目標札を開く") { showGoal() }.font(.caption)
        }
        if !d["milestones"].array.isEmpty {
            CardBox {
                Text("節目").font(.headline)
                ForEach(d["milestones"].array) { m in HStack { Text(m["status"].string == "done" ? "✔" : "○"); Text(m["title"].string) } }
            }
        }
        if !c["assumptions"].array.isEmpty {
            CardBox { Text("仮置きの条件").font(.headline); ForEach(c["assumptions"].strings, id: \.self) { Text("・\($0)").font(.callout) } }
        }
        CardBox {
            Text("この案件に効いている覚え書き").font(.headline)
            if d["memory"].array.isEmpty { Text("まだありません").font(.caption).foregroundStyle(.secondary) }
            ForEach(d["memory"].array) { m in
                VStack(alignment: .leading) { Text(m["text"].string).font(.callout); Text("\(m["scope"].string == "always" ? "いつも" : "この案件だけ")　\(m["sourceLabel"].string)").font(.caption2).foregroundStyle(.secondary) }
            }
        }
        CardBox {
            Text("この目標の任せ方").font(.headline)
            Text("先回り：\(d["delegation"]["effective"]["preset"].string == "quiet" ? "控えめ" : d["delegation"]["effective"]["preset"].string == "active" ? "積極的" : "ふつう")").font(.callout)
            HStack { Button("任せ方を変える") { showDelegation = true }; Button("この目標のAI") { showModels = true } }.font(.caption).buttonStyle(.bordered)
        }
        CardBox {
            Text("行動").font(.headline)
            if d["actions"].array.isEmpty { Text("まだありません").font(.caption).foregroundStyle(.secondary) }
            ForEach(d["actions"].array) { a in Text("\(dateLabel(a["createdAt"].double))　\(a["kindLabel"].string)：\(a["summary"].string)（\(a["stateLabel"].string)）").font(.caption) }
        }
        CardBox {
            Text("この案件で読んだもの").font(.headline)
            if d["reads"].array.isEmpty { Text("まだありません").font(.caption).foregroundStyle(.secondary) }
            ForEach(d["reads"].array) { r in Text("\(r["kind"].string == "web" ? "Web" : "ファイル")：\(r["what"].string)").font(.caption).lineLimit(1) }
        }
        CardBox {
            Text("利用量").font(.headline)
            EstimateLine(est: d["estimate"])
        }
        if ["partial", "complete", "your_turn", "stopped"].contains(c["state"].string) {
            Button("寝かせる…") { showSleep() }.buttonStyle(.bordered)
        }
        }
            .sheet(isPresented: $showDelegation) { NavigationStack { DelegationEditor(caseId: caseId).toolbar { ToolbarItem(placement: .cancellationAction) { Button("閉じる") { showDelegation = false; Task { await reload() } } } } } }
            .sheet(isPresented: $showModels) { NavigationStack { CaseModelsView(caseId: caseId, roles: d["models"]).toolbar { ToolbarItem(placement: .cancellationAction) { Button("閉じる") { showModels = false; Task { await reload() } } } } } }
    }
}

/// この目標のAI：役割ごとに、全体設定のままか、別のモデルかを選ぶ。選べないモデルは理由を出す
struct CaseModelsView: View {
    let caseId: String
    let roles: JSON
    @Environment(Model.self) var model
    @State private var chosen: [String: String] = [:]

    var body: some View {
        List {
            Text("初期値は「全体設定のまま」です。日々の依頼では選ぶ必要はありません。").font(.caption).foregroundStyle(.secondary)
            ForEach(roles.array) { r in
                VStack(alignment: .leading, spacing: 4) {
                    Text(r["label"].string).font(.subheadline.bold())
                    Text(r["use"].string).font(.caption).foregroundStyle(.secondary)
                    Menu {
                        Button("全体設定のまま") { set(r["role"].string, nil) }
                        ForEach(r["options"].array) { o in
                            Button(o["label"].string + (o["selectable"].bool ? "" : "（\(o["reason"].string)）")) { set(r["role"].string, o["modelId"].string) }.disabled(!o["selectable"].bool)
                        }
                    } label: {
                        let cur = r["override"].str.flatMap { id in r["options"].array.first(where: { $0["modelId"].string == id })?["label"].str }
                        Text(cur ?? "全体設定のまま").font(.callout)
                    }
                }
            }
        }
        .navigationTitle("この目標のAI")
        .onAppear { for r in roles.array { if let o = r["override"].str { chosen[r["role"].string] = o } } }
    }
    private func set(_ role: String, _ id: String?) {
        if let id { chosen[role] = id } else { chosen.removeValue(forKey: role) }
        act(model) { _ = try await model.api.put("/api/cases/\(caseId)/models", ["models": .dict(chosen.mapValues { .text($0) })]) }
    }
}

struct GoalSheet: View {
    let caseId: String
    let onChange: () async -> Void
    @Environment(Model.self) var model
    @Environment(\.dismiss) var dismiss
    @State private var view: JSON = .null
    @State private var history: [JSON] = []
    @State private var purpose = ""
    @State private var deadline = ""
    @State private var donts = ""
    @State private var conds: [JSON] = []
    @State private var miles: [JSON] = []
    @State private var newCond = ""
    @State private var newMile = ""

    var body: some View {
        NavigationStack {
            Form {
                Section("目的") { TextField("目的", text: $purpose, axis: .vertical) }
                Section("完了の条件（押すと直せます）") {
                    ForEach(Array(conds.enumerated()), id: \.offset) { i, c in
                        HStack {
                            if c["kind"].string == "free" {
                                Button { var n = conds[i].object; n["done"] = .flag(!c["done"].bool); conds[i] = .dict(n) } label: { Image(systemName: c["done"].bool ? "checkmark.square" : "square") }.buttonStyle(.plain)
                            } else { Image(systemName: status(c["id"].string) == "done" ? "checkmark.square.fill" : "square").foregroundStyle(.secondary) }
                            TextField("条件", text: Binding(get: { conds[i]["text"].string }, set: { v in var n = conds[i].object; n["text"] = .text(v); conds[i] = .dict(n) }))
                        }
                    }
                    .onDelete { conds.remove(atOffsets: $0) }
                    HStack { TextField("条件を足す", text: $newCond); Button("足す") { conds.append(["id": .text("c\(Int(Date().timeIntervalSince1970))"), "text": .text(newCond), "kind": "free"]); newCond = "" }.disabled(newCond.isEmpty) }
                }
                Section("やらないこと（1行に1つ）") { TextField("やらないこと", text: $donts, axis: .vertical) }
                Section("いつまで") { TextField("例：2026-12-31", text: $deadline).textInputAutocapitalization(.never) }
                Section("節目（並べ替え・削除できます）") {
                    ForEach(Array(miles.enumerated()), id: \.offset) { _, m in Text(m["title"].string) }
                        .onMove { miles.move(fromOffsets: $0, toOffset: $1) }
                        .onDelete { miles.remove(atOffsets: $0) }
                    HStack { TextField("節目を足す", text: $newMile); Button("足す") { miles.append(["id": .text("m\(Int(Date().timeIntervalSince1970))"), "title": .text(newMile), "condIds": []]); newMile = "" }.disabled(newMile.isEmpty) }
                }
                Section("変更履歴") {
                    if history.isEmpty { Text("変更はありません").font(.caption).foregroundStyle(.secondary) }
                    ForEach(history) { h in
                        HStack { VStack(alignment: .leading) { Text(h["summary"].string).font(.callout); Text("\(dateLabel(h["at"].double))　\(label(h["by"].string))").font(.caption2).foregroundStyle(.secondary) }
                            Spacer()
                            if h["by"].string != "initial" { Button("戻す") { act(model) { _ = try await model.api.post("/api/cases/\(caseId)/goal/undo", ["historyId": h["id"]]); await onChange(); await load() } }.font(.caption) } }
                    }
                }
            }
            .navigationTitle("目標札")
            .toolbar {
                EditButton()
                ToolbarItem(placement: .cancellationAction) { Button("閉じる") { dismiss() } }
                ToolbarItem(placement: .confirmationAction) { Button("保存") { save() } }
            }
            .task { await load() }
        }.presentationDetents([.large])
    }

    private func status(_ id: String) -> String { view["conditions"].array.first(where: { $0["id"].string == id })?["status"].string ?? "" }
    private func label(_ by: String) -> String { ["initial": "最初の案", "user": "本人", "user_via_instruction": "本人の指示", "user_adopted_proposal": "提案を採用"][by] ?? by }
    private func load() async {
        do {
            view = try await model.api.get("/api/cases/\(caseId)")["case"]
            history = try await model.api.get("/api/cases/\(caseId)/goal/history").array.reversed()
            let g = view["goal"]
            purpose = g["purpose"].string; deadline = g["deadline"].string; donts = g["donts"].strings.joined(separator: "\n")
            conds = g["conditions"].array; miles = g["milestones"].array
        } catch { model.say(error.localizedDescription) }
    }
    private func save() {
        var g = view["goal"].object
        g["purpose"] = .text(purpose); g["deadline"] = deadline.isEmpty ? .null : .text(deadline)
        g["donts"] = JSON(donts.split(separator: "\n").map(String.init)); g["conditions"] = .list(conds); g["milestones"] = .list(miles)
        act(model) { _ = try await model.api.put("/api/cases/\(caseId)/goal", ["goal": .dict(g), "summary": "目標札を直した"]); await onChange(); dismiss() }
    }
}

struct TemplateSaveSheet: View {
    let caseId: String
    @Environment(Model.self) var model
    @Environment(\.dismiss) var dismiss
    @State private var pv: JSON = .null
    @State private var name = ""

    var body: some View {
        NavigationStack {
            Form {
                if pv.isNull { ProgressView() } else {
                    TextField("型の名前", text: $name)
                    Section("毎回変えるもの") { ForEach(pv["changePerRun"].strings, id: \.self) { Text($0).font(.callout) } }
                    Section("引き継ぐもの") { ForEach(pv["carry"].strings, id: \.self) { Text($0).font(.callout) } }
                    Section("引き継がないもの（日付、相手先、結論）") { ForEach(pv["dontCarry"].strings, id: \.self) { Text($0).font(.callout).foregroundStyle(.secondary) } }
                }
            }
            .navigationTitle("型として保存")
            .toolbar {
                ToolbarItem(placement: .cancellationAction) { Button("閉じる") { dismiss() } }
                ToolbarItem(placement: .confirmationAction) {
                    Button("保存") { act(model) { _ = try await model.api.post("/api/cases/\(caseId)/template", ["name": .text(name), "spec": pv["spec"]]); model.say("型として保存しました"); dismiss() } }.disabled(pv.isNull || name.isEmpty)
                }
            }
            .task { do { pv = try await model.api.post("/api/cases/\(caseId)/template/preview"); name = pv["name"].string } catch { model.say(error.localizedDescription); dismiss() } }
        }.presentationDetents([.large])
    }
}
