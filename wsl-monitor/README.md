# WSL Live Topology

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

## 見方・操作

- プロセス → CPU の線は、そのプロセスが最後に実行されたコアの行に刺さる（太さ・速さ = CPU 使用率）
- CPU ⇄ GPU は PCIe 転送量、CPU ⇄ ディスク / NIC は読み書き・送受信量（2 本の線が逆向きに流れる）
- ノードをドラッグで移動（配置はブラウザに保存）、クリックで右パネルに履歴チャートと詳細
- 線にカーソル → 流量のツールチップ、CPU のコア行にカーソル → そのコアで動いたプロセスを強調
- `Space` で一時停止。プロセス数・並び順（CPU / メモリ）・テーマはトップバーで切り替え

## 構成

- `server.py` — psutil と `nvidia-smi dmon` で 1 秒ごとに集計し、Server-Sent Events で配信。`/api/proc?pid=` でプロセス詳細
- `static/` — 依存ライブラリなしの HTML / CSS / JS（SVG で線、HTML でノード）

既定では `127.0.0.1` でのみ待ち受ける（WSL2 の localhost 転送で Windows 側から見える）。
`--host 0.0.0.0` にするとプロセス一覧やコマンドラインが LAN から見えるので注意。
