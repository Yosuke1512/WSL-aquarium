'use strict';

/* ============================================================
 *  WSL Aquarium — デスクトップ版 (Electron のメインプロセス)
 *  起動すると WSL の中で server.py を立ち上げ、届いたスナップショットを
 *  static/ の画面にそのまま渡す。ウィンドウを閉じると server.py も終わる。
 * ============================================================ */

const { app, BrowserWindow, Menu, ipcMain, nativeTheme, screen, shell } = require('electron');
const fs = require('node:fs');
const path = require('node:path');
const { Backend, listDistros } = require('./backend');

const IS_WIN = process.platform === 'win32';
// パッケージ後は resources/ に server.py と static/ が入る。開発中はリポジトリのものを使う
const RES = app.isPackaged ? process.resourcesPath : path.join(__dirname, '..');
const SETTINGS_FILE = path.join(app.getPath('userData'), 'settings.json');
const DEFAULTS = {
  distro: '',      // 空なら wsl の既定のディストリビューション
  python: '',      // 空ならログインシェルの python3 (例: "/home/me/.venv/bin/python3")
  interval: 1,     // 更新間隔 (秒)
};

let settings = loadSettings();
let win = null;
let distros = [];
const backend = new Backend();

/* ---------- 設定 ---------- */

function loadSettings() {
  try {
    return { ...DEFAULTS, ...JSON.parse(fs.readFileSync(SETTINGS_FILE, 'utf8')) };
  } catch {
    return { ...DEFAULTS };
  }
}

function saveSettings() {
  try {
    fs.mkdirSync(path.dirname(SETTINGS_FILE), { recursive: true });
    fs.writeFileSync(SETTINGS_FILE, `${JSON.stringify(settings, null, 2)}\n`);
  } catch (err) {
    console.error('[settings]', err);
  }
}

function openSettings() {
  if (!fs.existsSync(SETTINGS_FILE)) saveSettings();
  shell.openPath(SETTINGS_FILE);
}

/* ---------- バックエンド ---------- */

function startBackend(reset = false) {
  backend.start({
    server: path.join(RES, 'server.py'),
    distro: settings.distro,
    python: settings.python,
    interval: Number(settings.interval) || 1,
    reset,
  });
}

/** 設定ファイルを読み直して起動し直す (メニューの「バックエンドを再起動」と画面の「再試行」) */
function reloadBackend() {
  const prev = settings;
  settings = loadSettings();
  startBackend(settings.distro !== prev.distro);
}

function setDistro(name) {
  if (settings.distro === name) return;
  settings.distro = name;
  saveSettings();
  startBackend(true);
  buildMenu();
}

const send = (channel, value) => {
  if (win && !win.isDestroyed()) win.webContents.send(channel, value);
};
backend.on('status', st => send('aq:status', st));
backend.on('hello', info => send('aq:hello', info));
backend.on('snap', snap => send('aq:snap', snap));

// 画面の読み込み (再読み込みを含む) が終わったら、それまでの状態を渡し直す
ipcMain.on('aq:ready', e => {
  if (backend.status) e.sender.send('aq:status', backend.status);
  if (backend.hello) e.sender.send('aq:hello', backend.hello);
  if (backend.lastSnap) e.sender.send('aq:snap', backend.lastSnap);
});
ipcMain.on('aq:restart', reloadBackend);
ipcMain.handle('aq:proc', (_e, pid) => backend.request('proc', { pid: Number(pid) }));

/* ---------- メニュー ---------- */

function buildMenu() {
  const file = [
    { label: 'バックエンドを再起動', accelerator: 'CmdOrCtrl+Shift+R', click: reloadBackend },
    { label: '設定ファイルを開く', click: openSettings },
    { type: 'separator' },
    { role: 'quit', label: '終了' },
  ];
  if (IS_WIN) {
    const def = distros.find(d => d.isDefault)?.name;
    file.unshift({
      label: 'ディストリビューション',
      submenu: [
        { label: def ? `既定 (${def})` : '既定', type: 'radio', checked: !settings.distro, click: () => setDistro('') },
        { type: 'separator' },
        ...distros.map(d => ({ label: d.name, type: 'radio', checked: settings.distro === d.name, click: () => setDistro(d.name) })),
      ],
    }, { type: 'separator' });
  }
  Menu.setApplicationMenu(Menu.buildFromTemplate([
    { label: 'ファイル(&F)', submenu: file },
    {
      label: '表示(&V)',
      submenu: [
        { role: 'reload', label: '再読み込み' },
        { role: 'toggleDevTools', label: '開発者ツール' },
        { type: 'separator' },
        { role: 'resetZoom', label: '実際のサイズ' },
        { role: 'zoomIn', label: '拡大' },
        { role: 'zoomOut', label: '縮小' },
        { type: 'separator' },
        { role: 'togglefullscreen', label: '全画面表示' },
      ],
    },
  ]));
}

/* ---------- ウィンドウ ---------- */

function visibleBounds(b) {
  if (!b || !b.width || !b.height) return {};
  // 前回のモニターが外されているなどで画面外になるなら、位置は OS に任せる
  const onScreen = screen.getAllDisplays().some(({ workArea: a }) =>
    b.x < a.x + a.width && b.x + b.width > a.x && b.y < a.y + a.height && b.y + b.height > a.y);
  return onScreen ? b : { width: b.width, height: b.height };
}

function createWindow() {
  const area = screen.getPrimaryDisplay().workAreaSize;
  win = new BrowserWindow({
    width: Math.min(1600, area.width - 80),
    height: Math.min(940, area.height - 60),
    ...visibleBounds(settings.window),
    minWidth: 900,
    minHeight: 560,
    show: false,
    autoHideMenuBar: true,   // Alt でメニューを出す
    backgroundColor: nativeTheme.shouldUseDarkColors ? '#0d0d0d' : '#f9f9f7',
    icon: path.join(__dirname, 'icon.png'),
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      sandbox: true,
      nodeIntegration: false,
    },
  });
  win.once('ready-to-show', () => {
    if (settings.window?.maximized) win.maximize();
    win.show();
  });

  // 画面の外へ移動させない。リンクは既定のブラウザで開く
  win.webContents.on('will-navigate', e => e.preventDefault());
  win.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:\/\//.test(url)) shell.openExternal(url);
    return { action: 'deny' };
  });

  win.on('close', () => {
    settings.window = { ...win.getNormalBounds(), maximized: win.isMaximized() };
    saveSettings();
  });
  win.on('closed', () => { win = null; });

  win.loadFile(path.join(RES, 'static', 'index.html'));
}

/* ---------- 起動 ---------- */

if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.on('second-instance', () => {
    if (!win) return;
    if (win.isMinimized()) win.restore();
    win.focus();
  });

  if (IS_WIN) app.setAppUserModelId('io.github.yosuke1512.wsl-aquarium');

  app.whenReady().then(() => {
    startBackend();   // WSL の起動には数秒かかるので、ウィンドウより先に始める
    buildMenu();
    createWindow();
    listDistros().then(list => { distros = list; buildMenu(); });
  });

  app.on('window-all-closed', () => app.quit());
  app.on('will-quit', () => backend.stop());
}
