import SwiftUI

struct HomeView: View {
    @Environment(Model.self) var model
    @Environment(Nav.self) var nav
    @State private var text = ""
    @State private var busy = false
    @State private var quick: (text: String, answer: String)? = nil

    var body: some View {
        let h = model.home
        VStack(spacing: 0) {
            ScrollView {
                VStack(alignment: .leading, spacing: 10) {
                    if model.offline { banner("サーバーにつながっていません。直前の内容を表示しています", color: .gray) }
                    if let s = h["setup"].str {
                        Button { nav.path.append(.settings) } label: { banner(s, color: .orange) }.buttonStyle(.plain)
                    }
                    if let q = quick { quickCard(q) }
                    if h["firstRun"].bool {
                        Text("何をしますか？").font(.title2.bold()).padding(.top, 24)
                        ForEach(h["examples"].strings, id: \.self) { ex in
                            Button { text = ex } label: { CardBox { Text(ex).foregroundStyle(.primary) } }.buttonStyle(.plain)
                        }
                    } else {
                        yourTurn(h["yourTurn"].array)
                        active(h)
                        changes(h["changes"].array)
                        favorites(h["favorites"])
                    }
                }.padding(.horizontal, 14).padding(.bottom, 12)
            }
            InputBar(placeholder: "何をしますか？", text: $text, busy: busy) { send() }
        }
        .navigationTitle("つづき").navigationBarTitleDisplayMode(.inline)
        .toolbar {
            ToolbarItem(placement: .topBarLeading) { Button { nav.path.append(.search) } label: { Image(systemName: "magnifyingglass") } }
            ToolbarItem(placement: .topBarTrailing) { Button { nav.path.append(.settings) } label: { Image(systemName: "gearshape") } }
        }
        .task { await model.refreshHome() }
        .refreshable { await model.refreshHome() }
    }

    private func banner(_ s: String, color: Color) -> some View {
        Text(s).font(.callout).frame(maxWidth: .infinity, alignment: .leading).padding(10).background(color.opacity(0.15), in: RoundedRectangle(cornerRadius: 10))
    }

    private func send() {
        let t = text.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !t.isEmpty else { return }
        busy = true
        Task {
            defer { busy = false }
            do {
                let r = try await model.api.post("/api/intake", ["text": .text(t)])
                text = ""
                if r["kind"].str == "quick" { quick = (t, r["answer"].string) }
                else { quick = nil; nav.path.append(.caseDetail(r["caseId"].string)) }
                await model.refreshHome()
            } catch { model.say(error.localizedDescription) }
        }
    }

    /// ひとことは案件にならない。答えの下に小さく「案件にする」
    private func quickCard(_ q: (text: String, answer: String)) -> some View {
        CardBox {
            Text(q.text).font(.caption).foregroundStyle(.secondary)
            Text(q.answer)
            HStack {
                Spacer()
                Button("案件にする") {
                    act(model) {
                        let r = try await model.api.post("/api/intake", ["text": .text(q.text), "forceCase": true])
                        quick = nil
                        nav.path.append(.caseDetail(r["caseId"].string))
                    }
                }.font(.caption)
                Button("閉じる") { quick = nil }.font(.caption).foregroundStyle(.secondary)
            }
        }
    }

    @ViewBuilder private func yourTurn(_ items: [JSON]) -> some View {
        if !items.isEmpty {
            SectionHeader(title: "あなたの番", count: items.count)
            ScrollView(.horizontal, showsIndicators: false) {
                HStack(spacing: 10) {
                    ForEach(items) { it in
                        Button { nav.path.append(.caseDetail(it["caseId"].string)) } label: {
                            CardBox {
                                Text(it["title"].string).font(.subheadline.bold())
                                if let p = it["prepared"].str { Text("用意してあります：\(it["proposalTitle"].string)").font(.caption).foregroundStyle(.secondary); Text(p).font(.caption2).foregroundStyle(.blue) }
                                else { Text(it["line"].string).font(.caption).foregroundStyle(.secondary).lineLimit(3) }
                                Text("見る").font(.caption.bold()).foregroundStyle(.blue)
                            }.frame(width: 260)
                        }.buttonStyle(.plain)
                    }
                }
            }
        }
    }

    @ViewBuilder private func active(_ h: JSON) -> some View {
        let items = h["active"].array
        if !items.isEmpty {
            SectionHeader(title: "進んでいる目標", count: h["activeTotal"].int)
            ForEach(items) { it in
                Button { nav.path.append(.caseDetail(it["caseId"].string)) } label: {
                    HStack {
                        VStack(alignment: .leading, spacing: 2) {
                            Text(it["title"].string).font(.subheadline.bold()).foregroundStyle(.primary)
                            Text(it["line"].string).font(.caption).foregroundStyle(.secondary)
                        }
                        Spacer()
                        StateBadge(state: it["state"].string, label: it["stateLabel"].string)
                    }.padding(10).background(.background.secondary, in: RoundedRectangle(cornerRadius: 12))
                }.buttonStyle(.plain)
            }
            Button("すべての案件") { nav.path.append(.allCases) }.font(.caption)
        } else if !h["firstRun"].bool {
            Button("すべての案件") { nav.path.append(.allCases) }.font(.caption)
        }
    }

    @ViewBuilder private func changes(_ items: [JSON]) -> some View {
        if !items.isEmpty {
            SectionHeader(title: "前回からの変化", count: items.count)
            ForEach(items) { c in
                Button { nav.path.append(.caseDetail(c["caseId"].string)) } label: {
                    CardBox {
                        Text(c["title"].string).font(.caption).foregroundStyle(.secondary)
                        Text(c["text"].string).font(.callout).foregroundStyle(.primary)
                        ForEach(c["items"].strings, id: \.self) { Text($0).font(.caption2).foregroundStyle(.secondary) }
                    }
                }.buttonStyle(.plain)
            }
        }
    }

    @ViewBuilder private func favorites(_ f: JSON) -> some View {
        if !f.isNull {
            SectionHeader(title: "よく使う")
            ForEach(f["panels"].array) { t in
                Button { nav.path.append(.panel(t["id"].string)) } label: { CardBox { Label(t["name"].string, systemImage: "rectangle.grid.1x2").foregroundStyle(.primary) } }.buttonStyle(.plain)
            }
            ForEach(f["templates"].array) { t in
                Button { nav.path.append(.template(t["id"].string)) } label: { CardBox { Label(t["name"].string, systemImage: "doc.on.doc").foregroundStyle(.primary) } }.buttonStyle(.plain)
            }
        }
    }
}

struct AllCasesView: View {
    @Environment(Model.self) var model
    @Environment(Nav.self) var nav
    @State private var cases: [JSON] = []
    @State private var showShelved = false

    var body: some View {
        List {
            Toggle("しまった案件も見る", isOn: $showShelved).onChange(of: showShelved) { _, _ in load() }
            ForEach(cases) { c in
                Button { nav.path.append(.caseDetail(c["id"].string)) } label: {
                    HStack {
                        VStack(alignment: .leading) { Text(c["title"].string).foregroundStyle(.primary); Text(c["conditionLine"].string).font(.caption).foregroundStyle(.secondary) }
                        Spacer()
                        StateBadge(state: c["state"].string, label: c["stateLabel"].string)
                    }
                }
            }
        }
        .navigationTitle("すべての案件").toolbar { HomeButton(nav: nav) }
        .task { load() }
    }
    private func load() { act(model) { cases = try await model.api.get("/api/cases\(showShelved ? "?shelved=1" : "")").array } }
}
