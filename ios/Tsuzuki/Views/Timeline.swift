import SwiftUI

struct TimelineTab: View {
    let d: JSON
    let caseId: String
    let reload: () async -> Void
    let showSleep: () -> Void
    let showTemplate: () -> Void
    @Environment(Model.self) var model

    var body: some View {
        let events = d["events"].array
        let openProposals = Set(d["proposals"].array.map { $0["id"].string })
        let lastReport = events.last(where: { ["report", "complete"].contains($0["type"].string) })?["id"].string
        VStack(alignment: .leading, spacing: 10) {
            if d["welcome"]["show"].bool { WelcomeCard(w: d["welcome"]) }
            ForEach(events) { e in
                if e["type"].string == "proposal" || e["type"].string == "detour" {
                    if openProposals.contains(e["body"]["id"].string) || e["type"].string == "detour" { ProposalCard(p: e["body"], caseId: caseId, reload: reload) }
                } else {
                    EventRow(e: e, d: d, caseId: caseId, isLatestReport: e["id"].string == lastReport, reload: reload, showSleep: showSleep, showTemplate: showTemplate)
                }
            }
        }
    }
}

struct WelcomeCard: View {
    let w: JSON
    var body: some View {
        CardBox {
            Text(w["line"].string).font(.subheadline.bold())
            Text("目標：\(w["goal"].string)").font(.caption)
            if !w["doneItems"].array.isEmpty { Text("ここまで済んだこと：\(w["doneItems"].strings.joined(separator: "、"))").font(.caption).foregroundStyle(.secondary) }
            if let s = w["stuck"].str, !s.isEmpty { Text("止まっている理由：\(s)").font(.caption).foregroundStyle(.secondary) }
            if let n = w["next"].str { Text("次の一歩：\(n)").font(.caption).foregroundStyle(.blue) }
        }
    }
}

struct EventRow: View {
    let e: JSON
    let d: JSON
    let caseId: String
    let isLatestReport: Bool
    let reload: () async -> Void
    let showSleep: () -> Void
    let showTemplate: () -> Void
    @Environment(Model.self) var model

    private func post(_ path: String, _ body: JSON = [:]) { act(model) { _ = try await model.api.post(path, body); await reload() } }

    var body: some View {
        let b = e["body"]
        switch e["type"].string {
        case "user":
            HStack { Spacer(); Text(b["text"].string).padding(10).background(Color.accentColor.opacity(0.15), in: RoundedRectangle(cornerRadius: 14)) }
        case "goalcard":
            CardBox {
                Text(b["text"].string).font(.callout)
                ForEach(b["assumptions"].strings, id: \.self) { a in
                    Text("仮置き：\(a)").font(.caption).foregroundStyle(.secondary).padding(.vertical, 1)
                }
            }
        case "question":
            CardBox {
                Text(b["q"].string).font(.callout)
                if b["answered"].bool { Text("→ \(b["answer"].string)").font(.caption).foregroundStyle(.secondary) }
                else {
                    if let a = b["assumed"].str { Text("仮置き：\(a)で進めています").font(.caption).foregroundStyle(.secondary) }
                    ScrollView(.horizontal, showsIndicators: false) {
                        HStack { ForEach(b["options"].strings, id: \.self) { o in Button(o) { post("/api/cases/\(caseId)/answer", ["qid": b["qid"], "choice": .text(o)]) }.buttonStyle(.bordered) } }
                    }
                }
            }
        case "ripple":
            CardBox {
                Text(b["text"].string).font(.callout)
                if !b["undoId"].string.isEmpty && isLatestRipple { Button("取り消す") { post("/api/ripple/\(b["undoId"].string)/undo") }.font(.caption) }
            }
        case "report", "complete", "milestone":
            CompletionCardView(card: b, caseId: caseId, d: d, isLatest: isLatestReport, reload: reload, showTemplate: showTemplate)
        case "action":
            if let a = d["actions"].array.first(where: { $0["id"].string == b["actionId"].string }) { ActionCard(a: a, caseId: caseId, reload: reload) }
        case "memory":
            CardBox {
                Text(b["text"].string).font(.callout)
                let m = b["memory"]
                Text(m["scope"].string == "always" ? "範囲：いつも" : "範囲：この案件だけ").font(.caption).foregroundStyle(.secondary)
                HStack {
                    Button("いつも") { act(model) { _ = try await model.api.patch("/api/memory/\(m["id"].string)", ["scope": "always"]); await reload() } }
                    Button("この案件だけ") { act(model) { _ = try await model.api.patch("/api/memory/\(m["id"].string)", ["scope": "case", "caseId": .text(caseId)]); await reload() } }
                }.font(.caption)
            }
        case "estimate":
            CardBox { Text("調べる前の見積り").font(.caption.bold()); EstimateLine(est: b) }
        case "limit":
            CardBox {
                Text(b["text"].string).font(.callout.bold())
                EstimateLine(est: b)
                if d["case"]["state"].string == "your_turn" {
                    HStack {
                        Button("このまま仕上げる") { post("/api/cases/\(caseId)/limit/continue") }
                        Button("範囲を狭める") { post("/api/cases/\(caseId)/limit/narrow") }
                        Button("止める") { post("/api/cases/\(caseId)/limit/stop") }
                    }.font(.caption).buttonStyle(.bordered)
                }
            }
        case "sleep":
            CardBox { Text(b["text"].string).font(.callout); if let n = b["mailNote"].str { Text(n).font(.caption).foregroundStyle(.secondary) } }
        case "woke":
            CardBox { Text(b["text"].string).font(.callout.bold()); if let l = b["line"].str { Text(l).font(.caption) } }
        case "nudge":
            CardBox {
                Text(b["text"].string).font(.callout)
                if d["case"]["state"].string == "your_turn" {
                    HStack { Button("寝かせる") { showSleep() }; Button("終える") { post("/api/cases/\(caseId)/shelve") } }.buttonStyle(.bordered).font(.caption)
                }
            }
        case "grant_offer":
            CardBox {
                Text(b["text"].string).font(.callout)
                HStack {
                    Button("確認なしにする") { post("/api/grants", ["kind": b["kind"], "target": b["target"]]) }
                    Text("（任せ方が「範囲内は任せる」のとき有効）").font(.caption2).foregroundStyle(.secondary)
                }.font(.caption)
            }
        case "panel_offer":
            CardBox {
                Text(b["text"].string).font(.callout)
                Button("パネルにする") { post("/api/templates/\(b["templateId"].string)/panel") }.font(.caption)
            }
        case "failure":
            CardBox { Text(b["text"].string).font(.callout).foregroundStyle(.red); Text(b["line"].string).font(.caption).foregroundStyle(.secondary) }
        case "stopped":
            CardBox { Text("止めました：\(b["reason"].string)").font(.callout); Text("最後に済んだところ：\(b["lastDone"].str ?? "まだありません")").font(.caption).foregroundStyle(.secondary) }
        case "change_note":
            CardBox { Text(b["text"].string).font(.callout); ForEach(b["items"].strings, id: \.self) { Text($0).font(.caption).foregroundStyle(.secondary) } }
        case "adopted":
            CardBox { Text("採用しました：\(b["title"].string)").font(.callout) }
        case "notice":
            Text(b["text"].string).font(.caption).foregroundStyle(.secondary).frame(maxWidth: .infinity, alignment: .leading)
        default:
            EmptyView()
        }
    }

    private var isLatestRipple: Bool { d["events"].array.last(where: { $0["type"].string == "ripple" })?["id"].string == e["id"].string }
}

struct EstimateLine: View {
    let est: JSON
    var body: some View {
        VStack(alignment: .leading, spacing: 2) {
            Text("実績：\(est["actual"]["tokens"].int)トークン").font(.caption)
            if !est["estimate"].isNull { Text("残りの見積り：約\(est["estimate"]["tokens"].int)トークン（\(est["estimate"]["basis"].string)）").font(.caption) }
            if let u = est["unknown"].str { Text("不明：\(u)").font(.caption).foregroundStyle(.secondary) }
            if est["unknownCostCalls"].int > 0 { Text("料金が分からない呼び出し：\(est["unknownCostCalls"].int)回").font(.caption2).foregroundStyle(.secondary) }
        }
    }
}

// ── 完了カード・節目カード ──
struct CompletionCardView: View {
    let card: JSON
    let caseId: String
    let d: JSON
    let isLatest: Bool
    let reload: () async -> Void
    let showTemplate: () -> Void
    @Environment(Model.self) var model
    @State private var showCert = false

    var body: some View {
        CardBox {
            Text(card["label"].string).font(.title3.bold())
            if !card["title"].string.isEmpty { Text(card["title"].string).font(.caption).foregroundStyle(.secondary) }
            Text("約束：\(card["promise"].string)").font(.callout)
            ForEach(card["items"].array) { i in
                HStack(alignment: .top) {
                    Text(i["status"].string == "done" ? "✔" : "−").foregroundStyle(i["status"].string == "done" ? .green : .orange)
                    Text("\(i["text"].string)\(i["detail"].string.isEmpty ? "" : "（\(i["detail"].string)）")").font(.callout)
                    Spacer(); Text(i["statusLabel"].string).font(.caption).foregroundStyle(.secondary)
                }
            }
            Button { showCert.toggle() } label: { Text("\(card["certaintyLine"].string) ▸").font(.caption).foregroundStyle(.secondary) }
            if !card["assumptions"].array.isEmpty { Text("仮置きのまま：\(card["assumptions"].strings.joined(separator: "、"))").font(.caption).foregroundStyle(.secondary) }
            if !card["midway"].array.isEmpty { Text("途中で変更：\(card["midway"].strings.joined(separator: "、"))").font(.caption).foregroundStyle(.secondary) }
            if !card["tried"].array.isEmpty {
                Text("試したこと・お知らせ").font(.caption.bold())
                ForEach(card["tried"].strings, id: \.self) { Text("・\($0)").font(.caption).foregroundStyle(.secondary) }
            }
            if let l = card["checkLine"].str { Text(l).font(.caption).foregroundStyle(.blue) }
            if let n = card["next"].str { Text(n).font(.caption).foregroundStyle(.secondary) }
            if isLatest { actions }
        }
        .sheet(isPresented: $showCert) { CertaintySheet(card: card) }
    }

    @ViewBuilder private var actions: some View {
        let state = d["case"]["state"].string
        let doc = d["artifacts"].array.first(where: { $0["kind"].string == "doc" })
        ScrollView(.horizontal, showsIndicators: false) {
            HStack {
                if state == "partial" || state == "failed" { Button("未確認を調べ直す") { post("/api/cases/\(caseId)/retry") } }
                if state == "complete" || state == "partial" { Button("次の一手") { post("/api/cases/\(caseId)/actions/propose") } }
                if let doc { Button("スライドにする") { act(model) { _ = try await model.api.post("/api/artifacts/\(doc["id"].string)/derive", ["form": "slides"]); await reload(); model.say("スライドを作りました（成果物タブ）") } } }
                if state == "complete" || state == "partial" {
                    Button("型にする") { showTemplate() }
                    let tracking = d["case"]["tracking"]["on"].bool
                    Button(tracking ? "追跡をやめる" : "追跡する") { post("/api/cases/\(caseId)/tracking", ["on": .flag(!tracking)]) }
                    Button("しまう") { post("/api/cases/\(caseId)/shelve") }
                }
            }.buttonStyle(.bordered).font(.caption)
        }
    }
    private func post(_ path: String, _ body: JSON = [:]) { act(model) { _ = try await model.api.post(path, body); await reload() } }
}

struct CertaintySheet: View {
    let card: JSON
    var body: some View {
        VStack(alignment: .leading, spacing: 10) {
            Text("確かさの集計").font(.headline)
            let c = card["certainty"]
            row("確認済み", c["ok"].int + c["user"].int, "ok")
            row("推測", c["inferred"].int, "inferred")
            row("未確認", c["unconfirmed"].int + c["detached"].int, "unconfirmed")
            row("食い違い", c["conflict"].int, "conflict")
        }.padding(24).presentationDetents([.height(260)])
    }
    private func row(_ l: String, _ n: Int, _ mark: String) -> some View { HStack { Certainty.text(l, mark: mark); Spacer(); Text("\(n)") } }
}

// ── 提案カード（長押しで減らす） ──
struct ProposalCard: View {
    let p: JSON
    let caseId: String
    let reload: () async -> Void
    @Environment(Model.self) var model

    var body: some View {
        CardBox {
            if p["detour"].bool || p["kind"].string == "detour" { Text("寄り道").font(.caption.bold()).foregroundStyle(.secondary) }
            else { Text(p["kindLabel"].string).font(.caption2).foregroundStyle(.secondary) }
            if p["prepared"].bool { Text("用意してあります：").font(.caption).foregroundStyle(.blue) }
            Text(p["title"].string).font(.subheadline.bold())
            Text("なぜ今：\(p["why"].string)").font(.caption)
            Text("効く所：\(p["effect"].string)").font(.caption)
            if let n = p["preparedNote"].str { Text(n).font(.caption).foregroundStyle(.blue) }
            if p["kind"].string == "handoff" { handoffButtons }
            else if p["id"].string.hasPrefix("pr_") {
                HStack {
                    Button(p["prepared"].bool ? "採用" : "見る") { post("/api/proposals/\(p["id"].string)/take") }.buttonStyle(.borderedProminent)
                    Button(p["prepared"].bool ? "元のまま" : "あとで") { post("/api/proposals/\(p["id"].string)/\(p["prepared"].bool ? "dismiss" : "later")") }.buttonStyle(.bordered)
                }.font(.caption)
            }
        }
        .contextMenu {
            if p["id"].string.hasPrefix("pr_") {
                Button("今回は不要") { post("/api/proposals/\(p["id"].string)/dismiss") }
                Button("この種類は減らす") { post("/api/proposals/\(p["id"].string)/reduce") }
                Button("この目標では出さない", role: .destructive) { post("/api/proposals/\(p["id"].string)/off-here") }
            }
        }
    }

    private var handoffButtons: some View {
        let isTemplate = p["title"].string.contains("型にも反映")
        return HStack {
            Button(isTemplate ? "反映する" : "いつも") { post("/api/proposals/\(p["id"].string)/handoff", ["choice": "always"]) }
            if !isTemplate { Button("この種類だけ") { post("/api/proposals/\(p["id"].string)/handoff", ["choice": "kind"]) } }
            Button(isTemplate ? "しない" : "覚えない") { post("/api/proposals/\(p["id"].string)/handoff", ["choice": "never"]) }
        }.buttonStyle(.bordered).font(.caption)
    }
    private func post(_ path: String) { act(model) { let r = try await model.api.post(path); if let n = r["downgraded"].str { model.say(n == "off" ? "この種類の提案を出さないようにしました" : "この種類の提案を控えめにしました。任せ方から戻せます") }; await reload() } }
    private func post(_ path: String, _ body: JSON) { act(model) { _ = try await model.api.post(path, body); await reload() } }
}

// ── 行動カード ──
struct ActionCard: View {
    let a: JSON
    let caseId: String
    let reload: () async -> Void
    @Environment(Model.self) var model
    @State private var editing = false
    @State private var text = ""

    var body: some View {
        let st = a["state"].string
        CardBox {
            Text("行動：\(a["kindLabel"].string) ｜ \(a["stateLabel"].string)").font(.caption.bold()).foregroundStyle(st == "unknown" ? .orange : .secondary)
            Text(a["summary"].string).font(.subheadline.bold())
            Text("宛先：\(a["target"].string)").font(.caption)
            if let t = a["body"]["text"].str, !t.isEmpty {
                if editing { TextEditor(text: $text).frame(minHeight: 80).overlay(RoundedRectangle(cornerRadius: 6).stroke(.quaternary)) }
                else { Text(t).font(.callout).foregroundStyle(.secondary) }
            }
            if let n = a["note"].str, !n.isEmpty { Text(n).font(.caption).foregroundStyle(.orange) }
            if st == "pending" || st == "draft" {
                HStack {
                    if st == "pending" { Button("送信・実行") { run("/api/actions/\(a["id"].string)/execute") }.buttonStyle(.borderedProminent) }
                    Button(editing ? "保存" : "直す") {
                        if editing { act(model) { _ = try await model.api.patch("/api/actions/\(a["id"].string)", ["body": ["text": .text(text)]]); editing = false; await reload() } }
                        else { text = a["body"]["text"].string; editing = true }
                    }.buttonStyle(.bordered)
                    Button("やめる", role: .destructive) { run("/api/actions/\(a["id"].string)/drop") }.buttonStyle(.bordered)
                }.font(.caption)
            } else if st == "unknown" {
                HStack {
                    Button("実行されたか確かめる") { run("/api/actions/\(a["id"].string)/resolve", ["choice": "check"]) }
                    Button("もう一度行う") { run("/api/actions/\(a["id"].string)/resolve", ["choice": "retry"]) }
                    Button("やめる") { run("/api/actions/\(a["id"].string)/resolve", ["choice": "drop"]) }
                }.buttonStyle(.bordered).font(.caption)
            } else if st == "executed" {
                HStack {
                    Text(dateLabel(a["updatedAt"].double)).font(.caption2).foregroundStyle(.secondary)
                    if a["canUndo"].bool { Button("取り消す") { run("/api/actions/\(a["id"].string)/undo") }.font(.caption) }
                }
            }
        }
    }
    private func run(_ path: String, _ body: JSON = [:]) { act(model) { _ = try await model.api.post(path, body); await reload() } }
}
