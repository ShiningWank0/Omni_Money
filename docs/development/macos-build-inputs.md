# macOSの固定ビルド入力

`build/locks/macos.json`（schema 3）に、成果物のCPUごとのXcode version/build、macOS SDK version、ビルドを実行するホストCPU（`host`）と、Tcl source URL/SHA256を記録する。`setup-fixed-macos.sh`はGitHub ActionsのmacOSでのみ実行し、`BUILD_PLATFORM`の成果物CPUで固定値を選び、ホストCPUが`host`と一致しなければ停止する。別Xcode・SDKへのfallbackやHomebrewによる取得を行わない。

Intel・Apple Silicon の両成果物を、Apple silicon の xcode-27 ランナーで Xcode 27.2（27B52）と SDK 27.2 により作成する。Intel 用は x86_64 向けのクロスビルドである。GitHub-hosted の Intel ランナー（macos-26-intel）は Xcode 26.6 までしか提供せず、Xcode 27.0〜27.2 で修正されたセキュリティ問題（#372）を取り込めないためである。Apple は Xcode 27 の公開情報で、macOS 27 SDK による Intel を含む Universal アプリの macOS 12 以降への配布を引き続き支援している。各ビルドで xcodebuild と Clang の Apple コード署名を検証し、両ファイルの SHA-256 を CI ログに保存する。最低対応は macOS 13.0。固定入力スキャンの native/xcode は Intel 成果物、native/xcode-arm64 は Apple Silicon 成果物に使う Xcode を示す。macOS framework、WKWebView、kernelを含むホストOS全体はGitHub-hosted runnerに依存し、この固定の範囲外である。

Intel 成果物では OpenSSL・SQLCipher・Go（`GOARCH=amd64`、CGO）に同じ `-arch x86_64` と deployment target を指定する。SQLCipher の amalgamation 生成は従来どおり固定 Tcl で行い、生成した `sqlite3.c`・`sqlite3.h` の SHA-256 を両 CPU の CI ログに出力する。`scripts/verify-macos-binary.mjs` が、ビルド直後と配布 zip 展開後の実行ファイルについて、Mach-O の CPU が対象の1種類だけであること、`LC_BUILD_VERSION` の最低 macOS と SDK が固定値と一致することを検証する。

x86_64 の実行ファイルは、セットアップ時に Rosetta 2 で x86_64 を実行できることを確認してから作成する。SQLCipher の self-test と配布物の起動確認は Rosetta 2 上で実行し、起動確認の証跡に実行方式（`rosetta2`）を記録する。これは Intel 実機での動作確認ではない。Intel Mac 固有の CPU・GPU・OS の差異は CI の検証範囲外である。GitHub のイメージから Rosetta 2 が無くなった場合、Intel 成果物のビルドは失敗し、別の構成を選ぶ更新 PR が必要になる。

Intel 成果物の作成と配布は v2.8 系までとし、v2.9.0 からやめる（2026-12-10 決定）。それまでは上記の方法でビルドと検査を続け、脆弱性対応の対象からも外さない。v2.9.0 の準備では、`release-desktop.yml` の Intel 用 matrix、`build/locks/macos.json` の Intel 用の値、クロスビルド用の分岐と検証、OSS 一覧の `desktop-darwin-amd64` を取り除く。

SQLCipherのコード生成に必要なのはTcl interpreterであるため、Tcl 9.1.0のcoreだけを、同梱libtommathを使って構築する。TkやHomebrewの追加extensionは導入しない。Tclはbuild時だけ使用し、配布appへのruntime依存は追加しない。OpenSSL、SQLCipher、GoのCGO、Wailsにも同じ`DEVELOPER_DIR`とSDKを使用する。

GitHub の xcode-27 ランナーのソフトウェア一覧で、Xcode のビルド番号と SDK、Rosetta の導入を照合する。Tcl の公式 source SHA256 は Homebrew の現行 formula とも照合する。Xcode や SDK の提供が終了したら更新 PR で次の組合せを選ぶ。[xcode-27 ランナー](https://github.com/actions/runner-images/blob/main/images/macos/xcode-27-arm64-Readme.md)・[Xcode 27 リリースノート（Intel Deprecation）](https://developer.apple.com/documentation/xcode-release-notes/xcode-27-release-notes)・[Tcl の公式配布](https://www.tcl-lang.org/software/tcltk/download.html)

CIでは取得物のhash、Tcl実行時のpatchlevel、外部Homebrew動的linkの不在を確認し、Intel/Apple Silicon配布buildとSQLCipher probeで適合性を確認する。fixture testは異なるXcode build・SDK、ホストCPUの不一致、Rosetta 2 の欠如、改変archiveの拒否を検証する。
