# ソースから起動・検証する

配布アプリを使うだけなら[利用ガイド](../guide/how-to-use.md)、本番配備には[サーバー導入手順](../operations/server-setup.md)を参照してください。

| 作業 | 手順・固定版の定義 |
| --- | --- |
| Go / Node の準備 | [go.mod](../../go.mod)、[.node-version](../../.node-version) |
| フロントエンドの開発・テスト | [Frontend README](../../frontend/README.md) |
| デスクトップ版のビルド | [Desktopビルド資材](../../build/README.md)、[Wailsの固定入力](wails-v3-migration.md) |
| 配布前の確認 | [Desktop](../../.github/workflows/release-desktop.yml)、[Docker](../../.github/workflows/release-docker.yml) |

### コードの入口

| 場所 | 役割 |
| --- | --- |
| [`main.go`](../../main.go) → [`internal/desktop/`](../../internal/desktop/) | フロントエンドを埋め込むWails起動点とデスクトップ実装。JSから呼ぶサービス名は `main.App` のままです。 |
| [`cmd/omni-money-server/`](../../cmd/omni-money-server/) → [`backend/`](../../backend/) | サーバーの起動点と、台帳・保管庫・認証などのGoパッケージ。 |
| [`frontend/`](../../frontend/) | 両方の版が使うVueの画面とバインディング。 |
| [`compose.yaml`](../../compose.yaml) ＋ [`deploy/compose/`](../../deploy/compose/) | 通常の配備設定と、初回セットアップ・ローカル検証用の追加設定。 |
| [`tests/contracts/`](../../tests/contracts/) | Docker・ビルドタグ・ワークフローを検査するリポジトリ横断テスト。各パッケージの単体テストは実装と同じディレクトリに置きます。 |

## サーバーをコンテナなしで起動する（Linux、開発用）

以下はリポジトリのルートで実行します。先に[保存時暗号化](../operations/at-rest-encryption.md)と[鍵の準備](../operations/sqlcipher-key-operations.md)を済ませ、`/secure-config/` の例を実際の保管先に置き換えてください。初回Admin作成後は setup token の指定を外します。SQLCipher の代わりに通常の SQLite を使用することはできません。

`scripts/npm-ci-verified.mjs` は lockfile の全 tarball を先に取得して sha512 を照合し、照合済みの内容だけから `npm ci --offline` で展開します。npm 同梱の tar 7 の展開に関する脆弱性へ、照合前のデータを渡さないためです。

```bash
sudo apt-get install -y build-essential curl tcl libssl-dev
SQLCIPHER_PREFIX="$PWD/.build/sqlcipher" sh scripts/build-sqlcipher-linux.sh
cd frontend
node ../scripts/npm-ci-verified.mjs --ignore-scripts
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
go run -tags 'server libsqlite3 sqlite_omit_load_extension' ./cmd/omni-money-server
```

## テスト

変更範囲に応じてGoの関連package test、Frontendのunit/component test・buildを選びます。固定版と実行例は [Frontend README](../../frontend/README.md)、配布条件は [Desktopビルド資材](../../build/README.md)、作業時の許可・負荷管理は [作業手順](agent-workflow.md) を参照してください。

server/Desktopの本番暗号化とDocker build・server/browser E2EはGitHub Actionsが固定SQLCipherと同じbuild tags/CGO設定で検証します。ローカルDockerやSQLCipher source buildは明示的に依頼された場合だけ実行します。ドキュメントだけの変更にコードbuildは不要です。
