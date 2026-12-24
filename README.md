# WSL Aquarium

WSL2 の中で何が動いているかを、ブラウザ上の構成図でリアルタイムに見るツール。
CPU（16 コアそれぞれ）・メモリ・GPU・ディスク・NIC・プロセスをノードとして描き、
その間を流れるデータ量に応じて線上の粒が流れる。

## 起動

```bash
./run.sh                 # サーバー起動 + Windows のブラウザで開く
python3 server.py        # ブラウザは自分で http://localhost:8765 を開く
python3 server.py --port 9000 --interval 0.5
```

必要なもの: Python 3.8+ と `psutil`（`pip install psutil`）。GPU は `nvidia-smi` があれば自動で表示。

## デスクトップ版（Windows）

サーバーを手で起動しなくても、アプリを開くだけで使える版。起動すると WSL の中で `server.py` を自動で立ち上げ、
ウィンドウを閉じると一緒に終了する（HTTP のポートは開かず、標準入出力でやり取りする）。

**ダウンロード: [最新版のインストーラー（Releases）](https://github.com/Yosuke1512/WSL-aquarium/releases/latest)**

`WSL-Aquarium-Setup-*.exe` を実行するとインストールされ、スタートメニューとデスクトップに「WSL Aquarium」ができる。
署名していないので、初回は SmartScreen の「Windows によって PC が保護されました」が出る（「詳細情報」→「実行」）。

- WSL 側に要るものは Web 版と同じ（Python 3.8+ と `psutil`）。`python3` はターミナルで打つのと同じもの
  （ログインシェルの PATH）を使うので、venv や pyenv に入れた `psutil` もそのまま使える

設定は Alt キーで出るメニューの「ファイル」から変える。

- 「ディストリビューション」— どの WSL ディストリビューションを見るか
- 「設定ファイルを開く」— `%APPDATA%\WSL Aquarium\settings.json`。`python` に Python のパス（空ならログインシェルの `python3`）、
  `interval` に更新間隔（秒）を書ける。書き換えたら「バックエンドを再起動」（`Ctrl+Shift+R`）で反映される

手元でビルドするとき:

```bash
cd desktop
npm install
npm start        # WSL の中 (WSLg) で動かす。開発用で、static/ の変更をビルドせずに確かめられる
npm run dist     # → desktop/dist/WSL-Aquarium-Setup-<版>.exe
```

Linux の electron-builder はインストーラーを作るのに wine が要るので、`npm run dist` はソースを
`%LOCALAPPDATA%\wsl-aquarium-build` に写して Windows 側の Node.js（22.12+）でビルドする。

## GitHub Pages 版

https://yosuke1512.github.io/WSL-aquarium/

- 開くと、まず手元の `http://localhost:8765` で動いている `server.py` に接続を試みる。繋がればその WSL の実データを表示する
  （Chrome / Edge では「ローカル ネットワーク上のデバイスへのアクセス」の許可を求められる）
- 繋がらなければ架空のマシンのデモデータで動く。デモ中も裏で再接続を試み、`server.py` を起動すると実データに切り替わる
- `?demo` で常にデモ、`?server=http://localhost:9000` で接続先を変更
- `main` の `static/` が更新されると `.github/workflows/pages.yml` が自動でデプロイする

## リリース

Web 版とデスクトップ版は別々に公開される。

- **Web 版** — `main` に push すると、`static/` が変わっていれば `.github/workflows/pages.yml` が GitHub Pages にデプロイする
- **デスクトップ版** — `v*` のタグを push すると、`.github/workflows/desktop.yml` が Windows でインストーラーをビルドし、
  GitHub Releases に公開する。タグと `desktop/package.json` の `version` が違うとビルドを止める

```bash
cd desktop && npm version 0.2.0 --no-git-tag-version && cd ..   # インストーラーのファイル名になる
git commit -am "chore(release): v0.2.0"
git push origin main                                            # → Web 版
git tag v0.2.0 && git push origin v0.2.0                        # → デスクトップ版
```

Actions の画面から「Release desktop app」を手動で実行すると、リリースは作らずにインストーラーを Artifacts に置く（ビルドの確認用）。

## 見方・操作

- プロセス → CPU の線は、そのプロセスが最後に実行されたコアの行に刺さる（太さ・速さ = CPU 使用率）
- CPU ⇄ GPU は PCIe 転送量、CPU ⇄ ディスク / NIC は読み書き・送受信量（2 本の線が逆向きに流れる）
- ノードをドラッグで移動（配置はブラウザに保存）、クリックで右パネルに履歴チャートと詳細
- 線にカーソル → 流量のツールチップ、CPU のコア行にカーソル → そのコアで動いたプロセスを強調
- `Space` で一時停止。プロセス数・並び順（CPU / メモリ）・テーマはトップバーで切り替え

## 構成

- `server.py` — psutil と `nvidia-smi dmon` で 1 秒ごとに集計し、Server-Sent Events で配信。`/api/proc?pid=` でプロセス詳細
- `static/` — 依存ライブラリなしの HTML / CSS / JS（SVG で線、HTML でノード）。`demo.js` はサーバーに繋がらないときのデモデータ
- `desktop/` — デスクトップ版（Electron）。`backend.js` が `wsl.exe` 経由で `server.py --stdio` を起動し、
  1 行 1 JSON のスナップショットを `main.js` → `preload.js`（`window.aquarium`）→ `static/app.js` に渡す。画面は Web 版と同じ `static/`

既定では `127.0.0.1` でのみ待ち受ける（WSL2 の localhost 転送で Windows 側から見える）。
`--host 0.0.0.0` にするとプロセス一覧やコマンドラインが LAN から見えるので注意。
他のサイトのページからは読み取れないが、`https://yosuke1512.github.io` のページ（Pages 版）にだけは CORS で読み取りを許可している。
許可するオリジンは `--allow-origin` で変えられる（複数指定可）。
