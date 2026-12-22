# 公開サーバーの脆弱性検査

## CI/CDの検査範囲

`.github/workflows/ci.yml` は全PR、mainへのpush、毎日01:30・14:30 UTC（日本時間10:30・23:30）のschedule、および`workflow_dispatch`による手動実行に対応する。定期実行の設定はmainへの反映後に有効になる。GitHub側の負荷で定刻より遅れる場合がある。

修正後のmainで定期検査をすぐ確認するには、GitHubのActionsで`CI`を開き、`Run workflow`でbranchに`main`を選んで実行する。全検査、safe-update全件、レポート集約、Issue報告を実行する。ほかのbranchの手動実行では検査とartifact保存を行うが、Issue作成・追記は行わない。過去の実行の再実行は元のコミットを使うため、マージ済み修正の確認には新しい手動実行を使う。

| 検査 | 対象と失敗条件 |
| --- | --- |
| govulncheck | Go標準ライブラリ・依存関係の既知の脆弱性。呼び出し経路に到達する問題で失敗。Desktopとserverの両ビルド条件を検査 |
| gosec | コードの危険な実装パターン。medium以上で失敗。Desktopとserverの両ビルド条件を検査 |
| Parser fuzz | CSVのストリーム上限、認証JSONの重複キー、JPEG/PNG/GIF/WebPコンテナ境界。PRでは固定seed corpusを既存Go試験で実行。定期・手動では各120秒の入力変異試験を実行し、panic・不変条件違反・実行失敗で失敗 |
| npm audit | frontendの依存関係。high以上で失敗 |
| Trivy | Omni MoneyイメージのOS・ライブラリ。修正版のあるHIGH/CRITICALで失敗。`ignore-unfixed: true`のため未修正の問題は除外。Docker Releaseでは各アーキテクチャを**タグなしのdigestとしてpushしてから**スキャンし、両方成功した後にのみrelease tagを公開する |

Goのgovulncheck/gosec等はPR、定期schedule、手動実行で実行し、main pushではGo checksジョブを省略する。各jobの条件は `ci.yml` を正とする。Docker Releaseは各アーキテクチャのTrivyを公開前に実行し、次の順序を守る: タグなしdigest push → アーキテクチャ毎のTrivyスキャン → staging index作成 → build provenance attestation付与 → `gh attestation verify`（署名workflow・source ref・GitHub-hosted runnerを固定）→ version/latestタグ公開。スキャン・attestation・検証のいずれかが失敗するとrelease tagは作られない。配備側は`scripts/resolve-image-digest.sh --verify --repo OWNER/REPO`でprovenance検証を必須とする。

`ci.yml`の`workflow_dispatch`で`release_rehearsal`を有効にすると、共通OSSチェック後に`release-docker.yml`を**リハーサル**実行できる。releaseと同じビルド・スキャン・attestation・検証を行い、version/latestタグは公開しない（`rehearsal-staging`タグのみ更新）。VERSION変更を伴う本番Releaseの前に、GitHub ActionsのCI画面のRun workflowで対象branchを選び、`release_rehearsal`を有効にして、経路全体を検証する。CI成功は、未修正の既知問題や静的解析で分からない設計上の問題がないことを保証しない。Pangolin、Newt、Gerbil、Traefik、Badger、VPS/TrueNASそのものは別配備のため、このCIの検査対象ではない。

Parser fuzzは追加の定期・手動専用matrixで3対象を最大2job並列、各jobのfuzz workerを1に制限する。入力はCSV 16 KiB、JSON 8 KiB、画像コンテナ64 KiBを上限とし、DB・本番データ・外部サービスには接続しない。画像はコンテナ検証のみで、任意画像のピクセル展開は行わない。各対象の試験時間は120秒、失敗入力の縮小は10秒、Go試験全体は4分、子プロセスは6分、jobは10分で打ち切る。PR/pushではこのmatrixを省略するが、PRの既存`go test ./...`は固定seedを実行する。必須チェック名`Go tests`は定期・手動のfuzz成功、それ以外の省略を明示検査する。

失敗したfuzz入力は`parser-corpus-*` artifact、結果は既存の`security-*` artifactで7日間保存する。再現入力を公開Issue本文に転載せず、実行ログへのリンクのみ通知する。失敗corpusを取得して該当packageの`testdata/fuzz`へ配置した後、そのpackageで`go test -run='Fuzz対象名/ハッシュ'`を実行して再現し、修正時はcorpusを回帰試験として追加する。対象名の誤りで試験が実行されない場合を成功扱いしないよう、GoのJSONイベントで対象の開始・変異実行数・対象とpackage両方の成功を確認する。時間制限内のfuzz成功は、すべての入力について安全であることの証明ではない。

## picomatchの承認済み一時修正

公式4.0.7にGHSA-fc5q-39xc-vjpfのsource修正を加え、`frontend/vendor/picomatch`から使用する。上流のname/versionは維持し、MIT本文と変更説明を同梱する。追跡先はIssue #348。これは公式版の更新ではなく、一時的に本repositoryで保守するsecurity backportである。

local file依存はnpm auditだけでは検査できないため、`security-reports.mjs npm`は元の4.0.7をnpm公式advisory APIでも検査する。全source hash、ファイル集合、実際のimport先、lockのlocal参照を検証し、npmのadvisory identityとOSVの全文が承認時の内容に一致する場合だけ既知の修正を`remediations`へ記録する。新しいadvisory、同じCVEの内容変更、source drift、ネットワーク不備は対応済みと扱わない。npmの生結果とlocal依存向けの生結果もartifactへ保存する。

build/dev/previewとDesktop frontendの入口でもsource検証を必須とする。共通OSS jobでsourceを固定した上流テストを改変せず実行し、実installed dependencyの攻撃入力・source drift・新CVE・advisory変更を検証する。古いコードのReDoS再現は隔離した子processを期限で停止して確認し、通常アプリは起動しない。

公式stable版が公開されたら、修正根拠と回帰試験を確認し、公式版の採用・vendor/override/一時検証の撤去を別PRにする。通常の版更新先は`feat/update-source-version`。再発防止と通常の脆弱性検査は残す。Issue #348は一時修正の導入だけでは閉じない。

revision 2では、GitHub Advanced SecurityのCodeQL alert #8が検出した、backslash除去時の二次時間の正規表現も線形走査へ修正した。元の括弧・escape・改行の扱いは短入力の全列挙で比較し、長い攻撃入力にも期限を設けて検証する。公式版への復帰には、当初のextglob ReDoSとこの問題の両方の回帰試験が成功することを要求する。

2026年11月19日の再確認で、元のGHSA-fc5q-39xc-vjpfが撤回されたことをGitHub advisory databaseとOSVで確認した。上流メンテナーは、信頼できない利用者にglobを定義させないことを利用前提として説明している。公式latestは引き続き4.0.7であり、撤回を修正版の公開やコードの修正と同一視しない。変更内容を確認してOSV全文のsnapshotとhashを更新し、manifestのadvisoryReviewとIssue #348へ記録した。現在のnpm監査にはこのadvisoryのactive findingもremediationもない。source修正の撤去は同Issueで再評価し、source hash・全import先・将来のadvisory変更・取得不備の必須検査は維持する。

## npmのlocal依存とOSS用途一覧

package-lock v3のnode_modulesにあるlinkは、resolved先のmetadataから版・license・dev属性を取得する。source側のrecordを別packageとして数えない。欠落・循環・領域外の参照・矛盾した版はerrorにする。実bundleに残ったlocal sourceも、dev属性にかかわらず配布対象へ含め、通常の承認を要求する。

用途一覧・bundle解析・配布ライセンス収集は共通のlock解釈を使う。Dependabotの自動同期は、trusted baseに存在する変更のないlocal依存だけを保持し、参照先・版・metadataを変更する候補はmanual reviewへ戻す。依存mapはkeyの並び順ではなく内容を比較する。

OSS checkは自動refreshや自動承認を行わない。不一致時には変更file名と`licenses/build/oss-check-candidate.json`を出力し、CIでは失敗を維持したまま診断artifactへ保存する。通常のunit検査でも、現在のlockとcommit済みnpm用途一覧の一致を確認する。

## 定期・手動検査のIssue報告

Go検査の前提stepでは、frontend依存のinstallとembed用の実buildだけを行う。npm auditは独立したFrontend jobで必須実行し、失敗すれば全体の必須判定も失敗する。npmの指摘を理由にGoの検査まで止めない。embed build自体に失敗した場合は、Go解析を実行できたものとして扱わず、欠落・検査エラーを通知する。

このリポジトリのmainでの定期・手動実行では検査のJSON結果からIssueを自動作成する。GitHubが自動発行する`GITHUB_TOKEN`を使い、Issue報告ジョブだけに`issues: write`を与える。追加Secretは不要。PR・push・fork・main以外のbranchではIssue作成を実行しない。

### Issue作成のルール

- govulncheckは到達可能なsymbol、npmはhigh以上、Trivyは修正版のあるHIGH/CRITICALを対象にする。gosecのmedium以上は「静的解析」と明記し、既知CVEの検出と区別する。
- 配布imageのTrivy検出のうち、[固定入力の監視](pinned-input-security.md)が同じものを製品に入るP1として個別に通知する部分（実行用imageの土台のOS package、ルートの`go.mod`から作る`app/omni_money_server`と`draft-image-worker`のGo依存・Go標準ライブラリ）は、このIssueを作らない（`scripts/security-reports.mjs`の`pinnedCoverage`）。必須判定は変えず、これらの検出でもjobは失敗する。それ以外（ほかのbinary・npm等）は従来どおりIssueにする。以前に作ったこの部分のIssueには、固定入力の監視で追跡する旨を1回だけコメントする。
- スキャナーと対象パッケージで同一性を判定し、同じパッケージの複数advisory（識別子）は1つのIssueへまとめて本文に併記する。gosecはルールとファイル・行で判定する。Desktop/serverで重なるGoの問題は1件にまとめ、検査条件を併記する。
- 対象、深刻度、検出版または影響範囲、修正版・更新候補、実行ログへのリンクを記録する。GoのDBが深刻度を提供しない場合はUNSPECIFIEDと明記する。
- このワークフローが自動作成した同じ問題のOpen Issueには、内容が変わったときだけコメントする。実行日・run IDの変化だけでは追記しない。既存本文や人間のコメントを上書きしない。手動で作成したIssueは自動照合の対象外。
- ClosedのIssueを再オープンしない。閉じた問題を再検出した場合は新しいIssueを作る。検出が消えても自動クローズはしないので、対応PR・人間の確認で閉じる。
- 通信障害、不完全なJSON、先行ステップ失敗、artifact欠落・ダウンロードや整合性検証の失敗は「検査エラー」のIssueにする。脆弱性がないという判定にはしない。Parser fuzzの失敗・未完了も「検査エラー」として通知する（既知CVEの検出とは区別する）。一般テストの失敗はActionsの実行結果で確認する。
- 検査エラーや検査・テストの問題のIssueがopenのとき、後の実行で同じ検査・jobが正常に完了したら、「回復しました」と実行ログへのリンクを1回だけコメントする。自動では閉じない。再び同じ失敗が起きたら変化としてコメントし、その後の回復も再び記録する。
- Issue報告のAPIエラーもCIを失敗させる。1回の新規作成・追記は合計25件までとし、超過時は失敗を表示する。残件は次回定期実行、新しい手動実行、またはその実行の再実行で処理する。回復の記録と案内のコメントはこの残りの件数で書き、収まらない分は次回に回す。

Issue報告ジョブは同じ実行・同じattemptのartifactだけを読む。過去のattemptの結果を混在させないため、再試行時は **Re-run all jobs** を選ぶ（失敗ジョブだけを再試行すると、そのattemptで未実行の検査が欠落扱いになる）。スキャナー側は読み取り権限のみで、Issue書き込み用トークンはスキャナーへ渡さない。Issue報告ジョブはレポートをデータとして解釈し、外部の説明文からコマンド・URLを実行しない。公開Issueへソースコード断片や生のstderrは転載しない。レポートの保存期間は7日。

同じbranchの定期・手動実行は同じconcurrency groupで直列化し、mainへのpushや新しい定期・手動実行で進行中の検査をキャンセルしない。公開リポジトリは60日間活動がないとscheduleが自動無効化されるため、Actions画面で有効状態を確認する。

ローカル検証は`node --test scripts/security-monitoring.test.mjs`。架空の検出結果と模擬GitHub APIを使用する。

## 依存関係の自動更新とリポジトリ設定

`.github/dependabot.yml` が、Go module、frontendのnpm、workflowのSHA pin、Dockerfileのbase image digestを毎週の更新PRとして提案する。既知脆弱性の検出（npm audit・govulncheck・Trivy）とは別の仕組みで、更新PRも通常のCIとレビューを通る。

次の3つはGitHubリポジトリの設定であり、CIやリポジトリ内のファイルでは強制できない。管理者が有効化し、GitHubのSettings/Actions画面で状態を確認する。

- **Dependabot alerts / security updates**: 既知脆弱性に対する修正PRを自動作成する
- **Secret scanning / push protection**: 誤ってcommitした鍵やtokenを検出し、push時に拒否する
- **Code scanning (CodeQL default setup)**: GoとJavaScriptのデータフロー解析を継続実行する

無効化されていてもCIは成功するため、定期実行のたびにこの節の設定が有効か確認する。

## Wailsの開発・ビルド用Echo

EchoのIPヘッダー偽装による回数制限回避（CVE-2026-118653）と、リバースプロキシによる偽の`X-Real-IP`転送（CVE-2026-118651）は、公式のv4.16.3で修正されている。[公式の修正説明](https://pkg.go.dev/github.com/labstack/echo/v4@v4.16.3#readme-client-ip-security-migration-since-v4-16-3)

Wails本体は公式版のまま、`go.mod`でEchoの修正版を指定する。Echoを使うWailsの開発用アプリには、このプロジェクトの依存指定が適用される。別途`go install .../cmd/wails@バージョン`で導入するCLI自体はプロジェクトの依存指定を使わないが、現行CLIにはEchoが含まれない。DesktopのCIでは導入したCLIの`go version -m`も読み、Wailsが`go.mod`の選択版と一致すること、独自置換がないことを確認する。将来CLIがEchoを含む場合は、その版もプロジェクトの選択版と一致しなければビルドへ進めない。

サーバーのHTTP処理はEchoを使わず、信頼するプロキシだけから転送情報を受け取り、処理後に転送ヘッダーを除去する。直接接続と信頼プロキシ経由の両方について、偽のIPを変えてもログインの回数制限を回避できないことを回帰テストで確認する。配布対象への実際の組み込みはOSSの6構成の依存検査で判定し、CLI依存を理由に配布用ライセンス画面へ追加しない。

`backend/middleware/echo_security_test.go`は選択されたEcho自体についても2件の挙動を検証する。テストだけでEchoのmiddlewareをimportするため、`go.mod`上のEchoは直接依存になるが、productionへの組み込みを意味しない。回数制限とプロキシの検証には記録用のHTTP request/responseと代替transportを使い、待受ポートは開かない。

Echoは公式v4.16.6、`golang.org/x/net`はv0.62.0を`go.mod`で選択する（2026年12月9日の`go.mod`）。後者はdev用検査が検出したGO-2026-6860／GO-2026-6866のDB記載修正版である。2026年11月15日の確認では、Goの脆弱性DBはGO-2026-6872／GO-2026-6875についてEcho v4系の修正版を未登録としていた。2026年12月9日の確認では、両IDにEcho v4系の修正版4.16.3が登録済み（DBの更新日は2026年11月24日）で、選択中のv4.16.6はその修正版以上である。公式のv4.16.3以降の修正説明と実際の回帰試験の結果を併せて記録する。DB登録後のdev用スキャナーの結果は手動診断で確認するまで未確認であり、指摘が出た場合は失敗として維持する。

開発ブラウザ経路は、Wailsの公式修正版を待つ間、`.github/workflows/wails-dev-integration.yml`の`workflow_dispatch`から実行する手動診断として維持する。GitHub Actionsの`Wails development diagnostics (manual, Issue 299)`で対象branchを選ぶ。既知の再接続オーバーレイの`null.nodes`例外とdev用スキャナーの指摘は、その診断workflow内で引き続き失敗になる。通常CI・Desktop配布判定の依存先からは外し、公式修正版待ちで既存の検証・配布が連鎖的に失敗しないようにする。[Issue #299](https://github.com/ShiningWank0/Omni_Money/issues/299)は、検査を分離しただけでは解決にならず、実際の修正版で実行結果を確認するまで閉じない。2026年12月9日の確認では、Wails 3の公式安定版は`go.mod`と同じv3.1.0のままで、v3.2.0はnightlyのみである。Wails 2の再接続オーバーレイの上流修正PR（wailsapp/wails#6357）は未マージで、server modeの`Application.Quit()`終了失敗も公式版では未修正のため、公式修正版は未リリースとして扱う。

固定したUbuntu環境とSQLCipher、Xvfb・D-Bus、npm lock対応のChromiumを使用し、2経路を独立したmatrixで検証する。Wails 3のCI専用binding hostは`server,omni_wails_browser`で構築し、製品のserver entrypointとは分離する。`assets`は実frontend生成物のコピーを配信し、backend再起動後の再読込、旧capabilityの拒否と新規発行を確認する。Wails 2の再接続overlayを合格条件として流用しない。`vite`は一時コピー内で公式CLIの`wails3 task ci-browser-build`を実行し、同じ固定Go依存のhostを構築する。実Viteのproxy配信、VueのHMR、ページ再読込なしのGo呼出し継続を確認する。Go IPCはWails 3のHTTP POSTの送受信として記録し、WebSocket frame数へ置き換えない。

CI専用hostの公開listenerはHTTPSのloopbackに限定し、試験ごとの証明書だけを信頼する。Host、Origin、Secure/HttpOnly/SameSite Strictのprocess別capabilityを照合する。events/streamとHMRのWebSocketにも同じ入口検査を適用する。backendへのHTTP直結はprocess別のproxy tokenで拒否する。ログや証跡へpassword・回復code・capability・proxy tokenを記録しない。listener、Vite、子process、private profileの削除も合格条件とする。Issue #299は実動作の証跡なしに解決済みとせず、引き続き手動診断として扱う。

両経路で実HTTP、実WebSocket経由の`GetDesktopVaultStatus`、Desktop初期画面、OSS画面の開閉、正常終了を検証する。不正Host、不正・欠落Origin、不正・欠落capability cookieの拒否と、正しい条件のWebSocket受理も実通信で確認する。`assets`ではバックエンドを停止・再起動し、同じページで再接続オーバーレイの表示・消失、capability更新、Go IPC復旧を確認する。ブラウザー例外は保存し、ほかの操作が成功しても合格にしない。

`go version -m`からWailsとEchoの選択版、独自置換なし、dev/desktop/WebKit/SQLCipherタグ、CGO、OS/CPUを検証する。Vite経路ではCLI自身と、CLIが実際に生成したdevバイナリも確認する。`govulncheck-dev`は同じdevビルドタグで到達可能な脆弱性を調べ、検出・検査失敗をそのまま失敗とする。dev用の結果は手動診断のartifactへ保存する。通常CIのセキュリティ報告は、そのworkflowが実際に生成する配布版・server用等のレポートを必須とし、未実行のdevレポートを欠落扱いにしない。配布対象のスキャナーの指摘・実行失敗・レポート欠落は引き続き失敗として扱う。

Linux・GitHub Actions・仮想画面を必須にし、ローカルでは実アプリを起動しない。HOMEは変更せず、XDGデータとブラウザープロファイルをCIの一時領域へ隔離する。操作・応答・終了に期限を設け、失敗時もプロセス群を終了させ、WailsとViteの待受終了と一時データ削除を確認する。`wails-echo-dev-{assets,vite}-実行回数` artifactへコミット・版・バイナリSHA256・ビルド情報・段階別結果・ブラウザーエラー・アプリログを保存する。証跡が欠けた場合も失敗とし、保管庫とブラウザープロファイルは保存しない。

通常CIでは4種のDesktopビルドにdevタグのコンパイルと実バイナリ内のWails/Echo版の一致確認を必須で追加し、Echoのセキュリティ回帰試験と配布版のネイティブ検査も維持する。既存の必須チェック`Go tests`は、Desktop検証が必要なPRでその成功を要求する。Desktopの署名は配布ビルド・パッケージ検証の成功を、公開は加えて署名の成功を必須とする。未解決の開発用ブラウザー検査を、配布版の合否として扱わない。

配布版の検査では、Desktop releaseの`Verify packaged Linux app`で、実配布アーカイブを展開した**同じproduction実行ファイル**をネイティブWebViewで起動する。`scripts/wails-native-integration.mjs`は公式Wailsの選択版、production/desktop/WebKit/SQLCipherタグ、CGO、OS/CPU、開発用Echoの非混入を照合する。既存の構成別OSS・実バイナリ依存・SQLCipher検査も維持する。再ビルドしたテスト専用アプリやテスト用API、JavaScript注入は使わない。

CI専用のXvfb・D-Busとウィンドウマネージャーを使い、`scripts/wails-native-ui.py`がAT-SPIで起動したPIDの画面だけを操作する。初期設定前のOSS表示、実際のGoバインディングによる保管庫作成と回復コード受取確認、通常メニューのOSS表示、ロック画面のOSS表示、ロック解除、正常終了、同じ一時保管庫での再起動・再解除を検証する。パスワードはテストごとに生成し、HOMEは変更せずXDGデータ・設定・キャッシュとD-Bus起動環境を一時領域へ隔離する。期限・失敗時のプロセス終了・一時データ削除を必須とし、画面や保管庫をartifactへ保存しない。`wails-native-linux-integration` artifactには版・バイナリSHA256・固定名の操作結果・終了／後片付け結果とログだけを保存する。

公式修正版が公開された後、その版を固定して手動の実結合テストを再実行する。ブラウザー例外なし、再接続オーバーレイの表示・消失、Go IPC復旧、正常終了と後片付けまで全項目成功し、Echoの検査結果も確認した後、開発ブラウザー検査を通常の必須CIへ戻して成功を確認する。

ネイティブGUI操作と開発用ブラウザーの実行検査はLinux/amd64が対象であり、macOS/WindowsのGUI操作まで検証したことにはならない。他の3種のDesktop配布物はビルド・パッケージ・OSS・SQLCipher検査に加えてdevタグのコンパイルと依存版を検証する。Desktop検証が必要と判定されたPRでは、既存の必須チェック`Go tests`もDesktop releaseの成功を要求し、失敗・キャンセル・想定外のskipでは合格しない。

## パスキーログインの情報漏えい対策と限界

現行Frontendのパスキーログインは `/api/auth/passkeys/discover/begin` と `/finish` を使用する。メール入力なしのdiscoverable ceremonyを開始し、開始応答にuser別のcredential候補を含めない。選択されたcredentialの署名、challenge、RP/origin、user handle、user verification、期限、一回限りの利用を検証してから本人のVaultを開く。標準パスキーはserver-custody envelopeを使用し、PRF出力を要求しない。旧形式の互換処理と自動移行は [server安全モデル](server-multi-vault.md#passkey-authentication) を参照。

### メール指定の互換login API

有効なメール形式について、アカウント不存在・無効化・パスキー未登録でも、メール指定の公開login/beginは架空の候補を含む認証開始応答を返す。候補数は登録上限の10件に揃え、transport情報を省略する。架空IDとPRF saltは目的分離した永続秘密鍵と正規化メールから決定的に生成する。login/beginは関数全体に、login/finishは全ての失敗応答（架空ceremonyを含む）に100msの応答時間下限を設け、成功時のみ下限を適用しない。秘密鍵は既存control DB鍵からHKDFで導出するため、追加設定・DB移行は不要。

架空候補はサーバー側の認証許可リストに入れず、架空アカウントのceremonyはfinishで拒否する。本物の署名、challenge、RP/origin、user verification、本人のcredential、期限、一回限りの利用を引き続き検証する。検証後は標準パスキーのcustody envelopeを開き、旧PRF envelopeの互換経路ではPRF出力でVault鍵を開く。

この変更はHTTP成否・候補数・架空値の使い回し方からの直接的な判別を抑える。既存の非discoverableパスキーとの互換性のため、実credential IDとその長さ、PRF saltをブラウザーへ渡す方式は維持する。既知IDとの照合、認証器固有の形式・長さの統計的推測、登録変更前後やcontrol DB鍵のローテーション前後の比較、負荷時の時間差まで隠すものではない。この限界はメール指定の互換APIに対するもので、現行Frontendのdiscoverable開始応答にはuser別のallowCredentialsを含めない。

[WebAuthnのUsername Enumeration / Privacy leak via credential IDs](https://www.w3.org/TR/webauthn/#sctn-username-enumeration) に沿った互換性を維持する緩和策として扱う。

## 台帳の金額に対する形式検証

Go checks は `backend/validation/amount.go` の実装を Go の構文木と型情報から読み、Z3 で次の条件を検証する。

- 取引金額は 1 円から 10 億円までのときに限り受理する。
- 符号付き64ビット整数の加算・減算は、数学的な結果が64ビットに収まるときに限り成功し、成功時に正確な値を返す。

実装の演算は64ビット、仕様の加減算は符号拡張した65ビットで表現する。定義域のどこかで両者が異なるかを SMT ソルバーに問い合わせ、矛盾が証明された場合（`unsat`）にその関数を合格とする。`sat` は違反した関数を報告して CI を失敗させる。解析対象外の Go 構文、ソルバー異常、時間切れも失敗として扱う。証明範囲はこの3関数の入力と戻り値であり、呼び出し元が検証を行うことやデータベースへの保存処理は別途検査する。

定期 CI の `formal-ledger.json` には関数ごとの結果と再実行用の SMT-LIB 式を保存する。既存のセキュリティ集計で、証明が反証された関数を静的解析の Issue として記録する。ある関数の解析やソルバーが失敗した場合は検査エラーを通知し、同じ実行で別の関数に見つかった違反も報告する。

CI は Z3 5.3.3 の Linux amd64 公式アーカイブを SHA-256 で検証して使う。同じ検査はリポジトリのルートで `bash scripts/formal-security/check.sh` を実行する。別の OS では Z3 を用意して `go run ./scripts/formal-security -z3 /path/to/z3` で実装の証明を実行できる。[Z3 の公式配布](https://github.com/Z3Prover/z3/releases/tag/z3-5.3.3)


## Unix シークレットの権限検査

Go テストは通常ファイルの Unix 権限512通りについて、所有者・グループ・その他の利用者に許す読み書きの仕様と、本番の `validateFileInfo` の結果を全数比較する。整合性保護ファイル、ホストの機密ファイル、Compose の `/run/secrets` 直下、同ディレクトリの下位パスの4条件で計2,048ケースを検査する。対象は1バイトの通常ファイルのメタデータ判定で、ファイルの所有権、実際のオープン操作、Windows ACL は範囲に含めない。`go test ./backend/secretfile -run TestAllUnixSecretPermissionModes` で再実行できる。
