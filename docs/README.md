# Omni Money ドキュメント

[製品トップに戻る](../README.md)

| 目的 | 最初に読む |
| --- | --- |
| PCで家計簿をつける、画面の操作を知る | [利用ガイド：初回設定・日々の記録・CSV](guide/how-to-use.md) |
| AIからレシートを送って、自分で承認する | [MCPの接続と仮データの確認](guide/mcp-drafts.md) |
| ブラウザで使う家計簿を設置する | [サーバー版の導入と初回管理者の設定](operations/server-setup.md) |
| 稼働中のサーバーを更新・復旧する | [安全な更新](operations/safe-update.md) ／ [バックアップと復旧](operations/disaster-recovery.md) |
| コードを変更して手元で確かめる | [ソースから起動・検証する](development/build-from-source.md) |

## 配備・運用

- **設置環境：** [Linux・Docker・TrueNAS](operations/server-setup.md)、[Mac + Colimaでの隔離検証](operations/mac-colima-verification.md)、[TrueNASのアプリアイコン](operations/truenas-app-icon.md)
- **データ保護：** [SQLCipherの鍵](operations/sqlcipher-key-operations.md)、[暗号化ボリュームの準備と検証](operations/at-rest-encryption.md)、[復旧演習](operations/disaster-recovery.md)
- **更新・移行：** [安全な更新とロールバック](operations/safe-update.md)、[旧単一ユーザーサーバーからの移行](operations/single-user-migration.md)

## 開発・保守

| 知りたいこと | 資料 |
| --- | --- |
| 構造と開発手順 | [現行仕様とモード別機能](../Agent.md)、[開発時の作業手順](development/agent-workflow.md)、[ソースビルド](development/build-from-source.md)、[フロントエンド](../frontend/README.md) |
| データとAPI | [サーバーの利用者・保管庫の分離](development/server-multi-vault.md)、[APIエラーと取引保存受付](development/api-errors.md)、[SQLiteの書き込み競合](development/sqlite-write-concurrency.md) |
| 依存と配布 | [依存の更新](development/dependency-updates.md)、[OSSライセンスの表示・同梱](development/oss-licenses.md)、[Wails 3のビルドとバインディング](development/wails-v3-migration.md)、[デスクトップ配布資材](../build/README.md) |
| ビルドの再現性 | [取得物の固定](development/build-inputs.md)、[固定バージョンの一覧](development/source-version-inventory.md)、[環境の保存と再利用](development/environment-snapshots.md) |
| OS別のビルド入力 | [Linux・Docker](development/linux-build-inputs.md)、[macOS](development/macos-build-inputs.md)、[Windows / MSYS2](development/msys2-build-inputs.md)、[Windows / WebView2](development/windows-webview-inputs.md) |
| セキュリティ検査 | [定期検査とIssue報告](development/security-monitoring.md)、[固定入力の脆弱性検知](development/pinned-input-security.md)、[CIスキャナーの版](development/ci-scanner-versions.md)、[Trivyの固定と脆弱性DB](development/trivy-inputs.md) |
| 過去の判断の根拠 | [公開静的ファイルの配信](development/public-asset-security-review.md)、[OpenSSL 3.5.9更新時の検証](development/openssl-security-review.md) |

## リリース

配布物は [GitHub Releases](https://github.com/ShiningWank0/Omni_Money/releases) にあります。版別の公開用ノートは [releases/](releases/) に保存します。

## 文書を追加するとき

利用者が画面で行う操作は `guide/`、管理者による配備・復旧は `operations/`、実装・ビルド・保守の判断は `development/` に置き、この目次からリンクします。利用ガイドで参照する画像だけを `guide/images/` に保存し、実際の家計や認証情報は写さないでください。PRだけで使う比較画像はPRに添付し、テスト結果・スキャンログはCIの成果物として配布します。
