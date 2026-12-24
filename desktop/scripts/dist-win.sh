#!/usr/bin/env bash
# WSL から Windows 版のインストーラー (desktop/dist/WSL-Aquarium-Setup-*.exe) を作る。
# Linux 上の electron-builder は NSIS のインストーラーを作るのに wine が要るので、
# ソースを Windows 側 (%LOCALAPPDATA%\wsl-aquarium-build) に写して Windows の Node.js でビルドする。
set -euo pipefail

root=$(cd "$(dirname "$0")/../.." && pwd)
command -v cmd.exe >/dev/null || { echo "WSL の中で実行してください (Windows 側の Node.js でビルドします)" >&2; exit 1; }
win_npm() { (cd "$stage/desktop" && cmd.exe /d /c "$*" 2>&1 | tr -d '\r'); }

stage=$(wslpath -u "$(cmd.exe /d /c 'echo %LOCALAPPDATA%' 2>/dev/null | tr -d '\r')\\wsl-aquarium-build")
mkdir -p "$stage/desktop"
win_npm "where npm >nul" >/dev/null || { echo "Windows 側に Node.js が見つかりません (https://nodejs.org/ からインストールしてください)" >&2; exit 1; }

echo "==> $stage にソースをコピー"
rsync -a --delete --exclude node_modules --exclude dist "$root/desktop/" "$stage/desktop/"
rsync -a --delete "$root/static/" "$stage/static/"
cp "$root/server.py" "$stage/"

echo "==> Windows の Node.js でビルド"
win_npm "npm ci --no-audit --no-fund && npx electron-builder --win"

mkdir -p "$root/desktop/dist"
cp "$stage"/desktop/dist/WSL-Aquarium-Setup-*.exe "$root/desktop/dist/"
echo "==> 完成: $(ls "$root"/desktop/dist/WSL-Aquarium-Setup-*.exe)"
echo "    Windows 側のパス: $(wslpath -w "$stage/desktop/dist")"
