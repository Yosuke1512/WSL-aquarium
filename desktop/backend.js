'use strict';

/* ============================================================
 *  WSL Aquarium — バックエンドの起動と通信 (Electron に依存しない)
 *  WSL の中で `server.py --stdio` を起動し、1 行 1 JSON のメッセージをやり取りする。
 *  Linux (WSLg など) で動かしたときは、wsl.exe を挟まずにそのまま起動する。
 * ============================================================ */

const { spawn, execFile } = require('node:child_process');
const { EventEmitter } = require('node:events');
const readline = require('node:readline');

const IS_WIN = process.platform === 'win32';

// server.py を起動するシェルスクリプト。$1 = server.py, $2 = Python (空ならユーザーのシェルの python3), $3 = 更新間隔。
// ターミナルで打つのと同じ python3 (venv や pyenv のもの) を使えるよう、ユーザーのシェルを対話ログインモードで起動して探させる
const LAUNCH = [
  'export AQUARIUM_SERVER="$1" AQUARIUM_INTERVAL="$3"',
  '[ -n "$2" ] && exec "$2" "$1" --stdio --interval "$3"',
  'exec "${SHELL:-/bin/sh}" -lic \'exec python3 "$AQUARIUM_SERVER" --stdio --interval "$AQUARIUM_INTERVAL"\'',
].join('; ');
// Windows からは server.py のパスを WSL 側のパス (/mnt/c/...) に直してから同じことをする
const LAUNCH_WSL = `f=$(wslpath -u "$1") || exit 1; shift; set -- "$f" "$@"; ${LAUNCH}`;

// wsl.exe 自身のメッセージを UTF-16 ではなく UTF-8 で出させる
const WSL_ENV = { ...process.env, WSL_UTF8: '1' };

// 対話シェルを端末なしで起動すると出る、無害な警告
const SHELL_NOISE = /^(bash: cannot set terminal process group|bash: no job control in this shell)/;

const RETRY_MIN = 2000, RETRY_MAX = 30000, REQUEST_TIMEOUT = 5000, STOP_GRACE = 3000;

function decode(buf) {
  // WSL_UTF8 に対応していない古い wsl.exe は UTF-16LE で出力する
  return buf.includes(0) ? buf.toString('utf16le') : buf.toString('utf8');
}

/** インストール済みのディストリビューション一覧 ({ name, isDefault }[])。Windows 以外では空 */
function listDistros() {
  if (!IS_WIN) return Promise.resolve([]);
  return new Promise(resolve => {
    execFile('wsl.exe', ['-l', '-v'], { env: WSL_ENV, encoding: 'buffer', windowsHide: true, timeout: 10000 }, (err, stdout) => {
      if (err) return resolve([]);
      const out = [];
      for (const line of decode(stdout).split(/\r?\n/)) {
        const m = line.match(/^\s*(\*)?\s*(\S+)\s+\S+\s+(\d+)\s*$/);
        if (m && !m[2].startsWith('docker-desktop')) out.push({ name: m[2], isDefault: !!m[1] });
      }
      resolve(out);
    });
  });
}

function diagnose({ error, code, log }) {
  if (error?.code === 'ENOENT') {
    return IS_WIN ? 'wsl.exe が見つかりません。WSL がインストールされているか確認してください。' : 'sh が見つかりません。';
  }
  if (/WSL_E_DISTRO_NOT_FOUND/.test(log)) {
    return '指定したディストリビューションが見つかりません。メニューの「ファイル → ディストリビューション」で選び直してください。';
  }
  if (/psutil/.test(log)) {
    return 'WSL の Python に psutil が入っていません。WSL のターミナルで「pip install psutil」を実行するか、設定ファイルの "python" に psutil の入った Python を指定してください。';
  }
  if (code === 127 || /python3?: (command )?not found/.test(log)) {
    return 'WSL の中で Python が見つかりません。Python 3 をインストールするか、設定ファイルの "python" に Python のパスを指定してください。';
  }
  if (error) return `バックエンドを起動できませんでした (${error.message})`;
  return `バックエンドが終了しました (終了コード ${code ?? '不明'})`;
}

/**
 * server.py --stdio のプロセスを 1 つ管理する。
 * イベント: 'status' { state: 'starting' | 'live' | 'down' | 'error', message?, detail? } / 'hello' info / 'snap' snapshot
 * 一度繋がった後に落ちたときは間隔を空けて自動で起動し直す。最初から起動できないときは 'error' で止まる。
 */
class Backend extends EventEmitter {
  constructor() {
    super();
    this.child = null;
    this.opts = null;
    this.status = null;
    this.hello = null;
    this.lastSnap = null;
    this.connected = false;      // いまの設定で一度でも繋がったか
    this.retryMs = RETRY_MIN;
    this.retryTimer = null;
    this.pending = new Map();
    this.nextId = 1;
  }

  /** opts: { server: server.py のパス, distro, python, interval, reset? } */
  start(opts) {
    if (opts) {
      this.connected = false;
      this.retryMs = RETRY_MIN;
      this.opts = opts;
    }
    this.stop();
    const { server, distro, python, interval } = this.opts;
    const args = [server, python || '', String(interval || 1)];
    const [cmd, argv] = IS_WIN
      ? ['wsl.exe', [...(distro ? ['-d', distro] : []), '-e', 'sh', '-c', LAUNCH_WSL, 'aquarium', ...args]]
      : ['sh', ['-c', LAUNCH, 'aquarium', ...args]];

    this.hello = this.lastSnap = null;
    this._setStatus({ state: 'starting', reset: !!opts?.reset });

    const child = spawn(cmd, argv, { env: WSL_ENV, windowsHide: true });
    const run = { child, log: '', error: null };   // log: 標準エラー出力と JSON でない出力 (エラーの診断用)
    this.child = child;
    const mine = () => this.child === child;

    readline.createInterface({ input: child.stdout }).on('line', line => { if (mine()) this._line(run, line); });
    child.stderr.on('data', d => this._log(run, decode(d)));
    child.stdin.on('error', () => { /* 終了済みのプロセスへの書き込み (EPIPE) は無視 */ });
    child.on('error', err => { run.error = err; });
    child.on('close', code => { if (mine()) this._exit(run, code); });
  }

  /** 設定は変えずに起動し直す */
  restart() {
    if (this.opts) this.start({ ...this.opts, reset: false });
  }

  stop() {
    clearTimeout(this.retryTimer);
    const child = this.child;
    this.child = null;
    for (const p of this.pending.values()) p.reject(new Error('stopped'));
    this.pending.clear();
    if (!child || child.exitCode != null) return;
    child.stdin.end();   // server.py は標準入力が閉じると終了する
    setTimeout(() => { if (child.exitCode == null) child.kill(); }, STOP_GRACE).unref();
  }

  /** server.py に要求を送り、返事を待つ */
  request(op, params) {
    const child = this.child;
    if (!child || !this.hello) return Promise.reject(new Error('not connected'));
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => { this.pending.delete(id); reject(new Error('timeout')); }, REQUEST_TIMEOUT);
      this.pending.set(id, {
        resolve: v => { clearTimeout(timer); resolve(v); },
        reject: e => { clearTimeout(timer); reject(e); },
      });
      child.stdin.write(`${JSON.stringify({ id, op, ...params })}\n`);
    });
  }

  _line(run, line) {
    let msg;
    try {
      msg = JSON.parse(line);
    } catch {
      // wsl.exe 自身のエラーやシェルの起動スクリプトが出した文字。表示はせず、エラーの診断に使う
      this._log(run, `${line}\n`);
      return;
    }
    if (msg?.type === 'snap') {
      this.lastSnap = msg.data;
      this.emit('snap', msg.data);
    } else if (msg?.type === 'hello') {
      this.connected = true;
      this.retryMs = RETRY_MIN;
      this.hello = msg.data;
      this.emit('hello', msg.data);
      this._setStatus({ state: 'live' });
    } else if (msg?.type === 'reply') {
      const p = this.pending.get(msg.id);
      if (!p) return;
      this.pending.delete(msg.id);
      if (msg.error) p.reject(new Error(msg.error));
      else p.resolve(msg.data);
    }
  }

  _log(run, text) {
    run.log = (run.log + text).slice(-8000);
  }

  _exit(run, code) {
    this.child = null;
    this.hello = null;
    if (code > 0x7fffffff) code -= 0x100000000;   // Windows の終了コードは符号なしで届く
    const detail = run.log.split(/\r?\n/).filter(l => l.trim() && !SHELL_NOISE.test(l)).slice(-30).join('\n');
    if (this.connected) {
      // 一度繋がっていたなら (WSL の再起動など) 少し待って起動し直す
      this._setStatus({ state: 'down', message: 'バックエンドが終了しました。再起動しています…', detail });
      this.retryTimer = setTimeout(() => this.start(), this.retryMs);
      this.retryMs = Math.min(this.retryMs * 2, RETRY_MAX);
    } else {
      this._setStatus({ state: 'error', message: diagnose({ error: run.error, code, log: run.log }), detail });
    }
  }

  _setStatus(status) {
    this.status = status;
    this.emit('status', status);
  }
}

module.exports = { Backend, listDistros };
