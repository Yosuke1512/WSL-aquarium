#!/usr/bin/env bash
# WSL Live Topology を起動し、Windows のブラウザで開く (追加の引数は server.py に渡す)
cd "$(dirname "$0")" && exec python3 server.py --open "$@"
