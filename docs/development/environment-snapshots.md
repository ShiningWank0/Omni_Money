# ビルド環境の保存と通常ビルドへの適用

`capture-build-environments.yml` は環境更新時だけ使う生成処理である。Linux amd64/arm64のUbuntu、Alpine builder、Alpine runtimeと、WindowsのMSYS2 UCRT64全体を保存する。通常アプリbuildに毎回パッケージ解決をさせる目的ではない。

## 保存する内容

| 環境 | 実体 | 再確認用の情報 |
| --- | --- | --- |
| Ubuntu | GTK/WebKitGTK、Xvfb、Python、C toolchain、ブラウザのOS依存を含むimage | dpkg全件一覧、取得したdeb、debのSHA256、aptの署名付きindex |
| Alpine builder | 現行Go baseとC/Tcl/OpenSSL開発環境 | apk全件DB、取得したapk、SHA256、repository情報 |
| Alpine runtime | 現行Alpine baseとCA証明書/tzdata/libcrypto3 | 同上 |
| Windows | 全体upgrade後のMSYS2 root、UCRT64 toolchain | pacman全件一覧、全導入packageのcacheとSHA256、repository metadata |

baseイメージに元から含まれるファイルも、固定baseのOCI layerと保存imageの双方に残る。新規に取得した依存だけでなく、最終的に導入された推移的依存も一覧と保存image/archiveに含まれる。

生成jobはregistry書込権限を持たない。別jobが成果物をデータとしてGHCRへ保存する。書込jobでは生成した環境内のプログラムを実行しない。Windowsの全root archiveもOCI artifactとして保存する。Actions artifactはjob間の転送用であり、永久保存先はGHCRである。

## 通常ビルドへ適用する条件

publisherが出力する`candidate-lock-*`には実際のimage/artifact digest、archive SHA256、生成source commit/run IDが入る。これをレビューし、消費側のlockと復元処理を追加してから通常buildを切り替える。可変tagのままでの適用、未生成digestの仮置き、旧環境へ戻す自動fallbackは行わない。

切替PRでは、Alpine builder/runtimeのlibcrypto ABI・package版整合、SQLCipher実probe、OSS package一覧、WindowsのPE/native probeとDLL同梱制限、Linux native UIとserver/browser E2EをCIで確認する。macOS Tcl/XcodeとWindows Fixed Version WebView2はそれぞれ別の取得物として扱う。

更新時はこの生成処理を再実行し、候補digestと差分を別PRでレビューする。GHCRのbuild用packageを自動削除するretention設定は設けない。通常buildのcacheを消しても同じdigestから復元できるようにする。

## パッケージの中身の記録

固定入力のセキュリティ監視は、実行コードを含まないパッケージ（P4）の判断に `build/security/package-profiles/` の記録を使う。Ubuntu は CPU ごとに `ubuntu-amd64.json` と `ubuntu-arm64.json`、MSYS2 は `msys2-x86_64.json` である。各記録には、固定値（`image`）と、バイナリパッケージごとのソースパッケージ、版、`hasCode` が入る。

`hasCode` は人の申告ではなく、パッケージ管理の一覧とファイルの中身から `scripts/package-profiles.mjs` が決める。Ubuntu は dpkg の status と `/var/lib/dpkg/info/*.list`、MSYS2 は pacman の local DB を読む。一覧のファイルのうち次のどれか1つでもあれば `true` になる。

- ELF、PE、静的ライブラリ（`!<arch>`）などの実行形式
- シバン（`#!`）で始まるスクリプト
- Python・Perl・Tcl などのコードのファイル名（`.py`、`.pm`、`.tcl`、`.so` など）、利用側にコンパイルされる C などのソース（`.c` など）、Ghostscript が実行する PostScript（`.ps`）。ヘッダー（`.h`）はコードとして数えない
- 実行権限のあるファイル（Ubuntu のみ。Windows の MSYS2 は権限を持たないので中身と名前で判定する）

シンボリックリンクはイメージ内で解決して、リンク先のファイルで判定する。dpkg の diversion で別名に移ったファイルは、元の名前と移動先の両方を調べる。一覧にあってもイメージにないファイル（除外された文書など）は、導入されていないので判定に含めない。一覧が読めないパッケージがあれば、推測せずに記録の作成を失敗させる。ヘッダーだけの `linux-libc-dev`、文書だけの `gcc-13-base`、フォントなどのデータだけのパッケージは `false` になる。

記録は、保存した image index と MSYS2 の OCI artifact を digest で GHCR から HTTP で読み、各 blob の SHA-256 を照合して作る。環境の中のプログラムは実行せず、Docker も使わない。`capture-build-environments.yml` の `profile-ubuntu` と `profile-windows` が、保存した候補から `package-profiles-*` の成果物を作る。lock を更新する PR には、その成果物の記録を同じ変更として含める。

lock の固定値から手元で作り直すときは、次を実行する。

```bash
node scripts/package-profiles.mjs generate
```

PR の CI（`node scripts/linux-environments.mjs`）は、記録がない場合と、記録の `image` が `build/locks/linux-environments.json` の Ubuntu または `build/locks/msys2.json` の `artifact` と一致しない場合に失敗する。単独では `node scripts/package-profiles.mjs check` で確かめられる。

## Ubuntu 24.04 のセキュリティ修正

Noble の公式修正が出ていないパッケージを独自に再ビルドする仕組みを持つ。対象は `build/environments/noble-backports/sources.tsv` に1行ずつ記録し、各 CPU の Noble ツールチェーンで Ubuntu アーカイブの修正済みソースリリースからビルドする。行には入力の版とソース記述子の SHA-256 を書く。ローカルパッチを追加する場合は、出典を各ファイルの `Origin` に記録する。ビルド用ステージだけがソースを展開し、最終イメージには既存環境で使うバイナリパッケージだけを導入する。現在の対象は0件で、全パッケージが Noble 公式版である。libXtst の再ビルドは、影響の経路による判定で製品に影響しない（P3・CI だけ・Medium・使える公式修正版なし）とされたため外した（Issue #419・#491）。対象が0件でも、採取時の確認は同じように行う。

採取では対象ソース由来の全導入パッケージの版、CPU、依存の整合、共有ライブラリのロード、SQLite のインメモリ全文検索、D-Bus セッションへの問い合わせ、マウント情報の取得を確認する。ソース記述子とパッチはイメージ内の `/opt/omni-environment/backport-sources/` に保存する。Noble の配布版が変わると採取が停止する。公式修正を確認したら対応する行と不要になったパッチを削除し、両 CPU の候補を取り直して固定先を更新する。Ubuntu だけを取り直すときは `capture-build-environments.yml` の `ubuntu_only` を有効にする。Windows の MSYS2 だけを取り直すときは `msys2_only` を有効にする。

Git の側帯メッセージは通常のローカル push で表示を確認する。binutils、Git、util-linux、SQLite、HarfBuzz、cyrus-sasl2、ICU、OpenSSL、Python 3.12、Expat、TIFF、jq、alsa-lib、gst-plugins-good1.0、zip、D-Bus、glibc、gst-plugins-base1.0、libsndfile、gcc-13、gcc-14、libXi、CUPS、libheif、tar、patch、Pango、sudo、libXtst、Avahi、curl、GDK-Pixbuf、GStreamer、krb5、liberror-perl、Perl、shadow については、修正済みの Noble 公式版以降を同じソース由来の全導入パッケージに要求する。通常の C ソースから生成した DWARF 4 と 5 の型情報を両 CPU で readelf と objdump で確認する。

## Docker ビルドで使用する BuildKit

`capture-build-environments.yml` の `buildkit_only` を有効にすると、amd64・arm64 のネイティブ環境でデーモン、buildctl、buildkit-runc、4つの CNI プラグインを再構築する。上流イメージ、ソースのコミットとチェックサム、Go の版、依存の修正は `build/environments/buildkit.Dockerfile` に固定する。各 CPU でバージョン応答と依存情報を確認し、別ジョブでマルチアーキテクチャのインデックスを保存する。Docker の固定ビルダーと脆弱性検査は `build/locks/docker.json` の同じダイジェストを使用する。採取ログは同ファイルの `buildkitCapture.runId` から確認できる。
