# サーバー版の導入（Docker / TrueNAS）

[文書目次](../README.md) · [日常の使い方](../guide/how-to-use.md)

| 利用環境 | 最初に読むところ |
| --- | --- |
| Linuxで手元から試す | [暗号化ボリュームの準備](at-rest-encryption.md) → [初回起動](#2-docker-composeでローカル確認) |
| Macで公開イメージを試す | [Mac + Colima の専用手順](mac-colima-verification.md) |
| TrueNASで運用する | [Pangolin / TrueNAS](#3-pangolin--truenas)と[安全な更新](safe-update.md) |

特に記載のないコマンドはリポジトリのルートで実行します。既存の `data/`、`.env`、鍵ファイルは上書きしないでください。

## 1. データの保存先と権限

serverは次の領域を分離します。

- control DB: user、role、invite/reset tokenのdigest、password検証情報、暗号化済みkey envelopeを保持するSQLCipher DB
- user vault: userごとの取引データを保持する独立SQLCipher DB
- control DB key: user vaultのDEKとは独立したowner-only secret
- recovery code: browserが生成し、userだけが保存するvault復旧用secret
- session: サーバーのメモリで管理し、再起動で失効する。control DBに永続化しない

Adminはuserの追加・無効化等を管理できますが、アプリのAdmin権限では他user vaultの中身を復号できません。パスキー用のサーバー管理envelopeが存在する場合、control鍵とcontrol DBを持つサーバー運用者にはそのVault鍵を復号可能です。serverのsnapshot APIも本人のrequest leaseに束縛されるため、application Admin/APIでも他user vaultの平文を列挙・復号・復元できません。ただし同じservice UID、host root/operator、差し替え可能なbinary、process memoryはtrust boundary内です。手動APIに加え、`core.Service`経由のledger mutation成功後にuser vault単位の自動snapshotを非同期作成します。自動処理はburstをcoalesceして30世代と容量上限を維持しますが、時刻schedule・retention policy・失敗通知を管理する製品UIはありません。snapshot restore後は全sessionが失効し、再ログインが必要です。

詳細は[server multi-vault security model](../development/server-multi-vault.md)、[SQLCipher鍵の運用](sqlcipher-key-operations.md)、[保存時暗号化volumeの運用contract](at-rest-encryption.md)を参照してください。

旧single-user serverからの移行は[移行runbook](single-user-migration.md)に従い、元データの保全と隔離環境での予行演習を行ってください。

サーバー版では、本人が許可した接続からの[MCP下書き提出](../guide/mcp-drafts.md)を任意で有効にできます。旧AI用ポート、旧資格情報、直接登録APIは使用しません。

## 2. Docker Composeでローカル確認

この節は、運用者が明示的にローカル検証する場合の手順です。開発時のDocker build・server E2Eは原則CI/CDで行います。

Mac + Colimaで公開済みDockerイメージを検証する場合は、[Mac + Colima の隔離検証手順](mac-colima-verification.md)を使用してください。以下の`sudo chown`とbind mountの準備例はネイティブLinux向けです。macOSでそのまま実行しないでください。

### Linux の bind mount 手順

#### 必要なもの

- Docker EngineとDocker Compose
- SQLCipherに加えて、host側data directoryを保護するLUKS2、ZFS native encryption等
- ownerだけが読めるcontrol keyとinitial Admin setup token
- [保存時暗号化volumeの運用contract](at-rest-encryption.md)に従ったattestation（運用日付の入力は不要）

準備例です。attestation JSONは実際の暗号化volumeを検証して作成し、例だけをcopyしないでください。

```bash
test -e .env || cp .env.example .env
umask 077
mkdir -p data secrets
test -s secrets/control-database.key || openssl rand -hex 32 > secrets/control-database.key
test -s secrets/initial-admin-setup.token || \
  openssl rand -base64 48 | tr '+/' '-_' | tr -d '=\n' > secrets/initial-admin-setup.token
chmod 600 secrets/control-database.key secrets/initial-admin-setup.token
```

既存のcontrol鍵を上書きしないでください。再実行時は既存の秘密ファイルと `.env` を維持し、必要な設定だけを変更します。

`.env`で少なくとも次を実環境に合わせます。

- `OMNI_DATA_DIR`
- `OMNI_AT_REST_ATTESTATION_FILE`
- `OMNI_UPDATE_ATTESTATION_FILE`（ルートのComposeでパスの指定が必須。safe-updateが検証するホスト側の証明書類）
- `OMNI_CONTROL_DB_ENCRYPTION_KEY_FILE`
- `OMNI_INITIAL_ADMIN_SETUP_TOKEN_FILE`
- `ALLOWED_HOSTS`
- `PASSKEY_RP_ID`（Pangolinの公開FQDN、scheme/portなし）
- `PASSKEY_ORIGINS`（例: `https://money.example.com`）

Linuxのdata directoryはcontainer UID/GID `10001:10001`だけが書けるようにします。次の`sudo chown`はLinuxホスト用で、macOS/Colimaには適用しません。

```bash
sudo chown 10001:10001 data secrets/initial-admin-setup.token
sudo chown root:10001 secrets/control-database.key
sudo chown root:root secrets/omni_data_at_rest.json
sudo chmod 700 data
sudo chmod 440 secrets/control-database.key
sudo chmod 400 secrets/initial-admin-setup.token
sudo chmod 444 secrets/omni_data_at_rest.json
docker compose -f compose.yaml -f deploy/compose/compose.bootstrap.yaml -f deploy/compose/compose.local.yaml up -d --build
```

このLinux向けローカルoverrideは`127.0.0.1:4000`だけへHTTPをpublishします。ブラウザで`http://localhost:4000`を開きます。Mac + Colimaでは[専用手順](mac-colima-verification.md)に従い、公開済みimageとVM内のnamed volumeを使います。

パスキーのRP IDにはIPアドレスを指定できません。ローカルでは`PASSKEY_RP_ID=localhost`と`PASSKEY_ORIGINS=http://localhost:4000`を使用してください。明示設定がなく、RP IDの候補がloopback IPの場合は`localhost`を既定値とします。明示したRP IDやoriginは自動変換しません。

### 最初のAdminを作る

初回画面で次を入力します。

1. `secrets/initial-admin-setup.token`の内容
2. Adminのemail、表示名、十分に長いpassword
3. browserが生成するrecovery codeの保存確認

recovery codeはpassword manager等へ保存してください。serverは平文recovery codeを保存しません。初回作成時はpassword/recovery codeでVault鍵を開きます。パスキー登録後にサーバー管理envelopeが存在する場合は、control鍵とcontrol DBを持つ運用者にもVault鍵の復号が可能です。アプリにAdminによる代行復旧APIはありません。

最初のAdminを作成したらbootstrap overlayを外してcontainerを再作成します。起動確認後、host側setup tokenを安全にretireできます。

```bash
docker compose -f compose.yaml -f deploy/compose/compose.local.yaml up -d --force-recreate
```

ログイン後、Adminは左メニューの「サーバーユーザー管理」から次を実行できます。

- userのemailとroleを指定して、24時間有効の一度だけ表示されるinvite tokenを作る
- active userへ15分有効のpassword reset tokenを作る
- 自分以外のactive userを無効化し、そのuserのsessionと開いているvaultを失効させる
- disabled userを再有効化する、または最後のactive Adminを残す制約の下でroleを変更する
- invite/reset tokenの非secret metadataを一覧し、未使用tokenを取り消す

invite/reset tokenはURLへ入れず、安全な別経路で本人へ渡してください。本人は `/login?mode=invite` または
`/login?mode=reset` を開いてtokenを手動で貼り付けます。招待されたuserは自分のpasswordとrecovery codeを作り、
password resetにはAdminのtokenに加えて本人だけが保持する既存recovery codeが必要です。Admin UIが扱うのはaccount状態だけで、
他userの取引、vault path、password、recovery code、暗号鍵を表示または復号する機能はありません。

### パスキーの登録とログイン

各userはログイン後の「パスキー設定」で、passwordを再入力せずにパスキーを登録できます。Bitwardenなどの標準パスキー保存先を利用でき、PRF出力がない場合もパスキーだけでログインできます。パスキー保存先のロック解除や本人確認が表示されることはありますが、Omni Moneyのアカウントpasswordの追加入力は要求しません。既にサーバーへ登録済みの旧形式のパスキーは、通常のpasswordログインか、ログイン済み状態で「パスキー設定」を開いたときに自動移行します。以前の登録失敗で保存先にだけ残ったパスキーは、改めて登録してください。Vault鍵はサーバー管理の専用鍵で暗号化して保存します。この方式ではcontrol鍵とcontrol DBを持つサーバー運用者には復号可能ですが、アプリのAdmin権限で他userのVaultを開くAPIはありません。登録後もpassword認証は無効にならず、login画面と重要操作の再認証でpasswordまたはpasskeyを選べます。passkeyはPangolin経由のHTTPS originに紐付くため、`PASSKEY_RP_ID`や公開FQDNを変更すると既存passkeyは使えなくなります。passwordとrecovery codeは引き続き安全に保管してください。

### 認証情報の更新・失効

「認証情報の管理」では、現在のpasswordを確認してpasswordまたはrecovery codeを更新できます。どちらもVaultのDEKは変えず、新しいenvelopeへatomicに置き換えます。serverでの更新後は全sessionと開いているVaultを失効させるため、再ログインが必要です。password変更時は既存passkeyを残すか全失効するかを明示的に選びます。「パスキー設定」で個別または一括失効した場合も全端末からログアウトします。「全端末からログアウト」はpasswordとpasskeyを変更せずsessionだけを終了します。

### 取引の保存とログアウト

取引エディターの新規作成・更新で「保存」を押すと、画像を含む入力をサーバーの暗号化保管庫へ先に受け付け、その後に取引一覧へ反映します。保存操作ごとにUUIDを生成し、再送では同じUUIDと同じ入力を使用します。同じ保存操作の再送は一度だけ反映されますが、別の操作で同じ内容の取引を登録することはできます。ログアウトを押すと私的な画面データを直ちに消去します。送信・受付確認とセッション失効まで待ち、画像処理やスナップショットの完了は待ちません。受付済みの処理はログアウト後も続き、再ログインして確認できます。サーバーが処理途中で再起動した場合は、そのユーザーの次回ログインで再開します。直後の再ログインは同じVaultを安全に再利用し、古い応答が新しい画面へ戻らないようにします。CSVインポートや取引削除等はこの非同期受付の対象外です。

通常の保存操作では取引反映まで待ってフォームを閉じます。ログアウト時にはその完了を待ちません。処理中の取引や保存に失敗した入力は、ログイン後の画面に通知します。失敗した入力と画像は、本人が通知の削除を確認するまで暗号化して保管します。通知には日付・資金項目・項目・金額・メモを表示し、画像本文は取得しません。通知削除は保管した入力・画像を削除しますが、再送を二重反映しないためのID/hash記録は残します。通信障害で受付を確認できない場合はログアウト完了として遷移せず、画面を保護して再試行を表示します。受付前の入力はブラウザのメモリにあるため、送信未確認のままリロードやタブを閉じる操作は避けてください。

通常HTTPリクエスト全体はBase64込みで10 MiBまで、画面の画像原データは合計7 MiBまでです。保存queue内部の上限は1入力32 MiB、未確認の失敗入力を含め32件/合計128 MiBであり、HTTP上限とは別です。混雑時は受付を拒否するため、入力を保持して再試行してください。

### 停止、再開、安全な更新

```bash
docker compose -f compose.yaml -f deploy/compose/compose.local.yaml down
docker compose -f compose.yaml -f deploy/compose/compose.local.yaml up -d
docker compose -f compose.yaml -f deploy/compose/compose.local.yaml logs --tail=200 omni-money
```

`down -v`は使用しないでください。bind mountのdataを削除しなくても、control key、recovery code、暗号化volumeの復旧情報を失うと復号できません。

Pangolin/TrueNAS本番のversion更新は、通常の`up --build`ではなく、digest固定したimageを`./scripts/safe-update.sh`へ渡します。tagは可変のため受け付けません。digestは `./scripts/resolve-image-digest.sh --verify --repo ShiningWank0/Omni_Money <image:tag>` でprovenanceを検証して解決します。data migrationはtransactionalに実行され、scriptは停止後のoffline checkpointを検証してからcandidateをingressに接続します。candidateがhealthyになる前に失敗した場合だけ、旧dataと旧imageへrollbackします。要件と復旧時の挙動は[安全な更新と限定ロールバック](safe-update.md)を参照してください。

## 3. Pangolin / TrueNAS

base `compose.yaml`はPangolin/Newt用で、hostへportをpublishしません。初回だけ`deploy/compose/compose.bootstrap.yaml`を重ね、Admin作成後はbaseだけで再作成します。Pangolin targetは`http://omni-money:4000`です。

- Omni MoneyとNewtだけを専用internal Docker networkへ参加させる
- Newtを固定IPへ割り当て、その`/32`だけを`TRUSTED_PROXIES`に設定する
- `ALLOWED_HOSTS`を公開FQDNと完全一致させる
- TLSはPangolin edgeで終端し、Omni Moneyを直接Internetへpublishしない
- TrueNAS datasetは暗号化し、container UID/GID `10001:10001`だけに書込みACLを与える
- Privileged mode、host network、`chmod 777`を使わない
- 廃止済みのAI用ポート4001や旧版の追加構成を使わない

TrueNAS Custom Appにはrepositoryの`compose.yaml`と同等のservice、secret、network制約を設定します。data root、control key、setup token、attestationは別々のmountとし、control keyやsetup tokenをdata root内へ置かないでください。

TrueNAS 25.10.7のApps画面へWeb版と同じアイコンを登録する場合は、[Custom Appアイコンの登録手順](truenas-app-icon.md)を参照してください。Compose YAMLとは別のmetadata設定です。

## 4. バックアップと復旧試験

snapshot単体はDR setではありません。次の全てを別々の安全な場所へbackupします。

- control DB（`control/omni_control.db`）と独立したcontrol DB key
- 各user vault（`vaults/<vault-id>/ledger.db`）
- 各user vaultの暗号化snapshot
- 暗号化volumeのkey/recovery material、attestation、復旧・更新手順
- 各userが保持するrecovery code

CSV v3には保存queue（処理中・失敗入力と再送防止記録）を含みません。現行schema 7のVault DBを含むsnapshot・whole-server backupにはこれらの記録も含まれます。過去のsnapshotへ復元すると、その後の取引と受付記録も巻き戻ります。サーバー再起動時のpendingは本人がVaultを解錠した後に再開します。

backup取得だけでは不十分です。本番とは隔離した環境で定期的に復旧し、control DB/key、vault/snapshot、volume recovery material、recovery codeが揃ってcontrol DBが開くこと、user本人のrecovery codeで対象vaultだけが開くこと、別userやAdminからは開けないことを確認します。元snapshotは変更しません。

server全体の冷間backupは `sudo bash scripts/backup-data-root.sh` で取得できます（service停止中のdata root全体tar、member/sha256/平文header検査、manifest付与、`--verify` モード付き）。取得手順、archiveと鍵materialの分離保管、restore手順、復元演習の詳細は [Disaster Recovery runbook](disaster-recovery.md) を参照してください。

## 5. よくある起動エラー

| 症状 | 確認箇所 |
| --- | --- |
| `CONTROL_DB_PATH is required` | 現行のserver環境変数を設定しているか |
| legacy settingの拒否 | `AUTH_PASSWORD_HASH`、TOTP、`DB_PATH`、`DB_ENCRYPTION_KEY_FILE`を削除する |
| AI settingの拒否 | `AI_*`環境変数と旧版から持ち込んだ `compose.ai.yaml` を起動構成から外す |
| secret permission/ownerの拒否 | symlinkでない通常file、信頼できるowner、group/other非公開か |
| data-at-rest attestationの拒否 | 暗号化済みのdata root、key ID、設定ファイルの配置と権限を[保存時暗号化の手順](at-rest-encryption.md)と照合する |
| Host拒否 | browserのHostと`ALLOWED_HOSTS`を完全一致させる |
| proxy/HTTPS拒否 | Newtの固定IP、`TRUSTED_PROXIES`、TLS終端、forwarded headersを確認する |
| setup画面が出ない | control DBに既に最初のAdminが存在しないか確認する。DBを消してやり直さない |

起動失敗時も、DBやsecretを削除して初期化し直さないでください。まずlogsと設定を確認し、必要ならbackup copyを使って隔離環境で復旧します。
