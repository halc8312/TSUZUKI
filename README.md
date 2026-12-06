# つづき

目的に向けて、AIが自分で調べ・まとめ・更新しつづける、自分専用の統合AI。iPhoneアプリ ＋ 自分専用サーバー。

```
ios/       iPhoneアプリ（SwiftUI・iOS 17+・XcodeGenでプロジェクト生成）
server/    サーバー（TypeScript・Fastify・SQLite）。実行はすべてここ。アプリを閉じても進む
deploy/    VPS1台に置くための Docker Compose と HTTPSの入口（Caddy）
docs/      設計書（design.md）と、段階ごとの完了カード（stage-reports.md）
```

## 状態（正直に）

| | |
|---|---|
| サーバー（段階1〜4） | 自動テスト 52件が通る。偽のAIで S1〜S7 相当を再現（本物のAIでは未実施） |
| iPhoneアプリ | **この作業環境にXcodeがなく、ビルドしていません**。`ci/github-actions-ci.yml`（`.github/workflows/` へコピーして有効化。このセッションの権限では workflows を push できなかった）のmacOS環境で初めてビルドされます。最初のCIで直しが必要になる可能性が高いです |
| 本物のAI（OpenAI・Claude・Gemini・DeepSeek） | 接続の形は各社の公開仕様から書いたもの。実キーでの通しは未確認 |
| 通知（APNs）・メール送信 | 実装済みだが、実サーバーに対しては未確認。未設定のときは画面に「未接続」と出る |
| Docker・Caddy | 構成を書いただけで、ビルドは未確認（サーバー本体の `npm run build` と起動は確認済み） |

## サーバーを置く（月 約 700〜1,000円）

自分専用なので、小さなVPS1台で足ります。**Hetzner Cloud の CX22（約 €4/月）** か、国内なら **さくらのVPS 512MB〜1GB** など。SQLiteを使うのでDBの別サービスは要りません。

1. VPSを借りる（Ubuntu）。Docker を入れる。ドメインのAレコードをVPSのIPに向ける
2. このリポジトリを置き、`deploy/.env.example` を `deploy/.env` にコピーして `DOMAIN` と `TSUZUKI_MASTER_KEY`（16文字以上のランダム。**失くすと保存したAPIキーは読めない**）を入れる
3. `cd deploy && docker compose up -d --build`
4. ペアリングコードを出す：`docker compose exec tsuzuki node dist/pair.js`
5. バックアップ：Docker ボリューム `tsuzuki-data` の `tsuzuki.sqlite` を、定期的に別の場所へコピーする

手元で試すだけなら：

```
cd server && npm ci
TSUZUKI_MASTER_KEY=ランダムな16文字以上 npm run dev   # 起動時にペアリングコードが出る
npm test                                              # 52件
```

## iPhoneアプリ

1. Mac で `brew install xcodegen`、`cd ios && xcodegen generate`、`Tsuzuki.xcodeproj` を開く
2. `ios/project.yml` の `DEVELOPMENT_TEAM` にチームIDを入れる（Apple Developer）
3. 通知を使うなら、Apple Developer で APNs 認証キー(.p8)を作り、`deploy/.env` の `APNS_*` に入れる。開発ビルドで試すときは `APNS_SANDBOX=1`、TestFlight・本番は 0 にし、`ios/project.yml` の `aps-environment` を `production` にする
4. 起動すると、サーバーのURL（`https://設定したドメイン`）とペアリングコードを聞かれる
5. 設定›接続先 で、使うAIのAPIキーを入れる。1つ入れれば、満たせる役割に自動で割り当てられる。案件ごとの変更は、案件の概要›「この目標の任せ方」から

## AIの選び方

OpenAI・Claude・Gemini・DeepSeek のほか、OpenAI互換の接続URLを持つ任意のモデルを追加できます。「調べる」役割は、Web検索を内蔵するモデル（OpenAI・Claude・Gemini）だけが選べます。別の検索APIは使いません。

## 仕様と決めたこと

- 設計書：`docs/design.md`（実装で変えた点は末尾）
- 段階ごとの完了カードと仮置き一覧：`docs/stage-reports.md`
