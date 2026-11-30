# Omni Money

Omni Money は、Go と Vue.js で構築された家計簿アプリケーションです。
Wails によるデスクトップアプリとして使えるほか、Docker でサーバーモードとして起動し、ブラウザから利用することもできます。

| Capability | Desktop | multi-user server |
| --- | --- | --- |
| Ledger / credential lifecycle | Wails、roleなしの単一 local vault、password/recovery、idle lock | Docker/headless、control DBとuser vault分離、Argon2id envelope、invite/reset、role、passkey、session/vault lease |
| CSV v3 | transactions/images/tags/links/ledger settingsを含む平文full ledger | 同左。auth/control/key、snapshot、volume recoveryは含まない |
| Snapshot | local vaultの手動create/list/restore API。SQLCipher暗号文 | 本人のrequest leaseに束縛された手動create/list/restore API。同じvault DEKの暗号文 |
| Automatic snapshot | `core.Service`のledger mutation成功後に非同期作成。burst coalesce、30世代/容量上限。時刻・retention設定/失敗通知UIなし | 同左。user vault単位で作成 |
| AI | 非提供 | 任意のMCP下書き投函のみ。本人の確定まで台帳に反映しない。旧AI設定は起動拒否 |
| Schema / legacy migration | schema migrationと明示的な旧root DB移行 | schema migrationのみ。旧single-DB serverからmulti-userへの自動移行は非提供、CSV v3による手動移行が必要 |
| safe-update | server用safe-update対象外。固定artifactをrelease workflowで検証 | project `omni-money` のcompose/env/digestを固定検証し、固定imageをatomic更新 |

現行の取引管理、複数口座、CSV ledger、snapshot復元、タグ分析を Go/Vue 構成で提供します。旧Python版のソースは現行ツリーに含まれません。

## 使い方

Desktopアプリと Docker / TrueNAS の導入・アクセス・バックアップ手順は[利用ガイド](docs/how-to-use.md)を参照してください。Mac + Colima で公開済みDockerイメージを明示的にローカル検証する場合は[隔離検証手順](docs/mac-colima-verification.md)を使用してください。

| 目的 | ドキュメント |
| --- | --- |
| 認証・Vault・取引保存の実装境界 | [server multi-vault security model](docs/server-multi-vault.md)、[APIエラーと保存受付の契約](docs/api-errors.md) |
| 鍵・保存媒体・復旧 | [SQLCipher鍵の運用](docs/sqlcipher-key-operations.md)、[保存時暗号化volume](docs/at-rest-encryption.md)、[DR runbook](docs/disaster-recovery.md) |
| サーバー更新・旧版からの移行 | [安全な更新](docs/safe-update.md)、[旧single-user server移行](docs/single-user-migration.md) |
| 開発・配布・依存更新 | [開発仕様](Agent.md)、[作業手順](AGENT_WORKFLOW.md)、[Frontend](frontend/README.md)、[Desktopビルド資材](build/README.md)、[依存更新](docs/dependency-updates.md) |
| セキュリティ検査・AI連携 | [セキュリティ監視](docs/security-monitoring.md)、[MCPの設定と承認手順](docs/mcp-drafts.md)、[旧AI roadmap（履歴）](docs/ai-integration-roadmap.md) |

## 主な機能

- 収入・支出の取引登録、編集、削除
- 複数口座の登録、選択表示、合算残高表示
- 項目名とメモを対象にした取引検索
- 取引日時、項目、種別、金額、残高、メモの管理
- クレジットカード扱いの項目を残高計算とグラフから除外
- CSV バックアップと CSV インポート
- サーバーのCSVインポートプレビュー、重複・競合候補と置換件数の確認
- 残高推移グラフ
- SQLite データベースのスナップショット作成、一覧表示、復元
- 取引画像の添付、一覧取得、削除
- 最大 3 階層のタグ管理とタグ別円グラフ分析
- 取引同士の紐付け
- サーバーでは任意で [MCPからの下書き提出](docs/mcp-drafts.md) に対応（本人の承認・編集保存が必要）
- GitHub Actions による VERSION 起点のデスクトップ版リリースと Docker イメージリリース

### サーバーのパスキーとログイン・ログアウト

ログイン済みの「パスキー設定」で登録し、以後はパスキーだけでログインできます。アカウントのパスワード再入力やPRF出力は登録・ログインの必須条件ではありません。署名、チャレンジ、RP ID、origin、ユーザー検証を確認してからVaultを開きます。既にサーバーへ登録済みの旧形式は、パスワードログインまたはログイン済みの設定画面で自動移行します。

Vault鍵はcontrol鍵から用途別に導出した専用鍵で暗号化して保存します。アプリのAdmin権限では他ユーザーのVaultを開けませんが、control鍵とcontrol DBを持つサーバー運用者には復号可能です。Desktopはパスワード・回復コードによる単一local vault運用です。

### サーバーの取引保存と再送

取引エディターの作成・更新は、保存操作ごとに生成するUUIDと固定した入力で送信します。同じIDの再送は同じ処理として扱い、別IDなら同じ内容の取引も登録できます。同じIDで内容を変えた要求はHTTP 409で拒否します。

画像を含む入力をSQLCipher Vaultへ永続化してHTTP 202を返し、画像処理・取引反映はサーバーで続行します。ログアウト時は送信・受付確認とセッション失効まで待ち、取引反映や自動snapshotの完了は待ちません。画面の私的データは直ちに消去し、再ログイン後に処理中・失敗の通知を確認できます。通信障害で受付を確認できない場合は、保護画面で再試行します。受付前の入力はブラウザのメモリにあるため、未確認のままタブを閉じたりリロードしたりすると失われる場合があります。詳細は[利用ガイド](docs/how-to-use.md)を参照してください。

### CSV 完全バックアップ（v3）

CSV出力は常にv3の完全ledger形式です。transactions、images、tags、links、ledger settingsを含み、画像はファイル名・検証済みMIMEタイプ・Base64バイナリとして別レコードに格納します。タグ・リンクは元IDを参照して復元時に安全に再採番します。CSVと画像のBase64は常に平文であり、auth/control DB、credential、DEK/key、snapshot、volume recovery materialは含みません。旧クライアント互換のtransactions-only v2が必要な場合だけ、明示的な `BackupToCSVV2` 互換APIを使用してください。v2は完全バックアップではなくappend用途に限られます。

v1/v2（`id,account,date,item,type,amount,balance[,memo]`）は引き続きappendインポートできます。旧形式のreplaceは、画像・タグ・リンクなどを表現できず安全な完全置換にならないため拒否されます。完全置換にはCSV v3を使用してください。v3ではバージョン、レコード種別、Base64画像を厳格に検証し、サイズ・MIME・重複ID・CSV式注入を拒否します。v3 export末尾には全record typeの件数とcanonical digestを含むmanifestを必ず付け、replaceでは公式完全ヘッダーとmanifestが一致しない入力をDB変更前に拒否します。CSV v3のreplaceインポートは全レコードと設定を1つのSQLite transactionで処理し、画像や関連付けの途中失敗を含め完全にrollbackします。appendは既存の取引関連データとledger設定を保持し、CSVのallowlist設定が既存値と異なる場合は競合としてatomicに中止します。既存の取引リンクを自動削除することはありません。ストリーミングのraw CSVは512 MiB、解析済みテキストは64 MiB、行数は100万行までです。後方互換のWails/JSON文字列経路は64 MiBに制限されるため、完全バックアップにはDesktopのファイルダイアログまたはserverのraw CSV uploadを使用してください。

CSVは画像を含め常に暗号化されない平文です。DesktopではダイアログでFileVault・BitLocker・LUKS等に保護された保存先を選び、serverではブラウザのダウンロード先が暗号化volume上であることを確認してください。保存先や共有先の安全性はアプリから検証できません。

CSV v3には取引保存の受付ID、処理中・失敗した入力、再送防止記録を含みません。それらの保全には現行schema 7のVault DBを含む暗号化snapshotまたはwhole-server backupを使用してください。過去のsnapshotへの復元では、その時点以降の取引と受付記録が戻る点にも注意してください。

### 画像添付の安全上限

通常Webとデスクトップの画像添付には同じ検証と保存上限が適用されます。AI APIはproductionでは提供しません。

- 対応形式: 静止画のJPEG、PNG、GIF、WebP（MIME、拡張子、実データが一致すること）
- 画像1件: 5 MiB、20メガピクセルまで
- 取引1件: 10画像、合計20 MiBまで
- 同名口座: 合計128 MiBまで
- DB全体: 合計256 MiBまで

サーバーモードではBase64を含むHTTPリクエスト全体が10 MiB上限のため、画面から一度に送る画像原データは合計7 MiBまでに制限されます。また、認証済みの `GET /api/image_storage` で現在の件数、使用量、上限、口座別使用量を確認できます。画像を削除する場合は、一覧取得で取引IDと画像IDを確認してから `DELETE /api/transaction_images/{transactionId}/{imageId}` を使用してください。URLの取引IDと画像の所属が一致しない削除は拒否されます。削除後は `GET /api/image_storage` で使用量が減ったことを確認してください。

## 技術スタック

- Backend: Go, SQLite
- Frontend: Vue 3, Vite, Pinia, Chart.js
- Desktop: Wails
- Server: Go HTTP server, Docker
- CI/CD: GitHub Actions

## ディレクトリ構成

```text
.
├── backend/              # Go バックエンド
│   ├── api/              # サーバーモード用 REST API
│   ├── core/             # ビジネスロジック
│   ├── database/         # ledger、CSV v3、snapshot lifecycle
│   ├── control/          # server identity、role、token、envelope metadata
│   ├── desktopaccount/   # Desktop local password/recovery/lock lifecycle
│   ├── keyenvelope/      # Argon2id、AES-GCM、password/recovery/passkey envelope
│   ├── serverauth/       # multi-user password/passkey/invite/reset
│   ├── securedb/         # SQLCipher open/validation
│   ├── vault/            # per-user vault manager、lease、drain、zeroize
│   ├── middleware/       # session、CSRF、proxy、security boundary
│   └── models/           # データモデル
├── frontend/             # Vue フロントエンド（`src/`、`bindings/`、`index.html`）
│   └── src/
│       ├── components/   # 画面部品
│       ├── store/        # Pinia store
│       └── utils/        # Wails/API 通信ラッパー
├── build/                # Wails ビルド資材
├── main.go               # Wails デスクトップアプリ起動点
├── server.go             # サーバーモード起動点
├── Dockerfile            # サーバーモード用 Docker 定義
├── compose.yaml          # Docker Compose / TrueNAS 用構成
├── .env.example          # サーバー環境変数の雛形
├── Taskfile.yml          # Wails 3 の読み取り専用build手順
├── build/config.yml      # Wails 3 開発設定
└── VERSION               # リリースバージョン
```

## 必要な環境

- Go: 最低対応版と配布用固定版は `go.mod` の `go` / `toolchain` を参照
- Node.js: ビルド用固定版は `.node-version` を参照
- npm
- 固定版 Wails（`go.mod` の指定版を配布workflowが導入）
- Docker（サーバー配備または明示的なローカル検証を行う場合）

Desktopの開発・配布は、[利用ガイド](docs/how-to-use.md)と[SQLCipher鍵の運用](docs/sqlcipher-key-operations.md)に記載した固定SQLCipher手順、および固定版Wailsを使ってください。未固定版やタグなしのWails CLIを実行しないでください。

## セットアップ

```bash
git clone https://github.com/ShiningWank0/Omni_Money.git
cd Omni_Money
cd frontend
npm ci --ignore-scripts
cd ..
```

## デスクトップアプリとして起動

開発・配布時も通常SQLiteや未固定CLIへ切り替えず、各OS向け `scripts/build-sqlcipher-*.sh` と release workflow の固定 `libsqlite3 sqlite_omit_load_extension` build tag/CGO設定を使用します。具体的な検証方法は[利用ガイド](docs/how-to-use.md)を参照してください。

デスクトップモードでは、SQLite データベースは OS 標準のアプリケーションデータディレクトリに保存されます。

DesktopとserverのDB、WAL、snapshotはSQLCipher 4.20.0で暗号化し、所有者だけが読み書きできる権限で作成します。SQLCipherが不足・不正な場合は平文DBへfallbackせず、DBを開く前に起動を拒否します。DesktopのCSV exportは平文のため、暗号化済みvolumeへ保存してください。server modeはさらに外部暗号化volumeのattestationと保存先・権限も検証します。鍵の作成と復旧は[SQLCipher鍵の運用](docs/sqlcipher-key-operations.md)、volumeの設定と復旧試験は[保存時暗号化volumeの運用contract](docs/at-rest-encryption.md)を参照してください。FileVault、BitLocker、LUKSもdefense in depthとして有効にしてください。

- macOS: `~/Library/Application Support/OmniMoney/vaults/<vault-id>/omni_money.db`
- Windows: `%APPDATA%/OmniMoney/vaults/<vault-id>/omni_money.db`
- Linux: `$XDG_DATA_HOME/OmniMoney/vaults/<vault-id>/omni_money.db`（未設定時は `~/.local/share/OmniMoney`）

## サーバーモードで起動

フロントエンドをビルドしてから、`server` ビルドタグ付きで Go サーバーを起動します。

```bash
sudo apt-get install -y build-essential curl tcl libssl-dev
SQLCIPHER_PREFIX="$PWD/.build/sqlcipher" sh scripts/build-sqlcipher-linux.sh
cd frontend
npm ci --ignore-scripts
npm run build
cd ..
CONTROL_DB_PATH="$PWD/data/control/omni_control.db" \
CONTROL_DB_ENCRYPTION_KEY_FILE='/secure-config/control-database.key' \
VAULT_ROOT="$PWD/data/vaults" \
INITIAL_ADMIN_SETUP_TOKEN_FILE='/secure-config/initial-admin-setup.token' \
ALLOWED_HOSTS='localhost:4000,127.0.0.1:4000' \
DATA_AT_REST_MODE='external-encrypted-volume' \
DATA_AT_REST_ATTESTATION_FILE='/secure-config/omni-data-at-rest.json' \
CGO_CFLAGS="-I$PWD/.build/sqlcipher/include" \
CGO_LDFLAGS="-L$PWD/.build/sqlcipher/lib" \
LD_LIBRARY_PATH="$PWD/.build/sqlcipher/lib" \
go run -tags 'server libsqlite3 sqlite_omit_load_extension' ./server.go
```

control鍵とinitial-admin setup tokenは別々のowner-only secretとして生成します。setup tokenは32 byte以上のbase64url文字列にしてください。初回アクセスではブラウザがユーザーvault用の回復コードを生成して、保存確認後に最初のAdminを作成します。ログイン後は「サーバーユーザー管理」から招待、password reset tokenの発行・取消、userの無効化・再有効化・role変更を行えます。各ユーザーは「認証情報の管理」でpassword/recovery code、全sessionを管理し、「パスキー設定」でパスキーを登録・個別/一括失効できます。パスキーの登録・ログインにパスワードの追加入力やPRF対応は必要ありません。credential変更や失効後は全sessionと開いているVaultを閉じます。invite/reset tokenはURLに含めず本人へ安全に渡してください。アプリのAdmin権限では他ユーザーのvaultを開けません。パスキー用のVault鍵はサーバー管理の専用鍵で暗号化して保存するため、control鍵とcontrol DBを持つサーバー運用者には復号可能です。

直接起動した公開Webは標準で `127.0.0.1:4000` で待ち受けます。`ALLOWED_HOSTS` は直接起動でも必須です。非loopback平文HTTPは許可されず、TLSまたは固定したtrusted proxy経由のHTTPSが必要です。同梱のComposeはPangolin/Newt専用構成で、ホストへポートを公開しません。ローカル利用時だけ `compose.local.yaml` を重ねます。

multi-user serverのsnapshot APIは認証済み本人のvaultだけに束縛され、snapshotは既存per-vault SQLCipher DEKで暗号化されます。application Admin/APIでも他user vaultの平文を列挙・復号・復元できませんが、同じservice UID、host root/operator、差し替え可能なbinary、process memoryは同じtrust boundaryです。手動create/list/restore APIに加え、`core.Service`経由のledger mutation成功後にuser vault単位の自動snapshotを非同期作成します。自動処理はburstをcoalesceし、30世代と容量上限でpruneしますが、時刻schedule、retention policy、失敗通知を管理する製品UIはありません。旧AI環境変数を指定すると起動を拒否します。詳細は[server multi-vault security model](docs/server-multi-vault.md)を参照してください。

### Disaster Recovery (DR)

snapshot単体はDR setではありません。control DBとcontrol key、各user vaultと暗号化snapshot、volumeのkey/recovery material・attestation/復旧手順、各userのrecovery codeを別々に保管し、隔離環境でrestore drillを行います。

`scripts/backup-data-root.sh` がservice停止中のwhole data-root冷間archive（member検証、sha256 sidecar、平文SQLite header検査、manifest付与、`--verify` モード）を提供します。保管先のtrust model、restore手順、復元演習は[Disaster Recovery runbook](docs/disaster-recovery.md)を参照してください。

serverの環境変数は [.env.example](.env.example) を唯一の雛形とし、詳細な必須条件とsecret/owner/modeは[利用ガイド](docs/how-to-use.md)を参照してください。旧 single-DB、bcrypt/TOTP、旧AI envは設定時に起動を拒否します。

## Docker で起動

以下はローカルDocker検証を明示的に行う場合の例です。開発時のDocker build・server E2Eは原則CI/CDで実行します。既存のcontrol鍵を上書きせず、初回だけsetup tokenを用意してください。

```bash
docker build -t omni-money .
# 先に docs/at-rest-encryption.md に従って暗号化volumeと
# secrets/omni_data_at_rest.json、control鍵、initial setup tokenを準備する。
umask 077
mkdir -p data secrets
test -s secrets/control-database.key || openssl rand -hex 32 > secrets/control-database.key
test -s secrets/initial-admin-setup.token || \
  openssl rand -base64 48 | tr '+/' '-_' | tr -d '=\n' > secrets/initial-admin-setup.token
docker run --rm \
  --user "$(id -u):$(id -g)" \
  -e ALLOWED_HOSTS='localhost:4000,127.0.0.1:4000' \
  -e DATA_AT_REST_MODE=external-encrypted-volume \
  -e DATA_AT_REST_ATTESTATION_FILE=/run/secrets/omni_data_at_rest.json \
  -e CONTROL_DB_PATH=/app/data/control/omni_control.db \
  -e CONTROL_DB_ENCRYPTION_KEY_FILE=/run/secrets/omni_control_database_key \
  -e VAULT_ROOT=/app/data/vaults \
  -e INITIAL_ADMIN_SETUP_TOKEN_FILE=/run/secrets/omni_initial_admin_setup_token \
  --mount "type=bind,src=$(pwd)/secrets/omni_data_at_rest.json,dst=/run/secrets/omni_data_at_rest.json,readonly" \
  --mount "type=bind,src=$(pwd)/secrets/control-database.key,dst=/run/secrets/omni_control_database_key,readonly" \
  --mount "type=bind,src=$(pwd)/secrets/initial-admin-setup.token,dst=/run/secrets/omni_initial_admin_setup_token,readonly" \
  -e WEB_EXTERNAL_HOST=127.0.0.1 \
  -e ALLOW_INSECURE_HTTP=true \
  -p 127.0.0.1:4000:4000 \
  -v "$(pwd)/data:/app/data" \
  omni-money
```

起動後、ブラウザで `http://localhost:4000` を開きます。初回Admin作成後の再起動では、setup tokenの環境変数とmountを外します。
Colima、LAN 公開、TrueNAS Custom App の手順は[利用ガイド](docs/how-to-use.md)を参照してください。

`compose.ai.yaml` は旧単一DB用で、現在のmulti-user serverでは意図的に起動拒否されます。旧AI packageは将来のuser-vault-bound設計の参考資料であり、production機能ではありません。

### Docker Compose / Pangolin / TrueNAS

公開サーバーの定期脆弱性検査とIssue報告、依存関係の自動更新（Dependabot）、secret scanning/CodeQLのリポジトリ設定は[セキュリティ監視](docs/security-monitoring.md)を参照してください。

同梱の `compose.yaml` はPangolin/Newt向けの閉じた構成です。Omni Moneyは`internal`な専用networkにだけ接続し、Web/AIともホストへポートを公開しません。Pangolinのtargetは`http://omni-money:4000`にします。Newt側も同じ`omni-money-pangolin` networkへ参加させ、`DOCKER_ENFORCE_NETWORK_VALIDATION=true`、公開FQDNに一致する`ALLOWED_HOSTS`、Newtだけを指す`TRUSTED_PROXIES`を設定してください。

```bash
cp .env.example .env
# .env の ALLOWED_HOSTS、TRUSTED_PROXIES、OMNI_DATA_DIR、at-rest/update attestation、
# control key、initial-admin setup tokenのpathを編集
umask 077
mkdir -p ./data ./secrets
test -s ./secrets/control-database.key || openssl rand -hex 32 > ./secrets/control-database.key
test -s ./secrets/initial-admin-setup.token || \
  openssl rand -base64 48 | tr '+/' '-_' | tr -d '=\n' > ./secrets/initial-admin-setup.token
sudo chown 10001:10001 ./data ./secrets/initial-admin-setup.token
sudo chown root:10001 ./secrets/control-database.key
sudo chown root:root ./secrets/omni_data_at_rest.json
sudo chmod 700 ./data
sudo chmod 440 ./secrets/control-database.key
sudo chmod 400 ./secrets/initial-admin-setup.token
sudo chmod 444 ./secrets/omni_data_at_rest.json
docker compose -f compose.yaml -f compose.bootstrap.yaml up -d --build
```

ネイティブLinuxでbind mountを使う場合、初回起動前に`./data`を固定UID/GID `10001:10001`へ設定し、control keyは`root:10001`・`0440`、setup tokenは`10001:10001`・`0400`、非秘密のattestationは`root:root`・`0444`にします。safe-updateのhost secret contractもこのowner/modeとdevice/inode/hashを固定し、差替えを拒否します。TrueNASでは同等のACLを設定します。`chmod 777`やPrivileged modeは使いません。

以下はネイティブLinuxでローカル端末だけからsource buildを試す手順です。Mac + Colimaで公開済みイメージを検証する場合は[専用手順](docs/mac-colima-verification.md)を使用し、上記の`sudo chown`と次の`--build`を実行しないでください。Linuxのローカル構成では、閉じたbase構成にloopback公開を重ねます。

```bash
docker compose -f compose.yaml -f compose.bootstrap.yaml -f compose.local.yaml up -d --build
```

最初のAdminを作成したらbootstrap overlayを外してcontainerを再作成し、起動確認後にsetup tokenを安全にretireします。

```bash
docker compose -f compose.yaml -f compose.local.yaml up -d --force-recreate
```

Composeはコンテナのroot filesystemをread-onlyにし、Linux capabilityをすべて削除して、権限昇格を禁止します。永続的に書き込めるアプリ領域は `/app/data` だけです。SQLiteの一時ファイルには再起動で消える `/tmp` tmpfsを使い、CPU・memory・PIDにも上限を設定します。既定値は `.env.example` の `OMNI_CPU_LIMIT`、`OMNI_MEMORY_LIMIT`、`OMNI_PIDS_LIMIT`、`OMNI_TMPFS_SIZE` で調整できます。上限を下げる場合は、最大サイズの画像処理やCSV取込を実データ量で検証してください。

本番更新ではdigest固定したimageと[safe update手順](docs/safe-update.md)を使用してください。tagは可変でregistry側の差替えを検知できないため、`safe-update.sh`は`repository@sha256:<64 hex>`以外を拒否します。digestは`scripts/resolve-image-digest.sh --verify --repo OWNER/REPO <image:tag>`で解決し、公開digestのbuild provenance attestationをgh CLIで検証してから配備してください（job summaryのdigestとの一致確認も併用）。更新前のoffline checkpoint、ingressから隔離したhealthcheck、更新失敗時だけの旧data/image復元を自動化しています。checkpoint rootはattested data mountから導出した固定pathへ限定し、Compose env fileも更新処理と完全に一致させます。`latest`を直接deployしたり、`down -v`を使ったりしないでください。

TrueNAS Custom Appでは `compose.yaml` 相当の設定を使い、次を守ってください。

- `/app/data` を `/mnt/<pool>/apps/omni-money` 等の永続Datasetへ割り当てる
- Pangolin運用ではWebの`ports:`を削除し、Newtとだけ共有する専用networkへ接続する
- LAN限定の移行構成でもWeb publish先はTrueNASの正確な固定IPへ限定し、`ALLOWED_HOSTS`を一致させる
- AI用の追加ポートやlegacy AI overlayを公開しない
- 外部公開はPangolin等でTLS終端し、`TRUSTED_PROXIES`をNewtの固定IPだけに設定する

## MCP による家計簿の下書き（サーバー版）

AIに台帳の読み取り権限や確定権限を渡すことなく、メモ・レシート画像付き下書きを提出できます。設定、対応クライアントと権限の詳細は [MCP 下書きガイド](docs/mcp-drafts.md) を参照してください。

旧AI資格情報はcontrol userとvault DEKに結び付いていません。このためproduction serverは `backend/config/server.go` が列挙する旧設定（`AI_API_TOKEN`、`AI_CREDENTIALS_FILE`、`AI_CONSOLE_TOKEN_FILE`、`AI_AUDIT_HMAC_KEYRING_FILE`、`AI_HOST_IP`、`AI_PORT`、`AI_ALLOW_REMOTE`、AI TLS関連file）が設定されている場合に起動を拒否し、AI listenerとWeb consoleを登録しません。列挙外の環境変数まで一括拒否する契約ではありません。旧AI実装とCLIは将来のuser-bound capability移行の参考としてsourceに残していますが、現在のserver運用では使用しないでください。進捗は[AI連携ロードマップ](docs/ai-integration-roadmap.md)と[server multi-vault security model](docs/server-multi-vault.md)を参照してください。

<!-- Legacy AI protocol documentation is intentionally omitted from the active server instructions. -->

## 開発時の確認

変更に関係するGo packageのテストと、必要なFrontendのunit/component test・buildを実行します。固定版・詳細な手順は [Frontend README](frontend/README.md) と [作業手順](AGENT_WORKFLOW.md) を参照してください。

Frontend変更時の例:

```bash
cd frontend
npm run test:unit
npm run test:component
npm run build
```

SQLCipher・Desktop配布・Docker・server/browser E2Eの本番条件はGitHub Actionsで検証します。ドキュメントだけの変更ではソース・リンク・documentation contractと `git diff --check` の照合を行い、コードbuildは不要です。

## リリース

`VERSION` を更新して `main` に反映すると、GitHub Actions がリリース処理を実行します。

共通入口は `ci.yml` です。配布構成別のOSSチェックを1回行い、成功後に通常CI・Desktop・Dockerの処理を並列で進めます。リリース用の2ファイルは共通入口から呼び出します。

- `validate-version.yml`: PR で `VERSION` の後退を検知
- `release-desktop.yml`: 関連pathを変更したPRではmacOS Intel、macOS Apple Silicon、Windows、Linuxの4 Desktop artifactを固定Wails/SQLCipherでbuild検証するが、配布Releaseやversion tagはpublishしない。`main`ではVERSIONまたはrelease workflow自体の変更時に4 artifactをbuildし、version releaseをpublishする。
- `release-docker.yml`: 関連pathのPRでは本番と同じActionでlinux/amd64 + linux/arm64を公開せずbuild検証する。`main`のVERSION変更時にGHCR向けmulti-arch manifestをbuildし、stable releaseだけ`latest`を更新する。

依存更新のグループ方針とGo/Node/Wailsの固定版管理は[依存更新のレビュー](docs/dependency-updates.md)を参照してください。

## 機能追加リスト

今後追加・強化したい機能の候補です。

- 既存の画像プレビューと添付操作の改善
- 既存のタグ期間フィルタとドリルダウン操作の拡充
- 取引紐付けの検索・候補表示 UI の改善
- スナップショット作成タイミングの設定化
- CSVプレビューの差分表示の拡充（現行serverは候補表示のみで、自動スキップは行わない）
- 将来の Discord 連携など、MCP 下書き以外の設計の検討

## ライセンス

このプロジェクトは `LICENSE` を参照してください。

第三者OSSの原文はアプリ内の「オープンソースライセンス」から閲覧できます。掲載対象、依存更新時のレビュー、配布物への同梱と共通CIチェックは [OSSライセンス運用](docs/oss-licenses.md) を参照してください。
