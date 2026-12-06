import SwiftUI
import AVFoundation

struct ArtifactsTab: View {
    let d: JSON
    let caseId: String
    let reload: () async -> Void
    @Environment(Nav.self) var nav

    var body: some View {
        let arts = d["artifacts"].array
        if arts.isEmpty { Text("成果物はまだありません").foregroundStyle(.secondary) }
        ForEach(arts) { a in
            Button { nav.path.append(.artifact(a["id"].string)) } label: {
                CardBox {
                    HStack {
                        if !a["parentId"].isNull { Image(systemName: "arrow.turn.down.right").foregroundStyle(.secondary) }
                        Text(a["title"].string).font(.subheadline.bold()).foregroundStyle(.primary)
                        Spacer(); Text("版\(a["version"].int)").font(.caption).foregroundStyle(.secondary)
                    }
                    Text(kindLabel(a["kind"].string)).font(.caption).foregroundStyle(.secondary)
                    if a["staleCount"].int > 0 { Text("元が更新されています：\(a["staleCount"].int)箇所未反映").font(.caption).foregroundStyle(.orange) }
                    if a["hasDraft"].bool { Text("仮更新があります").font(.caption).foregroundStyle(.blue) }
                }
            }.buttonStyle(.plain)
        }
    }
    private func kindLabel(_ k: String) -> String { ["doc": "文書", "table": "比較表", "slides": "説明用スライド", "summary": "要約", "audio": "聞き返すための音声（原稿）"][k] ?? k }
}

struct ArtifactView: View {
    let artifactId: String
    @Environment(Model.self) var model
    @Environment(Nav.self) var nav
    @State private var a: JSON = .null
    @State private var byAspect = false
    @State private var point: PointRequest? = nil
    @State private var evidenceCell: JSON? = nil
    @State private var editBlock: JSON? = nil
    @State private var showVersions = false
    @State private var showChanges = false
    @State private var showTargets = false
    @State private var showLegend = false
    @State private var speaker = AVSpeechSynthesizer()

    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 12) {
                if !a.isNull {
                    if a["staleCount"].int > 0 { staleBanner }
                    if !a["draft"].isNull { Text("仮更新があります。採用するまで、正式な版にはなりません（経過の提案から採用できます）").font(.caption).padding(8).background(Color.blue.opacity(0.1), in: RoundedRectangle(cornerRadius: 8)) }
                    switch a["kind"].string {
                    case "doc": docView
                    case "table": tableView
                    case "slides": slidesView
                    default: textItemsView
                    }
                }
            }.padding(12)
        }
        .navigationTitle(a["title"].string).navigationBarTitleDisplayMode(.inline)
        .toolbar {
            HomeButton(nav: nav)
            ToolbarItem(placement: .topBarTrailing) {
                Menu {
                    Button("版の履歴") { showVersions = true }
                    if a["kind"].string == "doc" { Button("変わったところ") { showChanges = true } }
                    if a["kind"].string == "table" { Button("対象・観点を足す／除く") { showTargets = true } }
                    if ["doc", "table"].contains(a["kind"].string) && a["parentId"].isNull {
                        Divider()
                        Button("スライドにする") { derive("slides") }
                        Button("要約にする") { derive("summary") }
                        Button("聞き返す音声（原稿）にする") { derive("audio") }
                    }
                    if a["kind"].string == "doc" { Button("この文書を見本にする") { saveExemplar() } }
                } label: { Image(systemName: "ellipsis.circle") }
            }
        }
        .task { await load() }
        .onChange(of: model.eventTick) { _, _ in Task { await load() } }
        .sheet(item: $point) { p in PointSheet(req: p, onDone: { await load() }) }
        .sheet(item: $evidenceCell) { c in EvidenceSheet(cellId: c["id"].string, onChange: { await load() }) }
        .sheet(item: $editBlock) { b in BlockEditSheet(artifactId: artifactId, block: b, onDone: { await load() }) }
        .sheet(isPresented: $showVersions) { VersionsSheet(artifactId: artifactId, onDone: { await load() }) }
        .sheet(isPresented: $showChanges) { ChangesSheet(artifactId: artifactId, onDone: { await load() }) }
        .sheet(isPresented: $showTargets) { TargetsSheet(caseId: a["caseId"].string, table: a["body"], onDone: { await load() }) }
        .sheet(isPresented: $showLegend) { LegendSheet() }
    }

    private func load() async {
        do {
            a = try await model.api.get("/api/artifacts/\(artifactId)")
            if !UserDefaults.standard.bool(forKey: "legendSeen") && ["doc", "table"].contains(a["kind"].string) { showLegend = true }
        } catch { model.say(error.localizedDescription) }
    }
    private func derive(_ form: String) {
        act(model) { let r = try await model.api.post("/api/artifacts/\(artifactId)/derive", ["form": .text(form)]); nav.path.append(.artifact(r["id"].string)) }
    }
    private func saveExemplar() {
        act(model) { _ = try await model.api.post("/api/exemplars", ["artifactId": .text(artifactId), "name": .text(a["title"].string)]); model.say("見本として保存しました") }
    }

    private var staleBanner: some View {
        HStack {
            Text("元が更新されています：\(a["staleCount"].int)箇所未反映").font(.caption)
            Spacer()
            Button("すべて反映") { act(model) { _ = try await model.api.post("/api/artifacts/\(artifactId)/sync", [:]); await load() } }.font(.caption)
        }.padding(8).background(Color.orange.opacity(0.15), in: RoundedRectangle(cornerRadius: 8))
    }

    // ── 文書：縦に読む。確かさの印つき。長押しで指して頼む ──
    private var docView: some View {
        VStack(alignment: .leading, spacing: 10) {
            ForEach(a["body"]["blocks"].array) { b in
                let mark = b["mark"].str ?? ""
                VStack(alignment: .leading, spacing: 2) {
                    Group {
                        if b["kind"].string == "h" { Text(b["text"].string).font(.title3.bold()) }
                        else if b["kind"].string == "li" { HStack(alignment: .top) { Text("・"); Certainty.text(b["text"].string, mark: mark) } }
                        else { Certainty.text(b["text"].string, mark: mark) }
                    }
                    if b["by"].string == "user" && b["kind"].string != "h" { Text("自分で直した").font(.caption2).foregroundStyle(.blue) }
                    if mark == "detached" { Text("根拠が外れました").font(.caption2).foregroundStyle(.gray) }
                }
                .onTapGesture { editBlock = b }
                .contextMenu {
                    Button("短く") { point = PointRequest(artifactId: artifactId, action: "shorten", blockIds: [b["id"].string]) }
                    Button("言い換え") { point = PointRequest(artifactId: artifactId, action: "rephrase", blockIds: [b["id"].string]) }
                    Button("根拠を足す") { point = PointRequest(artifactId: artifactId, action: "evidence", blockIds: [b["id"].string]) }
                    Button("ここだけ調べ直す") { point = PointRequest(artifactId: artifactId, action: "recheck", blockIds: [b["id"].string]) }
                    Button("自由に頼む…") { point = PointRequest(artifactId: artifactId, action: "free", blockIds: [b["id"].string]) }
                }
            }
        }
    }

    // ── 比較表：対象ごとのカードを横送り／観点で並べる ──
    private var tableView: some View {
        let subjects = a["body"]["subjects"].array, aspects = a["body"]["aspects"].array, cells = a["body"]["cells"].array
        func cell(_ s: JSON, _ x: JSON) -> JSON { cells.first(where: { $0["subjectId"].string == s["id"].string && $0["aspectId"].string == x["id"].string }) ?? .null }
        return VStack(alignment: .leading, spacing: 10) {
            Toggle("観点で並べる", isOn: $byAspect).font(.callout)
            if !byAspect {
                ScrollView(.horizontal, showsIndicators: false) {
                    HStack(alignment: .top, spacing: 10) {
                        ForEach(subjects.filter { !$0["excluded"].bool }) { s in
                            CardBox {
                                Text(s["name"].string).font(.subheadline.bold())
                                if let n = s["note"].str, !n.isEmpty { Text(n).font(.caption2).foregroundStyle(.orange) }
                                ForEach(aspects.filter { !$0["excluded"].bool }) { x in cellRow(label: x["name"].string, c: cell(s, x)) }
                            }.frame(width: 250)
                        }
                    }
                }
            } else {
                ForEach(aspects.filter { !$0["excluded"].bool }) { x in
                    CardBox {
                        HStack { Text(x["name"].string).font(.subheadline.bold()); Spacer()
                            Button("この列を調べ直す") { point = PointRequest(artifactId: artifactId, action: "recheck", aspectId: x["id"].string) }.font(.caption2) }
                        ForEach(subjects.filter { !$0["excluded"].bool }) { s in cellRow(label: s["name"].string, c: cell(s, x)) }
                    }
                }
            }
            let hidden = subjects.filter { $0["excluded"].bool }
            if !hidden.isEmpty { Text("畳んで残しています：\(hidden.map { $0["name"].string }.joined(separator: "、"))").font(.caption).foregroundStyle(.secondary) }
        }
    }
    private func cellRow(label: String, c: JSON) -> some View {
        let mark = c["mark"].string
        return Button { evidenceCell = c } label: {
            HStack(alignment: .top) {
                Text(label).font(.caption).foregroundStyle(.secondary).frame(width: 90, alignment: .leading)
                VStack(alignment: .leading, spacing: 1) {
                    Certainty.text(c["value"].string.isEmpty ? "未確認" : c["value"].string, mark: c["value"].string.isEmpty ? "unconfirmed" : mark)
                    if mark == "detached" { Text("根拠が外れました").font(.caption2).foregroundStyle(.gray) }
                    if mark == "conflict" { Text("資料が食い違っています").font(.caption2).foregroundStyle(.orange) }
                }
                Spacer()
            }.foregroundStyle(.primary)
        }
        .buttonStyle(.plain)
        .contextMenu {
            Button("ここだけ調べ直す") { point = PointRequest(artifactId: artifactId, action: "recheck", cellIds: [c["id"].string]) }
            Button("根拠を足す") { point = PointRequest(artifactId: artifactId, action: "evidence", cellIds: [c["id"].string]) }
        }
    }

    // ── 派生 ──
    private var slidesView: some View {
        VStack(alignment: .leading, spacing: 10) {
            ForEach(Array(a["body"]["items"].array.enumerated()), id: \.offset) { i, it in
                CardBox {
                    Text("\(i + 1). \(it["title"].string)").font(.headline)
                    ForEach(it["bullets"].strings, id: \.self) { Text("・\($0)") }
                    if !it["unverifiedNumbers"].array.isEmpty {
                        Text("元にない数値：\(it["unverifiedNumbers"].strings.joined(separator: "、"))（確認できません）").font(.caption).foregroundStyle(.gray)
                    }
                    if a["staleCount"].int > 0 { Button("この1枚を反映") { act(model) { _ = try await model.api.post("/api/artifacts/\(artifactId)/sync", ["indexes": [.num(Double(i))]]); await load() } }.font(.caption) }
                }
            }
        }
    }
    private var textItemsView: some View {
        VStack(alignment: .leading, spacing: 10) {
            if a["kind"].string == "audio" {
                Button("読み上げる") {
                    let t = a["body"]["items"].array.map { $0["text"].string }.joined(separator: "。")
                    let u = AVSpeechUtterance(string: t); u.voice = AVSpeechSynthesisVoice(language: "ja-JP"); speaker.speak(u)
                }.buttonStyle(.borderedProminent)
            }
            ForEach(Array(a["body"]["items"].array.enumerated()), id: \.offset) { i, it in
                CardBox {
                    Text(it["text"].string)
                    if !it["unverifiedNumbers"].array.isEmpty { Text("元にない数値：\(it["unverifiedNumbers"].strings.joined(separator: "、"))").font(.caption).foregroundStyle(.gray) }
                    if a["staleCount"].int > 0 { Button("この部分を反映") { act(model) { _ = try await model.api.post("/api/artifacts/\(artifactId)/sync", ["indexes": [.num(Double(i))]]); await load() } }.font(.caption) }
                }
            }
        }
    }
}

// ── 指して頼む ──
struct PointRequest: Identifiable {
    let id = UUID()
    let artifactId: String
    var action: String
    var blockIds: [String] = []
    var cellIds: [String] = []
    var aspectId: String? = nil
}

struct PointSheet: View {
    let req: PointRequest
    let onDone: () async -> Void
    @Environment(Model.self) var model
    @Environment(\.dismiss) var dismiss
    @State private var action: String
    @State private var text = ""
    @State private var preview: JSON = .null
    @State private var busy = false

    init(req: PointRequest, onDone: @escaping () async -> Void) { self.req = req; self.onDone = onDone; _action = State(initialValue: req.action) }
    private let actions: [(String, String)] = [("shorten", "短く"), ("rephrase", "言い換え"), ("evidence", "根拠を足す"), ("recheck", "ここだけ調べ直す"), ("free", "自由に")]

    private func body(preview: Bool) -> JSON {
        var b: [String: JSON] = ["action": .text(action), "preview": .flag(preview), "text": .text(text)]
        b["blockIds"] = JSON(req.blockIds); b["cellIds"] = JSON(req.cellIds)
        if let x = req.aspectId { b["aspectId"] = .text(x) }
        return .dict(b)
    }

    var body: some View {
        NavigationStack {
            Form {
                Picker("頼むこと", selection: $action) { ForEach(actions, id: \.0) { Text($0.1).tag($0.0) } }
                if action == "free" { TextField("頼みたいこと", text: $text, axis: .vertical) }
                Section("変わる範囲（実行の前にお見せします）") {
                    if preview.isNull { Text("確認しています…").foregroundStyle(.secondary) }
                    ForEach(preview["affected"].array) { x in Text(x["label"].string + (x["userEdited"].bool ? "（自分で直した箇所）" : "")) }
                    if let n = preview["note"].str { Text(n).font(.caption).foregroundStyle(.orange) }
                }
            }
            .navigationTitle("指して頼む")
            .toolbar {
                ToolbarItem(placement: .cancellationAction) { Button("閉じる") { dismiss() } }
                ToolbarItem(placement: .confirmationAction) {
                    Button(busy ? "実行中…" : "実行") {
                        busy = true
                        act(model) {
                            defer { busy = false }
                            _ = try await model.api.post("/api/artifacts/\(req.artifactId)/point", body(preview: false))
                            await onDone(); dismiss()
                        }
                    }.disabled(busy || preview["affected"].array.isEmpty)
                }
            }
            .task(id: action) { loadPreview() }
        }.presentationDetents([.medium, .large])
    }
    private func loadPreview() {
        preview = .null
        Task { do { preview = try await model.api.post("/api/artifacts/\(req.artifactId)/point", body(preview: true)) } catch { preview = ["affected": [], "note": .text(error.localizedDescription)] } }
    }
}

// ── 根拠札 ──
struct EvidenceSheet: View {
    let cellId: String
    let onChange: () async -> Void
    @Environment(Model.self) var model
    @Environment(\.dismiss) var dismiss
    @State private var card: JSON = .null
    @State private var manual = ""

    var body: some View {
        NavigationStack {
            List {
                if !card.isNull {
                    Section("値") {
                        Certainty.text(card["cell"]["value"].string.isEmpty ? "未確認" : card["cell"]["value"].string, mark: card["cell"]["mark"].string).font(.title3)
                        Text(Certainty.label(card["cell"]["mark"].string)).font(.caption).foregroundStyle(.secondary)
                    }
                    Section("根拠（出典・該当箇所・確認日・確かさ）") {
                        if card["evidences"].array.isEmpty { Text("根拠がありません").foregroundStyle(.secondary) }
                        ForEach(card["evidences"].array) { e in
                            VStack(alignment: .leading, spacing: 4) {
                                Text(e["title"].string).font(.subheadline.bold())
                                if let u = e["url"].str, let url = URL(string: u) { Link(u, destination: url).font(.caption2).lineLimit(1) }
                                Text("「\(e["quote"].string)」").font(.callout)
                                Text("値：\(e["value"].string)　確認日：\(dateLabel(e["confirmedAt"].double))　\(Certainty.label(e["certainty"].string))").font(.caption).foregroundStyle(.secondary)
                                if e["excluded"].bool { Text("この資料は外してあります").font(.caption).foregroundStyle(.gray) }
                                HStack {
                                    if card["cell"]["mark"].string == "conflict" || card["evidences"].array.count > 1 {
                                        Button(e["chosen"].bool ? "採っています" : "こちらを採る") { act(model) { card = try await model.api.post("/api/cells/\(cellId)/choose", ["evidenceId": e["id"]]); await onChange() } }
                                    }
                                    Button(e["excluded"].bool ? "この資料を戻す" : "この資料を外す", role: e["excluded"].bool ? nil : .destructive) {
                                        act(model) { _ = try await model.api.patch("/api/materials/\(e["materialId"].string)", ["excluded": .flag(!e["excluded"].bool)]); await load(); await onChange() }
                                    }
                                }.font(.caption).buttonStyle(.bordered)
                            }
                        }
                    }
                    Section("自分で直す") {
                        TextField("値を入力", text: $manual)
                        Button("この値にする") { act(model) { card = try await model.api.patch("/api/cells/\(cellId)", ["value": .text(manual)]); await onChange() } }.disabled(manual.isEmpty)
                    }
                }
            }
            .navigationTitle("根拠札").toolbar { ToolbarItem(placement: .cancellationAction) { Button("閉じる") { dismiss() } } }
            .task { await load() }
        }.presentationDetents([.medium, .large])
    }
    private func load() async { do { card = try await model.api.get("/api/cells/\(cellId)/evidence") } catch { model.say(error.localizedDescription) } }
}

struct BlockEditSheet: View {
    let artifactId: String
    let block: JSON
    let onDone: () async -> Void
    @Environment(Model.self) var model
    @Environment(\.dismiss) var dismiss
    @State private var text = ""
    var body: some View {
        NavigationStack {
            TextEditor(text: $text).padding().navigationTitle("文言を直す")
                .toolbar {
                    ToolbarItem(placement: .cancellationAction) { Button("閉じる") { dismiss() } }
                    ToolbarItem(placement: .confirmationAction) { Button("保存") { act(model) { _ = try await model.api.patch("/api/artifacts/\(artifactId)/blocks/\(block["id"].string)", ["text": .text(text)]); await onDone(); dismiss() } } }
                }
        }.onAppear { text = block["text"].string }.presentationDetents([.medium, .large])
    }
}

struct VersionsSheet: View {
    let artifactId: String
    let onDone: () async -> Void
    @Environment(Model.self) var model
    @Environment(\.dismiss) var dismiss
    @State private var versions: [JSON] = []
    var body: some View {
        NavigationStack {
            List(versions) { v in
                HStack {
                    VStack(alignment: .leading) { Text("版\(v["n"].int)　\(v["note"].string)"); Text("\(dateLabel(v["at"].double))　\(v["by"].string == "user" ? "本人" : "AI")").font(.caption).foregroundStyle(.secondary) }
                    Spacer()
                    Button("この版に戻す") { act(model) { _ = try await model.api.post("/api/artifacts/\(artifactId)/revert", ["n": v["n"]]); await onDone(); dismiss() } }.font(.caption).buttonStyle(.bordered)
                }
            }
            .navigationTitle("版の履歴").toolbar { ToolbarItem(placement: .cancellationAction) { Button("閉じる") { dismiss() } } }
            .task { act(model) { versions = try await model.api.get("/api/artifacts/\(artifactId)/versions").array } }
        }.presentationDetents([.medium, .large])
    }
}

/// 変わったところ：1件ずつ「採用／戻す」。本人の編集とAIの変更は色で区別する
struct ChangesSheet: View {
    let artifactId: String
    let onDone: () async -> Void
    @Environment(Model.self) var model
    @Environment(\.dismiss) var dismiss
    @State private var data: JSON = .null
    var body: some View {
        NavigationStack {
            List {
                let items = data["changes"].array + data["held"].array
                if items.isEmpty { Text("変わったところはありません").foregroundStyle(.secondary) }
                ForEach(Array(items.enumerated()), id: \.offset) { _, c in
                    let byUser = c["by"].string == "user"
                    VStack(alignment: .leading, spacing: 4) {
                        Text(label(c)).font(.caption).foregroundStyle(c["kind"].string == "held" ? .orange : (byUser ? .blue : .purple))
                        if !c["before"].string.isEmpty { Text(c["before"].string).font(.callout).strikethrough().foregroundStyle(.secondary) }
                        if !c["after"].string.isEmpty { Text(c["after"].string).font(.callout) }
                        HStack {
                            Button("採用") { resolve(c, "adopt") }
                            Button("戻す") { resolve(c, "revert") }
                        }.buttonStyle(.bordered).font(.caption)
                    }
                }
            }
            .navigationTitle("変わったところ").toolbar { ToolbarItem(placement: .cancellationAction) { Button("閉じる") { dismiss() } } }
            .task { await load() }
        }.presentationDetents([.large])
    }
    private func label(_ c: JSON) -> String {
        switch c["kind"].string {
        case "held": return "AIの案（あなたが直した箇所のため、当てていません）"
        case "added": return c["by"].string == "user" ? "あなたが追加" : "AIが追加"
        case "removed": return "削除"
        default: return c["by"].string == "user" ? "あなたが直した" : "AIが直した"
        }
    }
    private func resolve(_ c: JSON, _ decision: String) {
        act(model) { data = try await model.api.post("/api/artifacts/\(artifactId)/changes/resolve", ["change": c, "decision": .text(decision)]); await onDone() }
    }
    private func load() async { do { data = try await model.api.get("/api/artifacts/\(artifactId)/changes") } catch { model.say(error.localizedDescription) } }
}

/// 対象と観点を、後から足す・除く（R-1）
struct TargetsSheet: View {
    let caseId: String
    let table: JSON
    let onDone: () async -> Void
    @Environment(Model.self) var model
    @Environment(\.dismiss) var dismiss
    @State private var newSubject = ""
    @State private var newAspect = ""
    var body: some View {
        NavigationStack {
            Form {
                Section("対象") {
                    ForEach(table["subjects"].array) { s in
                        HStack { Text(s["name"].string).foregroundStyle(s["excluded"].bool ? .secondary : .primary); Spacer()
                            Button(s["excluded"].bool ? "戻す" : "除く") { send(s["excluded"].bool ? ["addSubjects": [s["name"]]] : ["removeSubjects": [s["name"]]]) }.font(.caption) }
                    }
                    HStack { TextField("対象を足す", text: $newSubject); Button("足す") { send(["addSubjects": [.text(newSubject)]]); newSubject = "" }.disabled(newSubject.isEmpty) }
                }
                Section("観点") {
                    ForEach(table["aspects"].array) { x in
                        HStack { Text(x["name"].string).foregroundStyle(x["excluded"].bool ? .secondary : .primary); Spacer()
                            Button(x["excluded"].bool ? "戻す" : "除く") { send(x["excluded"].bool ? ["addAspects": [x["name"]]] : ["removeAspects": [x["name"]]]) }.font(.caption) }
                    }
                    HStack { TextField("観点を足す", text: $newAspect); Button("足す") { send(["addAspects": [.text(newAspect)]]); newAspect = "" }.disabled(newAspect.isEmpty) }
                }
                Text("変更すると、そのまま使える部分は残し、足りない部分だけ調べ直します。").font(.caption).foregroundStyle(.secondary)
            }
            .navigationTitle("対象・観点").toolbar { ToolbarItem(placement: .cancellationAction) { Button("閉じる") { dismiss() } } }
        }.presentationDetents([.large])
    }
    private func send(_ b: JSON) { act(model) { _ = try await model.api.post("/api/cases/\(caseId)/targets", b); await onDone(); dismiss() } }
}
