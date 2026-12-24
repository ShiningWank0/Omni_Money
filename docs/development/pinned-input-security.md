# 固定した入力の脆弱性検知と通知

固定した環境やbinaryも、同じ取得物を新しい脆弱性情報で継続して検査する。再ビルドや最新版への置換を検査の前提にしない。既存のDependabot、npm audit、gosec、govulncheck、配布imageのTrivy検査は維持する。

## 検査する実体

| 対象 | 取得元・検査方法 |
| --- | --- |
| Ubuntu・Alpine builder/runtime | consumer lockのOCI digestを直接Trivyで検査。amd64/arm64を別々に指定する |
| BuildKit・SBOM生成image | Docker lockのdigestを直接検査。Dockerfileに追加された外部base imageも自動で登録する |
| Docker Engine同梱のcontainerd/runc、Buildx、Compose、Trivy、GitHub CLI、Grype、ORAS | SHA256を照合したbinaryを展開し、Trivyで埋込Go module・Go版を静的解析する。製品binaryを実行しない |
| MSYS2全package | 保存済みOCI artifactからhash検証したpackages.txtだけを取得。公式SRCINFOとCycloneDXのCPE/PURLを使い、保存していた版のSBOMをGrypeで検査する |
| OpenSSL・Tcl・Node・Xcode | 実際のsource lock・版定義からCPE付きSBOMを作り、Grypeで照合する |
| SQLCipher・CI用WebView2 Runtime | NVDの製品keywordに一致するCVEを収集し、CVE CNAの製品名・version範囲で照合する。判定不能な記法・製品名はAdvisory要確認Issueにする。Edgeの版をWebView2の版として扱わない |
| SQLCipherに入っているSQLite | 各OSのビルドスクリプトに記録したSQLiteの版（`SQLCIPHER_SQLITE_VERSION`）を、NVDのCPEのversion範囲とCVE CNAのversion範囲の両方で照合する。どちらかが該当すれば検知とする |
| アプリとGo製CIツール | 通常のgo.mod/sum、旧gosec.mod/sum、専用tool moduleを自動検出し、選択中のmodule graphをOSVで検査する。固定版を直接取得する旧govulncheck・actionlint・Wails 2 CLIとGo標準ライブラリも対象にする |

Go検査は、過去のgo.sum全行を使用中の依存とみなさず、コピーしたmanifestから`-mod=readonly`で選んだ版を使用する。検査はCI内で行い、アプリのbuildや取得したツールの実行を必要としない。OSVの版照合は、既存govulncheckの「到達可能な脆弱性」検査と区別する。

配布binaryの検査には`trivy rootfs`を使用する。`trivy fs`ではGo binary等のindividual package analyzerが無効になるため、この用途では使用しない。取得済みの実binaryから`gobinary`のpackage一覧を得られなかった場合は検査エラーにする。各対象の合否・指摘数・未照合数・更新候補数もCIログへ出力する。

新しいlock fileやDocker toolを未登録で追加した場合はinventory検証を失敗させる。通常のGo tool moduleとDockerfileのbase imageは追加を自動検出する。新しい独自形式を追加するときは検知方法も登録する。

## 実行と権限

`.github/workflows/pinned-input-security.yml`が毎日18:43 UTC（翌03:43 JST）のscheduleとmainの手動実行で検査する。同じrepositoryからのPRでは読み取り専用の検査を実行し、Issueは作成しない。forkのPRはローカルfixture検査だけを実行する。

```mermaid
flowchart TB
  L[実lock・source版・module定義] --> I[検査対象と入力hash]
  I --> O[保存OCI imageの両arch検査]
  I --> B[固定binaryの静的検査]
  I --> M[MSYS2・native・CNA照合]
  I --> G[選択Go module graphのOSV照合]
  D[各回に取得する脆弱性DB・vendor情報] --> O
  D --> B
  D --> M
  D --> G
  O --> R[同一commitに対応するreport artifact]
  B --> R
  M --> R
  G --> R
  R --> P[別jobがschema・全対象・入力hashを検証]
  T[mainの定期・手動実行のみ] --> P
  P --> J[影響の台帳とpackageの記録で段階・判定]
  J --> N[個別Issue・まとめて解消するIssue・環境ごとのまとめ・変更コメント]
```

scanner jobは`contents: read` / `packages: read`だけを持つ。`issues: write`を持つ通知jobは、検査対象のarchiveやprogramを実行しない。PR、fork、main以外の手動実行からIssueを作成することも拒否する。

外部Actionはfull SHA、追加したGrype/ORASは版とSHA256で固定する。Trivyは共通の既存lockを使う。DBは各jobの空のcacheへ新たに取得し、binaryとDBのidentity、raw scan、生成SBOM、vendor metadataのhashを`pinned-evidence-*` artifactへ保存する。認証設定や取得したbinary archiveは保存しない。

## 通知と合否

| 分類 | 意味 |
| --- | --- |
| 脆弱性 | package版・CPE/PURL・CNA版範囲に一致した候補。下の「製品に届く経路」で個別通知・まとめのみ・記録のみに分ける |
| Advisory要確認 | 製品keywordには一致するが、製品やversion範囲を自動判定できない |
| 更新候補 | 新しいstable releaseがある。これだけで脆弱性があるとは断定しない |
| 検査範囲の不足 | 保存packageにCPE/PURL等がない、旧版の対応付けを確実に作れない、OS supportが終了した等 |
| 検査エラー | DB・feed・保存物の取得失敗、checksum/schema不一致、不完全なmodule graph、artifact欠落等 |
| 判断の見直し | 影響の台帳の見直し期限が過ぎた、または台帳の根拠のファイルから記録した記述がなくなった |

このworkflowは通知用であり、候補・更新情報・既知の識別情報不足だけではjobを失敗させない。reportのfindings/partialをcleanへ書き換えず、全件をartifact、対象別件数をjob summaryへ残す。mainの定期・手動実行ではIssueへ通知し、PRでは書込を行わない。job成功は「脆弱性なし」や「全package照合済み」を意味しない。

取得・解析・checksum/schema検証の失敗、対象やreportの欠落、未登録lock、通知失敗は引き続き失敗する。通知は収集jobの失敗後も動き、reportの取得失敗自体も検査エラーIssueにする。既存のnpm audit・gosec・govulncheck・配布imageのTrivyの必須判定はこの変更の対象外である。

検査エラーと、このworkflowの検査・テストの問題（`[Bot][CI: 検査・テストの問題]`）のIssueがopenのまま、後の実行で同じ検査対象・jobが正常に完了したときは、「回復しました」と実行ログへのリンクを1回だけコメントする。自動では閉じない。回復のコメントはIssueの最新の状態として記録するため、同じ失敗がまた起きると変化としてコメントし、その後の回復も再び記録する。

配布imageのTrivy検査（CIの「Docker image build」）は必須判定を続けるが、この監視が同じものを通知する部分のIssueは作らない。実行用imageの土台のOS packageは `images/alpine-runtime`（Dockerfileの最終stageの `FROM` と同じdigest。別のbase imageに替えても、Dockerfileのbase imageは自動で検査対象に入る）、`app/omni_money_server` と `draft-image-worker` のGo依存・Go標準ライブラリは `modules/go.mod` と `modules/Go-toolchain`（同じ `go.mod` から、同じGo版でbuildする）が、どちらもP1としてすべて個別に通知する。ほかのbinaryやpackageの検出は、CIのIssueとして従来どおり通知する。詳細は [セキュリティ監視](security-monitoring.md) を参照する。

### 製品に届く経路による脆弱性の判定

件数の多さでは決めない。部品がリリースした製品に届く経路で段階を決め、段階・深刻度・使える公式修正版の有無で通知を決める。どの判定でも、検知は結果ファイルと環境ごとのまとめに全件残す。

| 段階 | 意味 | 個別に通知する条件 |
| --- | --- | --- |
| P1 製品に入る | 配布物の中身になる（実行用イメージ、アプリのGo依存とGo標準ライブラリ、静的に入るSQLCipher・OpenSSL・MinGWのCランタイム） | すべて |
| P2 製品を作る | 配布物をコンパイル・リンク・ビルド・SBOM生成する道具と、その実行時ライブラリ | 使える公式修正版がある、High以上、または深刻度が未評価 |
| P3 CIだけで使う | 試験・補助の道具・OSの道具。製品の中身を作らない | 使える公式修正版がある、または「秘密情報・ネットワーク入力を扱う」印があってHigh以上 |
| P4 実行コードを含まない | ヘッダー・文書・データだけのpackage | なし（記録のみ）。CVEの説明がヘッダーやデータ自体の欠陥と読めるものはP2として扱う |

- 個別通知は `scripts/pinned-security-impact.mjs` が判定する。判定は検知ごとに行い、環境×ソースパッケージの単位で最も強い判定を採る。
- 「使える公式修正版」は、固定している物の新しい版で判定する。Ubuntu・Alpine・MSYS2・Go module・固定版から作るSBOMの部品は、検査元のpackageの修正版を使う（日付のように版として導入できない値は数えない）。Buildx・Engine・gh・Trivyなどのツールは、同じ検査の `updates/<名前>` が新しいstable版を報告したときだけ「あり」とする。ツールに入っているライブラリの修正版だけでは「あり」にしない。公式イメージ（Node・Go・SBOM生成）は新しい版を自動で照合する手段がまだないため「なし」と扱う。
- 深刻度が未評価（UNKNOWN、GO-番号など）のものは、P1とP2ではHighと同じに扱う。
- 台帳にない環境や、既定の段階を持たない環境で例外に当たらない部品は、P2の「役割が未登録」として個別に通知する。
- P4は人の判断では決めない。固定環境を作るときに保存するpackageごとのファイル一覧の記録（`build/security/package-profiles/<環境>-<arch>.json`）で `hasCode: false` のものだけをP4にする。記録がない、読めない、`image` が今の固定値（`build/locks/` の値）と一致しない場合はP4にしない。P1の部品はP4にしない。
- P4の部品でも、説明が `uapi`、header file、`include/`、`.h`、kernel headers、locale・翻訳ファイルなど、ヘッダーやデータ自体の欠陥と読めるものはP2に上げる。ネットワークの「header」のような語だけでは上げない。
- バイナリ名からソースパッケージへの対応にもpackageの記録を使う。記録がない環境（Alpineなど）では、検査元が報告するソースパッケージ名（TrivyのSrcName）を使い、それもなければバイナリ名のまま扱う。記録がある場合は記録を優先する。

### Issue の単位と変化の判定

個別Issueの単位は「環境×ソースパッケージ」とする。CPU違い（amd64/arm64、x86_64/aarch64）と、同じソースの複数バイナリ（例: busyboxのbusybox・busybox-binsh・ssl_client）は1件にまとめる。どのCPUを同じ環境とみなすかは台帳の `results` で決める。役割が異なるUbuntuのamd64とarm64は別の環境である。

個別に通知する理由が「使える公式修正版あり」だけのもの（P1ではなく、High以上・深刻度未評価・印のあるHigh以上・役割が未登録のどれにも当たらないもの）は、対応が「固定した入力を新しい版にする」1つにまとまるため、個別Issueを作らない。

- 修正版をpackageで判定する環境（`fix.kind` が `package`）は、まとめて解消するIssue（`[Bot][Security: 更新でまとめて解消] <環境>`）1件に、環境・ソースパッケージ・CVE・深刻度・検出版・修正版を一覧で載せる。同じ保存イメージから記録を作る環境（`profile.pin` が同じ。Ubuntuのamd64とarm64）は、取り直しが1回で済むため1件にまとめる。変化の判定とコメントは個別Issueと同じ。一覧が空になったときは、関係する環境の完全な検査のあとに1回だけ記録する。
- 修正版を新しいreleaseで判定するツール（`fix.kind` が `release`）は、同じ検査の更新候補Issue（`[Bot] [Security: 更新候補] 固定入力 <名前>`）を通知とし、別のIssueを作らない。
- 環境ごとのまとめには「修正版の適用でまとめて解消するもの」として載せ、追跡しているIssueの番号を示す。

P1、High以上などほかの条件にも当たるものは、これまでどおり個別Issueで追跡する。

同じ状態のIssueは重複作成しない。変化の判定には、CVE、深刻度、修正版、検出版、段階、判定だけを使う。イメージのdigest（検査条件）や検査元の説明文が変わっただけではコメントしない。変化したらopen Issueにコメントする。人がcloseしたIssueも、同じ状態なら再通知しない。変化した場合は新しいIssueにし、自動reopen・自動closeは行わない。

「まとめのみ」と「記録のみ」は、環境ごとに1件の集約Issue（`[Bot][Security: まとめ] 固定入力 <環境>`）の本文に一覧で載せる。本文は内容が変わったときだけ書き換え（PATCH）、コメントは足さない。本文のチェックや編集は保持されない。状態が変わったもの（使える公式修正版が出た、P2でHigh以上や深刻度未評価が新しく出た、印のあるP3でHigh以上が出た、台帳の変更で段階が上がった）は、判定が「個別通知」になり、まとめから個別Issueに上がる。

完全な検査（環境の検査対象がすべて成功）で3回続けて検出がなかったときは、その個別Issueに1回だけコメントする。自動では閉じない。一部の検査が失敗した回は数えない。MSYS2の未照合packageのように検査できなかったものは、検出が消えたとはみなさない。

### 書き込みの上限と報告待ち

1回の実行（定期実行は1日1回）でのIssueの作成・コメント・本文の書き換えは、合わせて25件までとする。上限を超えても実行は失敗させない。優先順は次のとおり。

1. 前回までの報告待ちと、個別通知（Issueの作成・コメント）。収まらない個別通知は、本文に全件を保存した報告待ちページ（`[Bot][Security: 報告待ち]`）に入れ、次回以降に優先して個別Issueにする。
2. 環境ごとのまとめの作成・書き換え。
3. 検出が消えたことのコメントと、旧Issue・単位を見直したIssueへの案内。
4. 検査エラー・検査・テストの問題からの回復の記録。

2〜4で収まらなかったものは、次回の実行で同じ判定をやり直して書き込む。通知の内容は毎回の検査結果から作り直すため、失われない。

### 旧Issueからの移行

通知の単位を変える前の、「検査元×package」単位の旧Issueは自動では閉じない。

- 個別通知になった単位に旧Issueがあれば、新しいIssueを作らず、最も番号の小さいopenの旧Issueで引き継ぐ。引き継いだ旨と新しい内容をコメントし、以降の変化もそのIssueに記録する。
- 同じ単位の他の旧Issueと、まとめのみ・記録のみになった旧Issueには、引き継ぎ先または環境ごとのまとめへの案内を1回だけコメントする。
- 最新の完全な検査で検出がない旧Issueには、その旨を1回だけコメントする。
- 案内したあとの旧Issueには自動で書き込まない。閉じるかどうかは、対応の記録を確かめて人が判断する。旧単位の報告待ちページは、新しい単位に置き換わった時点で解消する。
- 単位を見直したとき（修正版だけが理由になった個別Issue、ソースパッケージにまとめたバイナリの個別Issue）も、openのIssueに追跡先（まとめて解消するIssue、更新候補Issue、またはまとめたソースパッケージのIssue）への案内を、追跡先ごとに1回だけコメントする。自動では閉じない。まとめたバイナリは「検出が消えた」とは数えない。修正版だけが理由になった個別Issueは、High以上が出るなど条件が変わると、再びそのIssueで追跡する。

### 影響の台帳

段階の判断は `build/security/impact-ledger.json` に置き、レビューできる形でリポジトリに残す。`scripts/pinned-security-impact.test.mjs` がスキーマを検証し、固定入力の全検査対象（`updates/*` を除く）がちょうど1つの環境に当たることを確かめる。新しいimage・tool・moduleを検査対象に加えたときは、台帳にも環境を加えないとPRのテストが失敗する。

| 項目 | 内容 |
| --- | --- |
| `id` | 環境の名前。Issueとまとめの単位になる |
| `results` | 当たる検査対象（`<group>/<検査対象名>`、`*` は任意の文字列）。CPU違いをここでまとめる |
| `tier` | 既定の段階（`P1`〜`P3`）。`null` にすると、例外に当たらない部品はすべて「役割が未登録」になる。`P4` は書けない |
| `sensitive` | 秘密情報やネットワーク入力を扱うかの印 |
| `fix` | 使える公式修正版の判定方法。`package`（検査元の修正版）、`release`（`source` に `updates/<名前>`）、`none`。修正版だけが理由の通知は、`package` ならまとめて解消するIssue、`release` なら更新候補Issueで追跡する |
| `profile` | packageの記録の置き場所（`path`）と、比べる固定値（`pin.file` と JSON pointer の `pin.pointer`）。同じ固定値を持つ環境は、まとめて解消するIssueを共有する |
| `exceptions` | ソースパッケージまたはバイナリ名（`match`、`*` 可）ごとの例外。`tier` か `sensitive` の少なくとも一方を持つ。最初に当たった例外を使う |
| `reason`・`evidence`・`review` | 判断の理由、根拠（`file`・`line`・その行にある `text`）、見直し期限（YYYY-MM-DD）。環境と例外のすべてに必須 |

項目を足す手順:

1. 配布のビルド手順（`release-desktop.yml`・`release-docker.yml`・Dockerfile・ビルドスクリプト）で、その部品が製品に入るか、製品を作るか、CIだけで使うかを確かめる。
2. 環境なら `environments` に、部品なら該当する環境の `exceptions` に加える。packageの記録がまだないときは、ソースパッケージ名とバイナリ名の両方を `match` に書く。より具体的な例外を先に置く。
3. 根拠に、確かめたファイル・行と、その行にある記述を書く。見直し期限は、判断を確かめた日からおおむね半年後にする。
4. `node --test scripts/pinned-security-impact.test.mjs` を実行する。

見直し期限が過ぎた項目と、根拠のファイルから記録した記述がなくなった項目は、「判断の見直し」Issueとして通知する。ほかの行の追加や削除で記述の行番号が変わっただけなら、判断は変わらないので通知しない。根拠がずれても脆弱性の判定は止めない。台帳の行番号は、根拠を編集するときに `movedEvidence`（`scripts/pinned-security-impact.mjs`）で今の位置を確かめて直す。台帳自体が読めないときは、検査エラーとして通知し、その回は脆弱性を判定しない。

High 以上、および対象の処理に外部入力が届くなど実害が見込まれる Medium には暫定対策を適用する。各 Issue に、検出の深刻度、実際に使う版・CPU・入力経路、対応の要否と理由、検証結果、公式更新の待ち条件を記録する。

自主ビルド、バックポート、依存・機能の除外で緩和した PR では `Refs #番号` を使い、元の Issue を開いたままにする。対象ベンダーの公式修正版を固定し、対象 CPU の実際の配布物で元の報告を再検査して CI が成功したら、その取り込み PR に `Closes #番号` を設定する。集約 Issue は残っている対象も続けて追跡する。

OpenSSLのrelease通知は使用中のmajor/minor系列に限定する。4系への移行は自動提案・適用しない。他のversion更新も、通知を確認した更新PRとして扱い、自動でconsumer digestや取得先を差し替えない。

## SQLCipherに入っているSQLite

SQLiteのCVEは説明文でSQLCipherに触れないため、SQLiteの版を別に記録して照合する。結果は影響の台帳の `sqlcipher`（P1）に入り、使える公式修正版の有無は新しいSQLCipherのreleaseで判定する。

- NVDは新しいCVEにCPEを付けるまで時間がかかることがあり、古いCVEはCNAのversion範囲が読めないことがある。片方だけでは漏れるため、どちらかが「該当」なら検知とする。
- 「SQLite」はSQLiteを使う別の製品のCVEにも一致する。製品名が `SQLite`・`SQLite3` と完全に一致するもの、またはCPEが `sqlite:sqlite` のものだけをSQLiteのCVEとして扱い、別の製品名だけが書かれたCVEは対象にしない。NVDのCPEもCNAの製品名もないCVEは「Advisory要確認」にする。
- SQLiteの不具合でも、CPEが別の製品（ブラウザーなど）だけのCVEは、SQLiteの版で判定できないため対象にならない。
- 製品で無効にしているSQLiteの機能（FTS5など）のCVEも、版が一致すれば通知する。影響の有無はIssueで確認して記録する。

SQLCipherを更新するときは、新しいsourceの `VERSION` ファイルの値を3つのビルドスクリプトの `SQLCIPHER_SQLITE_VERSION` に書く。値がsourceと違えばビルドが、スクリプト同士で違えばinventoryの検証が失敗する。

## 検知できる範囲

MSYS2公式の識別情報にも未対応packageがある。新しいpackage用のVEXやbackport判定を古い保存packageへ流用しない。CPE照合の候補はplatform違いやvendorのbackportによる誤検知もあり得るため、全件を実際の悪用可能性と同一視しない。未照合packageは一覧と件数を残してIssueにする。

CNAのkeyword検索とversion表記にも限界がある。NVD/CNAに未登録・未公開の脆弱性、Xcodeの全SDK構成、GitHub-hosted OS/kernelや利用者端末のOSを完全に検査する仕組みではない。これらの範囲と、既知advisoryの版照合結果は区別する。

保存環境のbase DockerfileにもDependabotの週次更新PRを有効にし、送り先は`feat/update-source-version`にする。固定PRをmainへ統合した後、その変更を更新用branchにも反映してから運用する。OS packageを含む環境の更新は #329 の生成workflowで候補を作り、package差分・上記検査・native/暗号化/E2Eを確認して、別の更新PRでconsumer lockへ採用する。

参照: [MSYS2の公式vulnerability reporting](https://www.msys2.org/dev/vulnerabilities/)、[OSV API](https://google.github.io/osv.dev/api/)、[Grype DB](https://oss.anchore.com/docs/guides/vulnerability/database/)、[Dependabotの対応ecosystem](https://docs.github.com/en/code-security/reference/supply-chain-security/supported-ecosystems-and-repositories)。
