'use strict';

/* ============================================================
 *  WSL Aquarium — フロントエンド
 *  サーバーから毎秒届くスナップショット (SSE) を受け取り、
 *  CPU / GPU / メモリ / ディスク / NIC / プロセスのノードと、
 *  その間を流れるデータの線を描画する。
 * ============================================================ */

const W = 1600, H = 900;           // 図面の論理サイズ (表示時に拡大縮小)
const HIST = 120;                  // 履歴の保持点数
const BOUNDARY_X = 1178;           // WSL VM と Windows ホストの境界
const LAYOUT_KEY = 'wsl-topology-layout-v2';
const PREFS_KEY = 'wsl-topology-prefs-v1';
const SVGNS = 'http://www.w3.org/2000/svg';
const MB = 1024 * 1024;
const REDUCED_MOTION = matchMedia('(prefers-reduced-motion: reduce)').matches;

// server.py から開いたときは同じオリジン、GitHub Pages など https で開いたときは手元の server.py に繋ぐ。
// ?server=http://localhost:9000 で接続先を変え、?demo で常にデモデータを表示する
const PARAMS = new URLSearchParams(location.search);
const SERVER = (PARAMS.get('server') ?? (location.protocol === 'http:' ? '' : 'http://localhost:8765')).replace(/\/+$/, '');
// デスクトップ版 (desktop/preload.js) では、アプリが WSL の中で起動した server.py との橋渡しが用意される
const DESKTOP = window.aquarium ?? null;

/* ---------- ユーティリティ ---------- */

const $ = (sel, root = document) => root.querySelector(sel);
const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

function el(tag, cls, text) {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text != null) e.textContent = text;
  return e;
}

function svgEl(tag, attrs = {}) {
  const e = document.createElementNS(SVGNS, tag);
  for (const k in attrs) e.setAttribute(k, attrs[k]);
  return e;
}

function loadJSON(key, fallback) {
  try {
    const v = localStorage.getItem(key);
    return v ? JSON.parse(v) : fallback;
  } catch {
    return fallback;
  }
}

function saveJSON(key, value) {
  try {
    localStorage.setItem(key, JSON.stringify(value));
  } catch {
    /* 保存できない環境 (プライベートウィンドウ等) では無視 */
  }
}

const fmt = {
  pct(v) { return v == null ? '—' : `${v >= 9.95 ? v.toFixed(0) : v.toFixed(1)}%`; },
  bytes(v) {
    if (v == null) return '—';
    const units = ['B', 'KB', 'MB', 'GB', 'TB'];
    let i = 0;
    while (Math.abs(v) >= 1024 && i < units.length - 1) { v /= 1024; i++; }
    return `${i === 0 ? v.toFixed(0) : v.toFixed(v >= 100 ? 0 : 1)} ${units[i]}`;
  },
  rate(v) { return v == null ? '—' : `${fmt.bytes(v)}/s`; },
  count(v) {
    if (v == null) return '—';
    if (v >= 1e6) return `${(v / 1e6).toFixed(1)}M`;
    if (v >= 1e4) return `${(v / 1e3).toFixed(0)}k`;
    if (v >= 1e3) return `${(v / 1e3).toFixed(1)}k`;
    return v.toFixed(0);
  },
  num(v, unit = '', digits = 0) { return v == null ? '—' : `${v.toFixed(digits)}${unit}`; },
  dur(sec) {
    const d = Math.floor(sec / 86400), h = Math.floor(sec % 86400 / 3600), m = Math.floor(sec % 3600 / 60);
    return d ? `${d}日 ${h}時間` : h ? `${h}時間 ${m}分` : `${m}分`;
  },
  ago(sec) {
    if (sec < 0.5) return '現在';
    if (sec < 60) return `${Math.round(sec)}秒前`;
    return `${Math.floor(sec / 60)}分${Math.round(sec % 60)}秒前`;
  },
};

/* 流量 → 線の太さ・速さ。桁が大きく違う値を同じ線で表せるよう対数で正規化する */
const SCALE = {
  cpu: { floor: 1, full: 100 },
  bytes: { floor: 1024, full: 512 * MB },
  faults: { floor: 10, full: 2e5 },
};

function norm(v, sc) {
  if (!v || v <= 0) return 0;
  return clamp(Math.log10(1 + v / sc.floor) / Math.log10(1 + sc.full / sc.floor), 0, 1);
}

/* ---------- 設定・テーマ ---------- */

const prefs = Object.assign({ theme: 'system', procCount: 10, procSort: 'cpu', panel: true }, loadJSON(PREFS_KEY, {}));
const THEME_LABEL = { system: '自動', light: 'ライト', dark: 'ダーク' };

function applyTheme() {
  const root = document.documentElement;
  if (prefs.theme === 'system') delete root.dataset.theme;
  else root.dataset.theme = prefs.theme;
  $('#themeBtn').textContent = `テーマ: ${THEME_LABEL[prefs.theme]}`;
}

function applyPanel() {
  document.body.classList.toggle('no-panel', !prefs.panel);
  $('#panelBtn').textContent = prefs.panel ? '詳細を隠す' : '詳細を表示';
}

function isDark() {
  const t = document.documentElement.dataset.theme;
  return t ? t === 'dark' : matchMedia('(prefers-color-scheme: dark)').matches;
}

/* ---------- 履歴 ---------- */

const hist = new Map();

function rec(key, t, v) {
  let h = hist.get(key);
  if (!h) hist.set(key, (h = { t: [], v: [] }));
  h.t.push(t);
  h.v.push(v ?? null);
  if (h.t.length > HIST) { h.t.shift(); h.v.shift(); }
}

function interval() { return S.info?.interval || 1; }

function record(snap) {
  const t = snap.t, c = snap.cpu, m = snap.mem, g = snap.gpu;
  rec('cpu.total', t, c.total);
  rec('cpu.user', t, c.user);
  rec('cpu.system', t, c.system);
  rec('cpu.iowait', t, c.iowait);
  c.per.forEach((v, i) => rec(`core.${i}`, t, v));
  rec('mem.used', t, m.used);
  rec('mem.cache', t, m.cached);
  rec('mem.faults', t, m.faults);
  if (g.available) {
    rec('gpu.util', t, g.util);
    rec('gpu.memUtil', t, g.memUtil);
    rec('gpu.temp', t, g.temp);
    rec('gpu.power', t, g.power);
    rec('gpu.rx', t, g.rxMBs != null ? g.rxMBs * MB : null);
    rec('gpu.tx', t, g.txMBs != null ? g.txMBs * MB : null);
  }
  let dr = 0, dw = 0;
  for (const d of snap.disks) {
    rec(`disk.${d.name}.read`, t, d.read);
    rec(`disk.${d.name}.write`, t, d.write);
    rec(`disk.${d.name}.busy`, t, d.busy);
    dr += d.read;
    dw += d.write;
  }
  rec('vhdx.read', t, dr);
  rec('vhdx.write', t, dw);
  for (const n of snap.nics) {
    rec(`nic.${n.name}.rx`, t, n.rx);
    rec(`nic.${n.name}.tx`, t, n.tx);
  }
  const ema = new Map();
  for (const p of snap.procs) {
    rec(`proc.${p.pid}.cpu`, t, p.cpu);
    rec(`proc.${p.pid}.rss`, t, p.rss);
    const prev = S.ema.get(p.pid);
    ema.set(p.pid, prev == null ? p.cpu : prev * 0.6 + p.cpu * 0.4);
  }
  S.ema = ema;
  // しばらく上位に現れていないプロセスの履歴は捨てる
  const stale = t - HIST * interval() * 1.5;
  for (const [k, h] of hist) if (k.startsWith('proc.') && h.t[h.t.length - 1] < stale) hist.delete(k);
}

/* ---------- 状態 ---------- */

const S = {
  info: null,
  snap: null,
  pending: null,
  paused: false,
  scale: 1,
  nodes: new Map(),
  links: [],
  linkEls: new Map(),
  ema: new Map(),           // 並び替え用に平滑化した CPU% (毎秒の順位入れ替わりを抑える)
  selected: 'cpu',
  hoverNode: null,
  hoverLink: null,
  hoverCore: null,
  layout: loadJSON(LAYOUT_KEY, {}),
  dirty: true,
  demo: null,               // server.py に繋がらない間のデモデータ生成器 (demo.js)
  demoTimer: null,
};

const stage = $('#stage');
const wrap = $('#stageWrap');
const linkLayer = $('#linkLayer');
const labelsLayer = $('#labels');
const nodesLayer = $('#nodes');
const tooltip = $('#tooltip');

/* ---------- ノード ---------- */

const KIND_COLOR = {
  group: 'cpu', cpu: 'cpu', mem: 'mem', gpu: 'gpu', disk: 'disk', nic: 'net',
  vhdx: 'disk', hostnet: 'net', proc: 'cpu',
};

const barRow = (key, label) =>
  `<div class="row"><span class="rl">${label}</span><span class="bar"><i data-r="b-${key}"></i></span><span class="rv" data-r="v-${key}"></span></div>`;

const TEMPLATES = {
  group: `
    <div class="gh"><span class="grip" aria-hidden="true">⠿</span><span class="nt">プロセス</span><span class="ns" data-r="sub"></span></div>`,
  cpu: `
    <div class="nh"><span class="sw"></span><span class="nt">CPU</span><span class="nv" data-r="total">—</span></div>
    <div class="ns" data-r="model"></div>
    <div class="ns" data-r="meta"></div>
    <div class="cores" data-r="cores"></div>
    <div class="nf" data-r="foot1"></div>
    <div class="nf tight" data-r="foot2"></div>`,
  mem: `
    <div class="nh"><span class="sw"></span><span class="nt">メモリ</span><span data-r="status"></span><span class="nv" data-r="pct">—</span></div>
    <div class="ns" data-r="sum"></div>
    <div class="stack"><i class="seg used" data-r="used"></i><i class="seg cache" data-r="cache"></i><i class="seg free" data-r="free"></i></div>
    <div class="legend small"><span><i class="key used"></i>使用中</span><span><i class="key cache"></i>キャッシュ</span><span><i class="key free"></i>空き</span></div>
    <div class="row"><span class="rl">スワップ</span><span class="bar"><i data-r="swapbar"></i></span><span class="rv" data-r="swap"></span></div>
    <div class="nf" data-r="foot"></div>`,
  gpu: `
    <div class="nh"><span class="sw"></span><span class="nt">GPU</span><span data-r="status"></span><span class="nv" data-r="util">—</span></div>
    <div class="ns" data-r="name"></div>
    ${barRow('util', 'SM')}
    ${barRow('mem', 'メモリ帯域')}
    ${barRow('vram', 'VRAM')}
    ${barRow('enc', 'エンコード')}
    ${barRow('dec', 'デコード')}
    <div class="kv">
      <span>温度</span><b data-r="temp"></b>
      <span>電力</span><b data-r="power"></b>
      <span>クロック</span><b data-r="clk"></b>
      <span>PCIe</span><b data-r="pcie"></b>
    </div>`,
  disk: `
    <div class="nh"><span class="sw"></span><span class="nt" data-r="name"></span><span class="ns grow" data-r="label"></span><span class="nv sm" data-r="busy"></span></div>
    <div class="io"><span>読み <b data-r="r"></b></span><span>書き <b data-r="w"></b></span></div>
    <div class="bar thin"><i data-r="bbar"></i></div>`,
  nic: `
    <div class="nh"><span class="sw"></span><span class="nt" data-r="name"></span><span class="ns grow" data-r="addr"></span><span data-r="status"></span></div>
    <div class="io"><span>受信 <b data-r="rx"></b></span><span>送信 <b data-r="tx"></b></span></div>`,
  vhdx: `
    <div class="nh"><span class="sw"></span><span class="nt">仮想ディスク (VHDX)</span></div>
    <div class="ns">WSL のディスクは Windows 上の .vhdx ファイル</div>
    <div class="io"><span>読み <b data-r="r"></b></span><span>書き <b data-r="w"></b></span></div>`,
  hostnet: `
    <div class="nh"><span class="sw"></span><span class="nt">Windows ネットワーク</span></div>
    <div class="ns" data-r="sub"></div>
    <div class="io"><span>受信 <b data-r="rx"></b></span><span>送信 <b data-r="tx"></b></span></div>`,
  proc: `
    <div class="pr1"><span class="pn" data-r="name"></span><span class="badges" data-r="badges"></span><span class="pv" data-r="cpu"></span></div>
    <div class="pr2" data-r="meta"></div>
    <div class="bar pbar"><i data-r="bar"></i></div>`,
};

const DEFAULT_POS = {
  procs: { x: 36, y: 54 },
  cpu: { x: 440, y: 60 },
  mem: { x: 440, y: 560 },
  gpu: { x: 1236, y: 56 },
  vhdx: { x: 1236, y: 416 },
  hostnet: { x: 1236, y: 672 },
};

function defaultPos(n) {
  if (DEFAULT_POS[n.id]) return DEFAULT_POS[n.id];
  if (n.kind === 'disk') return { x: 890, y: 276 + n.idx * 80 };
  if (n.kind === 'nic') return { x: 890, y: 628 + n.idx * 80 };
  return { x: 0, y: 0 };
}

function place(n) {
  n.el.style.transform = `translate(${n.x.toFixed(1)}px, ${n.y.toFixed(1)}px)`;
}

function createNode(id, kind, idx = 0) {
  const n = { id, kind, idx, x: 0, y: 0, tx: 0, ty: 0, w: 0, h: 0, refs: {}, data: null };
  n.el = el('div', `node node-${kind} k-${KIND_COLOR[kind]}`);
  n.el.dataset.id = id;
  n.el.innerHTML = TEMPLATES[kind];
  n.el.querySelectorAll('[data-r]').forEach(e => { n.refs[e.dataset.r] = e; });
  if (kind !== 'proc') {
    const pos = S.layout[id] || defaultPos(n);
    n.x = n.tx = pos.x;
    n.y = n.ty = pos.y;
    place(n);
  }
  nodesLayer.append(n.el);
  bindNode(n);
  S.nodes.set(id, n);
  return n;
}

function removeNode(n) {
  S.nodes.delete(n.id);
  if (S.hoverNode === n.id) S.hoverNode = null;
  n.el.classList.add('gone');
  setTimeout(() => n.el.remove(), 320);
}

function procTarget(rank) {
  const g = S.nodes.get('procs');
  return { x: g.tx, y: g.ty + 34 + rank * 56 };
}

function retargetProcs() {
  for (const n of S.nodes.values()) {
    if (n.kind !== 'proc') continue;
    const p = procTarget(n.rank);
    n.tx = p.x;
    n.ty = p.y;
  }
}

function setStatus(slot, level, text) {
  if (!level) { slot.replaceChildren(); return; }
  const s = el('span', `status st-${level}`);
  s.append(el('span', 'ico', { good: '●', warn: '▲', crit: '✖' }[level]), document.createTextNode(text));
  slot.replaceChildren(s);
}

function sortedProcs() {
  const list = [...(S.snap?.procs || [])];
  if (prefs.procSort === 'mem') list.sort((a, b) => b.rss - a.rss);
  else list.sort((a, b) => (S.ema.get(b.pid) ?? b.cpu) - (S.ema.get(a.pid) ?? a.cpu) || b.rss - a.rss);
  return list;
}

function ensureNodes(snap) {
  const fixed = [['procs', 'group'], ['cpu', 'cpu'], ['mem', 'mem'], ['gpu', 'gpu'], ['vhdx', 'vhdx'], ['hostnet', 'hostnet']];
  for (const [id, kind] of fixed) if (!S.nodes.has(id)) createNode(id, kind);
  syncList(snap.disks.map(d => d.name), 'disk');
  syncList(snap.nics.map(n => n.name), 'nic');
}

function syncList(names, kind) {
  const want = new Set(names.map(nm => `${kind}:${nm}`));
  names.forEach((nm, i) => {
    const id = `${kind}:${nm}`;
    const n = S.nodes.get(id) || createNode(id, kind, i);
    n.idx = i;
  });
  for (const n of [...S.nodes.values()]) if (n.kind === kind && !want.has(n.id)) removeNode(n);
}

function updCpu(n, c) {
  const r = n.refs, info = S.info || {};
  r.total.textContent = fmt.pct(c.total);
  r.model.textContent = info.cpuModel || '';
  r.meta.textContent = [
    `${c.per.length} 論理コア`,
    c.freq ? `${(c.freq / 1000).toFixed(2)} GHz` : null,
    `ロード ${c.load.map(v => v.toFixed(2)).join(' ')}`,
  ].filter(Boolean).join(' · ');

  if (!n.coreRows || n.coreRows.length !== c.per.length) {
    n.coreRows = c.per.map((_, i) => {
      const row = el('div', 'core');
      row.innerHTML = `<span>C${i}</span><span class="bar"><i></i></span><b></b>`;
      row.addEventListener('pointerenter', () => { S.hoverCore = i; applyFocus(); });
      row.addEventListener('pointerleave', () => { S.hoverCore = null; applyFocus(); });
      return { el: row, bar: row.querySelector('i'), val: row.querySelector('b') };
    });
    r.cores.replaceChildren(...n.coreRows.map(x => x.el));
  }
  c.per.forEach((v, i) => {
    n.coreRows[i].bar.style.width = `${v}%`;
    n.coreRows[i].val.textContent = fmt.pct(v);
  });
  r.foot1.textContent = `ユーザー ${fmt.pct(c.user)} · システム ${fmt.pct(c.system)} · I/O 待ち ${fmt.pct(c.iowait)}`;
  r.foot2.textContent = `コンテキストスイッチ ${fmt.count(c.ctx)}/s · 割り込み ${fmt.count(c.intr)}/s`;
}

function updMem(n, m) {
  const r = n.refs, tot = m.total || 1;
  r.pct.textContent = fmt.pct(m.percent);
  r.sum.textContent = `${fmt.bytes(m.used)} / ${fmt.bytes(m.total)} 使用中 · 利用可能 ${fmt.bytes(m.available)}`;
  const free = Math.max(0, tot - m.used - m.cached);
  r.used.style.flexGrow = m.used / tot;
  r.cache.style.flexGrow = m.cached / tot;
  r.free.style.flexGrow = free / tot;
  r.swapbar.style.width = m.swapTotal ? `${m.swapUsed / m.swapTotal * 100}%` : '0%';
  r.swap.textContent = m.swapTotal ? `${fmt.bytes(m.swapUsed)} / ${fmt.bytes(m.swapTotal)}` : 'なし';
  r.foot.textContent = `ページフォルト ${fmt.count(m.faults)}/s · メジャー ${fmt.count(m.majFaults)}/s`;
  const level = m.percent >= 95 ? 'crit' : m.percent >= 85 ? 'warn' : null;
  setStatus(r.status, level, level === 'crit' ? '逼迫' : '高負荷');
}

function updGpu(n, g) {
  const r = n.refs;
  if (!g.available) {
    r.util.textContent = '—';
    r.name.textContent = g.pending ? 'GPU 情報を取得中…' : 'NVIDIA GPU を検出できません (nvidia-smi)';
    return;
  }
  r.util.textContent = fmt.pct(g.util);
  r.name.textContent = g.name;
  r.name.title = g.name;
  const vramPct = g.vramTotal ? g.vramUsed / g.vramTotal * 100 : null;
  const bars = { util: g.util, mem: g.memUtil, vram: vramPct, enc: g.enc, dec: g.dec };
  for (const [k, v] of Object.entries(bars)) r[`b-${k}`].style.width = `${v ?? 0}%`;
  r['v-util'].textContent = fmt.pct(g.util);
  r['v-mem'].textContent = fmt.pct(g.memUtil);
  r['v-vram'].textContent = g.vramTotal ? `${fmt.bytes(g.vramUsed * MB)} / ${fmt.bytes(g.vramTotal * MB)}` : '—';
  r['v-enc'].textContent = fmt.pct(g.enc);
  r['v-dec'].textContent = fmt.pct(g.dec);
  r.temp.textContent = fmt.num(g.temp, '°C');
  r.power.textContent = g.power == null ? '—' : g.powerLimit ? `${g.power.toFixed(0)} / ${g.powerLimit.toFixed(0)} W` : `${g.power.toFixed(0)} W`;
  r.clk.textContent = `${fmt.num(g.sclk)} / ${fmt.num(g.mclk, ' MHz')}`;
  r.pcie.textContent = `${g.pcie ? g.pcie + ' · ' : ''}↓${fmt.rate((g.rxMBs || 0) * MB)} ↑${fmt.rate((g.txMBs || 0) * MB)}`;
  const level = g.temp >= 90 ? 'crit' : g.temp >= 80 ? 'warn' : null;
  setStatus(r.status, level, '高温');
}

function updDisk(n, d) {
  const r = n.refs;
  r.name.textContent = d.name;
  r.label.textContent = d.label;
  n.el.title = [d.size ? `容量 ${fmt.bytes(d.size)}` : null, d.mounts?.length ? `マウント先:\n${d.mounts.join('\n')}` : d.label].filter(Boolean).join('\n');
  r.busy.textContent = `稼働 ${fmt.pct(d.busy)}`;
  r.r.textContent = fmt.rate(d.read);
  r.w.textContent = fmt.rate(d.write);
  r.bbar.style.width = `${d.busy}%`;
}

function updNic(n, nic) {
  const r = n.refs;
  r.name.textContent = nic.name;
  r.addr.textContent = nic.addr || '';
  r.rx.textContent = fmt.rate(nic.rx);
  r.tx.textContent = fmt.rate(nic.tx);
  setStatus(r.status, nic.up === false ? 'warn' : null, '停止');
}

function updProc(n, p) {
  const r = n.refs, info = S.info || {};
  r.name.textContent = p.name;
  n.el.title = p.cmd || p.name;
  r.cpu.textContent = fmt.pct(p.cpu);
  const io = (p.read || 0) + (p.write || 0);
  r.meta.textContent = [
    `PID ${p.pid}`,
    fmt.bytes(p.rss),
    `${p.threads ?? '?'} スレッド`,
    p.core != null ? `C${p.core}` : null,
    io > 0 ? `I/O ${fmt.rate(io)}` : null,
  ].filter(Boolean).join(' · ');
  r.bar.style.width = `${Math.min(100, p.cpu)}%`;
  const badges = [];
  if (p.pid === info.selfPid) badges.push('このモニター');
  if (p.gpuMem != null) badges.push('GPU');
  const key = badges.join('|');
  if (r.badges.dataset.key !== key) {
    r.badges.dataset.key = key;
    r.badges.replaceChildren(...badges.map(b => el('span', 'badge', b)));
  }
}

function updateNodes(snap) {
  const info = S.info || {};
  updCpu(S.nodes.get('cpu'), snap.cpu);
  updMem(S.nodes.get('mem'), snap.mem);
  updGpu(S.nodes.get('gpu'), snap.gpu);
  for (const d of snap.disks) updDisk(S.nodes.get(`disk:${d.name}`), d);
  for (const nic of snap.nics) updNic(S.nodes.get(`nic:${nic.name}`), nic);

  const vh = S.nodes.get('vhdx').refs;
  vh.r.textContent = fmt.rate(snap.disks.reduce((a, d) => a + d.read, 0));
  vh.w.textContent = fmt.rate(snap.disks.reduce((a, d) => a + d.write, 0));

  const hn = S.nodes.get('hostnet').refs;
  const up = snap.nics.find(x => x.name === info.uplink);
  hn.sub.textContent = [info.netMode ? `${info.netMode.toUpperCase()} モード` : null, info.gateway ? `ゲートウェイ ${info.gateway}` : null].filter(Boolean).join(' · ');
  hn.rx.textContent = fmt.rate(up?.rx);
  hn.tx.textContent = fmt.rate(up?.tx);

  let list = sortedProcs().slice(0, prefs.procCount);
  // プロセスにカーソルを当てている間は並びを固定する (目当てのカードが逃げないように)
  if (S.hoverNode?.startsWith('proc:')) {
    const byPid = new Map(snap.procs.map(p => [p.pid, p]));
    const held = [...S.nodes.values()]
      .filter(n => n.kind === 'proc' && n.data)
      .sort((x, y) => x.rank - y.rank)
      .map(n => byPid.get(n.data.pid))
      .filter(Boolean);
    if (held.length) list = held;
  }
  S.nodes.get('procs').refs.sub.textContent =
    `${prefs.procSort === 'mem' ? 'メモリ' : 'CPU'} 上位 ${list.length} / 全 ${snap.counts.procs}`;

  const keep = new Set();
  list.forEach((p, rank) => {
    const id = `proc:${p.pid}`;
    keep.add(id);
    let n = S.nodes.get(id);
    const pos = procTarget(rank);
    if (!n) {
      n = createNode(id, 'proc');
      n.x = pos.x;
      n.y = pos.y;
      place(n);
      n.el.classList.add('enter');
      requestAnimationFrame(() => requestAnimationFrame(() => n.el.classList.remove('enter')));
    }
    n.rank = rank;
    n.tx = pos.x;
    n.ty = pos.y;
    n.data = p;
    updProc(n, p);
  });
  for (const n of [...S.nodes.values()]) if (n.kind === 'proc' && !keep.has(n.id)) removeNode(n);
}

function measure() {
  for (const n of S.nodes.values()) {
    n.w = n.el.offsetWidth;
    n.h = n.el.offsetHeight;
    if (n.coreRows) n.coreY = n.coreRows.map(r => r.el.offsetTop + r.el.offsetHeight / 2);
  }
}

function nodeName(n) {
  if (!n) return '';
  switch (n.kind) {
    case 'proc': return `${n.data?.name ?? '?'} (PID ${n.data?.pid})`;
    case 'disk': return n.id.slice(5);
    case 'nic': return n.id.slice(4);
    case 'cpu': return 'CPU';
    case 'mem': return 'メモリ';
    case 'gpu': return 'GPU';
    case 'vhdx': return '仮想ディスク (VHDX)';
    case 'hostnet': return 'Windows ネットワーク';
    default: return n.id;
  }
}

/* ---------- ドラッグ・選択・ホバー ---------- */

function bindNode(n) {
  n.el.addEventListener('pointerenter', () => { S.hoverNode = n.id; applyFocus(); });
  n.el.addEventListener('pointerleave', () => {
    if (S.hoverNode === n.id) S.hoverNode = null;
    applyFocus();
  });
  n.el.addEventListener('pointerdown', ev => {
    if (ev.button !== 0) return;
    // プロセスはグループごと動かす
    const target = n.kind === 'proc' ? S.nodes.get('procs') : n;
    const start = { x: ev.clientX, y: ev.clientY, nx: target.x, ny: target.y };
    let moved = false;
    n.el.setPointerCapture(ev.pointerId);

    const move = e => {
      const dx = (e.clientX - start.x) / S.scale, dy = (e.clientY - start.y) / S.scale;
      if (!moved && Math.hypot(dx, dy) < 4) return;
      moved = true;
      target.dragging = true;
      n.el.classList.add('dragging');
      target.x = target.tx = clamp(start.nx + dx, 40 - target.w, W - 40);
      target.y = target.ty = clamp(start.ny + dy, 0, H - 30);
      place(target);
      if (target.id === 'procs') retargetProcs();
      S.dirty = true;
    };
    const up = () => {
      n.el.removeEventListener('pointermove', move);
      n.el.removeEventListener('pointerup', up);
      n.el.removeEventListener('pointercancel', up);
      n.el.classList.remove('dragging');
      target.dragging = false;
      if (moved) {
        S.layout[target.id] = { x: Math.round(target.x), y: Math.round(target.y) };
        saveJSON(LAYOUT_KEY, S.layout);
      } else {
        select(n.id);
      }
    };
    n.el.addEventListener('pointermove', move);
    n.el.addEventListener('pointerup', up);
    n.el.addEventListener('pointercancel', up);
  });
}

function select(id) {
  S.selected = id;
  if (!prefs.panel) {
    prefs.panel = true;
    saveJSON(PREFS_KEY, prefs);
    applyPanel();
  }
  for (const n of S.nodes.values()) n.el.classList.toggle('sel', n.id === id);
  updatePanel();
}

function applyFocus() {
  let nodesOn = null, linksOn = null;
  const cores = new Set();
  if (S.hoverCore != null) {
    nodesOn = new Set(['cpu']);
    linksOn = new Set();
    cores.add(S.hoverCore);
    for (const L of S.links) {
      if (L.core === S.hoverCore && L.b === 'cpu') { linksOn.add(L.id); nodesOn.add(L.a); }
    }
  } else if (S.hoverNode && S.hoverNode !== 'procs') {
    nodesOn = new Set([S.hoverNode]);
    linksOn = new Set();
    for (const L of S.links) {
      if (L.a === S.hoverNode || L.b === S.hoverNode) {
        linksOn.add(L.id);
        nodesOn.add(L.a);
        nodesOn.add(L.b);
        if (L.core != null) cores.add(L.core);
      }
    }
    if (S.hoverNode === 'cpu') cores.clear();
  } else if (S.hoverLink) {
    const L = S.links.find(l => l.id === S.hoverLink);
    if (L) {
      nodesOn = new Set([L.a, L.b]);
      linksOn = new Set([L.id]);
      if (L.core != null) cores.add(L.core);
    }
  }
  for (const n of S.nodes.values()) n.el.classList.toggle('dim', !!nodesOn && !nodesOn.has(n.id));
  for (const [id, e] of S.linkEls) {
    const on = !!linksOn && linksOn.has(id);
    e.g.classList.toggle('dim', !!linksOn && !on);
    e.g.classList.toggle('hl', on);
    e.label.classList.toggle('show', on && e.active);
  }
  const cpu = S.nodes.get('cpu');
  cpu?.coreRows?.forEach((r, i) => r.el.classList.toggle('hl', cores.has(i)));
}

/* ---------- リンク ---------- */

function buildLinks(snap) {
  const out = [];
  const info = S.info || {};
  const add = (id, a, b, kind, lanes, extra = {}) => {
    if (S.nodes.has(a) && S.nodes.has(b)) out.push({ id, a, b, kind, lanes, ...extra });
  };
  const rate = (v, dir, name, short) => ({ v, dir, name, short, sc: SCALE.bytes, f: fmt.rate });

  for (const n of S.nodes.values()) {
    if (n.kind !== 'proc' || !n.data) continue;
    const p = n.data;
    add(`p:${p.pid}`, n.id, 'cpu', 'cpu',
      [{ v: p.cpu, dir: 1, name: `CPU 使用率${p.core != null ? ` (最後に C${p.core} で実行)` : ''}`, short: 'CPU', sc: SCALE.cpu, f: fmt.pct }],
      { core: p.core });
    if (p.gpuMem != null && snap.gpu.available) {
      add(`pg:${p.pid}`, n.id, 'gpu', 'gpu',
        [{ v: snap.gpu.util || 0, dir: 1, name: 'GPU 使用率 (GPU 全体)', short: 'GPU', sc: SCALE.cpu, f: fmt.pct }]);
    }
  }

  const m = snap.mem;
  add('cpu-mem', 'cpu', 'mem', 'mem',
    [{ v: m.faults, dir: 1, name: 'ページフォルト', short: 'フォルト', sc: SCALE.faults, f: v => `${fmt.count(v)}/s` }]);

  const g = snap.gpu;
  if (g.available) {
    add('cpu-gpu', 'cpu', 'gpu', 'gpu', [
      rate((g.rxMBs || 0) * MB, 1, 'CPU → GPU (PCIe 受信)', '↓'),
      rate((g.txMBs || 0) * MB, -1, 'GPU → CPU (PCIe 送信)', '↑'),
    ], { via: 'GPU-PV · /dev/dxg' });
  }

  for (const d of snap.disks) {
    const lanes = [rate(d.write, 1, '書き込み', '書'), rate(d.read, -1, '読み込み', '読')];
    add(`cpu-d:${d.name}`, 'cpu', `disk:${d.name}`, 'disk', lanes);
    add(`d:${d.name}-vhdx`, `disk:${d.name}`, 'vhdx', 'disk', lanes, d.root ? { via: 'VHDX' } : {});
    if (d.swap) {
      add('mem-swap', 'mem', `disk:${d.name}`, 'mem',
        [rate(m.swapOut, 1, 'スワップアウト', 'out'), rate(m.swapIn, -1, 'スワップイン', 'in')]);
    }
  }

  for (const nic of snap.nics) {
    const lanes = [rate(nic.tx, 1, '送信', '送'), rate(nic.rx, -1, '受信', '受')];
    add(`cpu-n:${nic.name}`, 'cpu', `nic:${nic.name}`, 'net', lanes);
    if (nic.name === info.uplink) {
      add(`n:${nic.name}-host`, `nic:${nic.name}`, 'hostnet', 'net', lanes,
        { via: info.netMode === 'mirrored' ? 'ミラー モード' : 'Hyper-V 仮想スイッチ (NAT)' });
    }
  }
  return out;
}

function syncLinkEls() {
  const keep = new Set();
  for (const L of S.links) {
    keep.add(L.id);
    let e = S.linkEls.get(L.id);
    if (!e) {
      const g = svgEl('g', { class: `link k-${L.kind}` });
      const base = svgEl('path', { class: 'base' });
      const lanes = L.lanes.map(() => ({ el: svgEl('path', { class: 'lane' }), off: 0, speed: 0, dir: 1 }));
      const hit = svgEl('path', { class: 'hit' });
      g.append(base, ...lanes.map(l => l.el), hit);
      linkLayer.append(g);
      const label = el('div', 'link-label');
      labelsLayer.append(label);
      const via = L.via ? el('div', 'via-label', L.via) : null;
      if (via) labelsLayer.append(via);
      e = { g, base, hit, lanes, label, via, active: false };
      hit.addEventListener('pointerenter', ev => { S.hoverLink = L.id; applyFocus(); showLinkTip(ev, L.id); });
      hit.addEventListener('pointermove', ev => showLinkTip(ev, L.id));
      hit.addEventListener('pointerleave', () => {
        if (S.hoverLink === L.id) S.hoverLink = null;
        applyFocus();
        hideTip();
      });
      S.linkEls.set(L.id, e);
    }
    e.spec = L;
    let active = false;
    L.lanes.forEach((ln, i) => {
      const lane = e.lanes[i];
      const k = norm(ln.v, ln.sc);
      lane.speed = k ? 18 + 150 * k : 0;
      lane.dir = ln.dir;
      const w = 1.25 + 3 * k;
      lane.el.style.strokeWidth = w.toFixed(2);
      lane.el.style.strokeDasharray = `0 ${(10 + w * 2.2).toFixed(1)}`;
      lane.el.style.opacity = k ? (0.5 + 0.5 * k).toFixed(2) : '0';
      if (k) active = true;
    });
    e.active = active;
    e.g.classList.toggle('active', active);
    e.label.textContent = L.lanes.filter(ln => ln.v > 0).map(ln => `${ln.short} ${ln.f(ln.v)}`).join(' · ');
  }
  for (const [id, e] of S.linkEls) {
    if (keep.has(id)) continue;
    e.g.remove();
    e.label.remove();
    e.via?.remove();
    S.linkEls.delete(id);
    if (S.hoverLink === id) { S.hoverLink = null; hideTip(); }
  }
}

const NORMALS = { left: [-1, 0], right: [1, 0], top: [0, -1], bottom: [0, 1] };

function sidePoint(n, side, t) {
  switch (side) {
    case 'left': return [n.x, n.y + n.h * t];
    case 'right': return [n.x + n.w, n.y + n.h * t];
    case 'top': return [n.x + n.w * t, n.y];
    default: return [n.x + n.w * t, n.y + n.h];
  }
}

function bez(p0, p1, p2, p3, t) {
  const u = 1 - t;
  return [0, 1].map(i => u * u * u * p0[i] + 3 * u * u * t * p1[i] + 3 * u * t * t * p2[i] + t * t * t * p3[i]);
}

function crossT(p0, p1, p2, p3, x) {
  // 曲線が x = 境界 を横切る位置 (t) を粗く探す
  let prev = bez(p0, p1, p2, p3, 0)[0] - x;
  for (let i = 1; i <= 40; i++) {
    const t = i / 40, cur = bez(p0, p1, p2, p3, t)[0] - x;
    if ((prev <= 0) !== (cur <= 0)) return t - 0.0125;
    prev = cur;
  }
  return null;
}

function layoutLinks() {
  const groups = new Map();
  const geo = [];
  for (const L of S.links) {
    const A = S.nodes.get(L.a), B = S.nodes.get(L.b), e = S.linkEls.get(L.id);
    if (!A || !B || !e) continue;
    const ax = A.x + A.w / 2, ay = A.y + A.h / 2, bx = B.x + B.w / 2, by = B.y + B.h / 2;
    const dx = bx - ax, dy = by - ay;
    // 箱どうしの水平・垂直のすき間で、どの辺から線を出すかを決める
    const gapX = Math.max(B.x - (A.x + A.w), A.x - (B.x + B.w));
    const gapY = Math.max(B.y - (A.y + A.h), A.y - (B.y + B.h));
    const toCore = L.core != null && B.kind === 'cpu' && B.coreY;
    let sa, sb;
    if (toCore) {
      sb = 'left';
      sa = ax < B.x ? 'right' : 'left';
    } else if (gapX >= 24 || gapX >= gapY) {
      sa = dx > 0 ? 'right' : 'left';
      sb = dx > 0 ? 'left' : 'right';
    } else {
      sa = dy > 0 ? 'bottom' : 'top';
      sb = dy > 0 ? 'top' : 'bottom';
    }
    const g = { L, e, A, B, sa, sb, ta: 0.5, tb: 0.5, coreY: toCore ? B.coreY[L.core] : null };
    geo.push(g);
    const push = (node, side, other, end) => {
      const key = `${node.id}|${side}`;
      if (!groups.has(key)) groups.set(key, []);
      groups.get(key).push({ g, end, other, side });
    };
    push(A, sa, B, 'a');
    if (!toCore) push(B, sb, A, 'b');
  }

  // 同じ辺に複数の線が刺さるときは、相手の位置順に並べて間隔をあける
  for (const arr of groups.values()) {
    const horiz = arr[0].side === 'left' || arr[0].side === 'right';
    const key = o => horiz ? o.y + o.h / 2 : o.x + o.w / 2;
    arr.sort((p, q) => key(p.other) - key(q.other));
    arr.forEach((it, i) => {
      const t = arr.length === 1 ? 0.5 : 0.18 + 0.64 * i / (arr.length - 1);
      if (it.end === 'a') it.g.ta = t;
      else it.g.tb = t;
    });
  }

  for (const g of geo) {
    const p0 = sidePoint(g.A, g.sa, g.ta);
    const p3 = g.coreY != null ? [g.B.x, g.B.y + g.coreY] : sidePoint(g.B, g.sb, g.tb);
    const n0 = NORMALS[g.sa], n3 = NORMALS[g.sb];
    const c = clamp(Math.hypot(p3[0] - p0[0], p3[1] - p0[1]) * 0.45, 24, 240);
    const p1 = [p0[0] + n0[0] * c, p0[1] + n0[1] * c];
    const p2 = [p3[0] + n3[0] * c, p3[1] + n3[1] * c];
    const horiz = n0[0] !== 0;
    const path = o => {
      const ox = horiz ? 0 : o, oy = horiz ? o : 0;
      const pt = p => `${(p[0] + ox).toFixed(1)},${(p[1] + oy).toFixed(1)}`;
      return `M${pt(p0)} C${pt(p1)} ${pt(p2)} ${pt(p3)}`;
    };
    const d0 = path(0);
    g.e.base.setAttribute('d', d0);
    g.e.hit.setAttribute('d', d0);
    const nl = g.e.lanes.length;
    g.e.lanes.forEach((lane, i) => lane.el.setAttribute('d', path(nl > 1 ? (i - (nl - 1) / 2) * 4.5 : 0)));

    const mid = bez(p0, p1, p2, p3, 0.5);
    g.e.label.style.transform = `translate(${mid[0].toFixed(1)}px, ${mid[1].toFixed(1)}px) translate(-50%, -50%)`;
    if (g.e.via) {
      const t = crossT(p0, p1, p2, p3, BOUNDARY_X);
      g.e.via.classList.toggle('off', t == null);
      if (t != null) {
        const pt = bez(p0, p1, p2, p3, t);
        g.e.via.style.transform = `translate(${pt[0].toFixed(1)}px, ${(pt[1] - 8).toFixed(1)}px) translate(-50%, -100%)`;
      }
    }
  }
}

/* ---------- ツールチップ ---------- */

function showLinkTip(ev, id) {
  const e = S.linkEls.get(id);
  if (!e) return;
  const L = e.spec;
  const A = S.nodes.get(L.a), B = S.nodes.get(L.b);
  tooltip.replaceChildren(el('div', 'tt', `${nodeName(A)} ⇄ ${nodeName(B)}`));
  for (const ln of L.lanes) {
    const row = el('div', 'tr');
    row.append(el('span', '', ln.name), el('b', '', ln.f(ln.v)));
    tooltip.append(row);
  }
  if (L.via) tooltip.append(el('div', 'tnote', `経由: ${L.via}`));
  tooltip.style.display = 'block';
  const r = tooltip.getBoundingClientRect();
  const x = ev.clientX + 16 + r.width > innerWidth ? ev.clientX - 16 - r.width : ev.clientX + 16;
  const y = clamp(ev.clientY + 16, 8, innerHeight - r.height - 8);
  tooltip.style.transform = `translate(${x}px, ${y}px)`;
}

function hideTip() { tooltip.style.display = 'none'; }

/* ---------- 描画ループ ---------- */

let lastFrame = performance.now();

function frame(now) {
  const dt = Math.min(0.1, (now - lastFrame) / 1000);
  lastFrame = now;
  const k = 1 - Math.exp(-dt * 9);
  for (const n of S.nodes.values()) {
    if (n.dragging) continue;
    const ddx = n.tx - n.x, ddy = n.ty - n.y;
    if (Math.abs(ddx) < 0.1 && Math.abs(ddy) < 0.1) continue;
    n.x += ddx * k;
    n.y += ddy * k;
    place(n);
    S.dirty = true;
  }
  if (S.dirty) {
    layoutLinks();
    S.dirty = false;
  }
  if (!S.paused && !REDUCED_MOTION) {
    for (const e of S.linkEls.values()) {
      for (const lane of e.lanes) {
        if (!lane.speed) continue;
        lane.off = (lane.off - lane.dir * lane.speed * dt) % 10000;
        lane.el.style.strokeDashoffset = lane.off.toFixed(1);
      }
    }
  }
  requestAnimationFrame(frame);
}

function fit() {
  const r = wrap.getBoundingClientRect();
  const s = Math.min(r.width / W, (r.height - 8) / H);
  S.scale = s;
  // 横は中央寄せ、縦は上寄せ (余白は下に回す)
  stage.style.transform = `translate(${((r.width - W * s) / 2).toFixed(1)}px, 8px) scale(${s})`;
}

function drawRegions() {
  const g = $('#regions');
  const info = S.info || {};
  g.replaceChildren();
  g.append(
    svgEl('rect', { x: 16, y: 12, width: 1146, height: 876, rx: 18, class: 'region' }),
    svgEl('rect', { x: 1194, y: 12, width: 390, height: 876, rx: 18, class: 'region' }),
  );
  const label = (x, title, sub) => {
    const t = svgEl('text', { x, y: 38, class: 'region-label' });
    t.textContent = title;
    if (sub) {
      const s = svgEl('tspan', { class: 'region-sub', dx: 10 });
      s.textContent = sub;
      t.append(s);
    }
    g.append(t);
  };
  label(36, 'WSL2 仮想マシン', [info.distro, info.kernel && `Linux ${info.kernel}`].filter(Boolean).join(' · '));
  label(1214, 'Windows ホスト', '物理 GPU・ディスク・ネットワーク');
}

/* ---------- 詳細パネルのチャート ---------- */

const CW = 364, CH = 132, PL = 46, PR = 10, PT = 8, PB = 20;

function niceCeil(v) {
  if (v <= 0) return 1;
  const p = Math.pow(10, Math.floor(Math.log10(v)));
  const f = v / p;
  return (f <= 1 ? 1 : f <= 2 ? 2 : f <= 2.5 ? 2.5 : f <= 5 ? 5 : 10) * p;
}

function yMax(max, type) {
  if (type === 'temp') return Math.max(100, niceCeil(max));
  if (type === 'pct') return clamp(niceCeil(max * 1.1), 10, 100);
  if (type === 'pctx') return Math.max(10, niceCeil(max * 1.1));
  if (type === 'bytes') {
    const m = Math.max(max * 1.1, 1024);
    const u = Math.pow(1024, Math.floor(Math.log(m) / Math.log(1024)));
    return niceCeil(m / u) * u;
  }
  return Math.max(10, niceCeil(max * 1.1));
}

class Chart {
  constructor(parent, cfg) {
    this.cfg = cfg;
    this.hx = null;
    this.root = el('div', 'chart');
    const head = el('div', 'chart-head');
    head.append(el('span', 'chart-title', cfg.title));
    this.root.append(head);
    this.vals = [];
    if (cfg.keys.length > 1) {
      const legend = el('div', 'legend');
      cfg.keys.forEach(([, label], i) => {
        const item = el('span');
        item.append(el('i', `key s${i + 1}`), document.createTextNode(`${label} `));
        const b = el('b');
        item.append(b);
        legend.append(item);
        this.vals.push(b);
      });
      this.root.append(legend);
    } else {
      this.cur = el('span', 'chart-cur');
      head.append(this.cur);
    }
    this.svg = svgEl('svg', { viewBox: `0 0 ${CW} ${CH}`, class: 'chart-svg', role: 'img', 'aria-label': cfg.title });
    this.tip = el('div', 'chart-tip');
    const box = el('div', 'chart-box');
    box.append(this.svg, this.tip);
    this.root.append(box);
    parent.append(this.root);
    this.svg.addEventListener('pointermove', e => {
      const r = this.svg.getBoundingClientRect();
      this.hx = (e.clientX - r.left) * CW / r.width;
      this.draw();
    });
    this.svg.addEventListener('pointerleave', () => { this.hx = null; this.draw(); });
  }

  draw() {
    const { keys, fmt: f, type } = this.cfg;
    const data = keys.map(([k]) => hist.get(k));
    const ref = data.find(d => d && d.t.length);
    if (!ref) {
      this.svg.innerHTML = `<text class="tick" x="${CW / 2}" y="${CH / 2}" text-anchor="middle">データなし</text>`;
      return;
    }
    const tEnd = S.snap?.t ?? ref.t[ref.t.length - 1];
    const span = HIST * interval();
    const gap = interval() * 2.5;
    const x = t => PL + (1 - (tEnd - t) / span) * (CW - PL - PR);
    let max = 0;
    for (const d of data) if (d) for (const v of d.v) if (v != null && v > max) max = v;
    const ym = yMax(max, type);
    const y = v => PT + (1 - v / ym) * (CH - PT - PB);

    let out = '';
    for (const fr of [0, 0.5, 1]) {
      const yy = y(ym * fr).toFixed(1);
      out += `<line class="grid${fr === 0 ? ' axis' : ''}" x1="${PL}" x2="${CW - PR}" y1="${yy}" y2="${yy}"/>`;
      out += `<text class="tick" x="${PL - 6}" y="${(+yy + 3.5).toFixed(1)}" text-anchor="end">${esc(f(ym * fr))}</text>`;
    }
    out += `<text class="tick" x="${PL}" y="${CH - 4}">${span / 60}分前</text>`;
    out += `<text class="tick" x="${CW - PR}" y="${CH - 4}" text-anchor="end">現在</text>`;

    data.forEach((d, i) => {
      if (!d) return;
      let p = '', lastT = null;
      d.t.forEach((t, j) => {
        const v = d.v[j];
        if (v == null) { lastT = null; return; }
        const cmd = lastT == null || t - lastT > gap ? 'M' : 'L';
        p += `${cmd}${x(t).toFixed(1)},${y(v).toFixed(1)}`;
        lastT = t;
      });
      if (p) out += `<path class="ln s${i + 1}" d="${p}"/>`;
    });

    if (this.hx != null) {
      let best = 0, bd = Infinity;
      ref.t.forEach((t, j) => {
        const dd = Math.abs(x(t) - this.hx);
        if (dd < bd) { bd = dd; best = j; }
      });
      const tt = ref.t[best], xx = x(tt);
      out += `<line class="cross" x1="${xx.toFixed(1)}" x2="${xx.toFixed(1)}" y1="${PT}" y2="${CH - PB}"/>`;
      let tipHtml = `<div class="tt">${esc(fmt.ago(tEnd - tt))}</div>`;
      data.forEach((d, i) => {
        if (!d) return;
        const j = d.t.indexOf(tt);
        const v = j >= 0 ? d.v[j] : null;
        if (v != null) out += `<circle class="dot s${i + 1}" cx="${xx.toFixed(1)}" cy="${y(v).toFixed(1)}" r="4"/>`;
        tipHtml += `<div><i class="key s${i + 1}"></i>${esc(keys[i][1])}<b>${esc(f(v))}</b></div>`;
      });
      this.tip.innerHTML = tipHtml;
      this.tip.style.display = 'block';
      const leftPct = xx / CW * 100;
      if (leftPct > 55) { this.tip.style.left = ''; this.tip.style.right = `${100 - leftPct + 3}%`; }
      else { this.tip.style.right = ''; this.tip.style.left = `${leftPct + 3}%`; }
    } else {
      this.tip.style.display = 'none';
      // 端点だけに印を付ける (全点ラベルはしない)
      data.forEach((d, i) => {
        const v = d?.v[d.v.length - 1];
        if (v != null) out += `<circle class="dot s${i + 1}" cx="${x(d.t[d.t.length - 1]).toFixed(1)}" cy="${y(v).toFixed(1)}" r="3.5"/>`;
      });
    }
    this.svg.innerHTML = out;

    const last = data.map(d => (d ? d.v[d.v.length - 1] : null));
    this.vals.forEach((b, i) => { b.textContent = f(last[i]); });
    if (this.cur) this.cur.textContent = f(last[0]);
  }
}

/* コア別使用率のヒートマップ (単一色相の濃淡で大きさを表す) */
const RAMP = {
  light: [[0, '#f3f2ee'], [0.12, '#cde2fb'], [0.4, '#86b6ef'], [0.7, '#2a78d6'], [1, '#104281']],
  dark: [[0, '#222221'], [0.12, '#0d366b'], [0.4, '#1c5cab'], [0.7, '#3987e5'], [1, '#cde2fb']],
};

function hexRgb(h) { return [1, 3, 5].map(i => parseInt(h.slice(i, i + 2), 16)); }

function rampColor(t) {
  const stops = RAMP[isDark() ? 'dark' : 'light'];
  t = clamp(t, 0, 1);
  for (let i = 1; i < stops.length; i++) {
    if (t <= stops[i][0]) {
      const [t0, c0] = stops[i - 1], [t1, c1] = stops[i];
      const u = (t - t0) / (t1 - t0);
      const a = hexRgb(c0), b = hexRgb(c1);
      return `rgb(${a.map((v, k) => Math.round(v + (b[k] - v) * u)).join(',')})`;
    }
  }
  return stops[stops.length - 1][1];
}

class Heatmap {
  constructor(parent) {
    this.root = el('div', 'chart heat');
    const head = el('div', 'chart-head');
    head.append(el('span', 'chart-title', 'コア別使用率 (直近 2 分)'));
    this.root.append(head);
    this.canvas = el('canvas');
    this.tip = el('div', 'chart-tip');
    const box = el('div', 'chart-box');
    box.append(this.canvas, this.tip);
    this.root.append(box);
    const scale = el('div', 'heat-scale');
    this.grad = el('span', 'grad');
    scale.append(document.createTextNode('0%'), this.grad, document.createTextNode('100%'));
    this.root.append(scale);
    parent.append(this.root);
    this.hover = null;
    this.canvas.addEventListener('pointermove', e => {
      const r = this.canvas.getBoundingClientRect();
      this.hover = [(e.clientX - r.left) / r.width, (e.clientY - r.top) / r.height];
      this.draw();
    });
    this.canvas.addEventListener('pointerleave', () => { this.hover = null; this.draw(); });
  }

  draw() {
    const n = S.snap?.cpu.per.length || 0;
    if (!n) return;
    const rowH = 9, left = 30, cw = CW, chh = n * rowH;
    const dpr = devicePixelRatio || 1;
    if (this.canvas.width !== cw * dpr || this.canvas.height !== chh * dpr) {
      this.canvas.width = cw * dpr;
      this.canvas.height = chh * dpr;
    }
    const ctx = this.canvas.getContext('2d');
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, cw, chh);
    const styles = getComputedStyle(document.documentElement);
    const span = HIST * interval();
    const tEnd = S.snap.t;
    const colW = (cw - left) / HIST;
    ctx.font = '9px system-ui, sans-serif';
    ctx.textBaseline = 'middle';
    for (let i = 0; i < n; i++) {
      const h = hist.get(`core.${i}`);
      if (i % 4 === 0) {
        ctx.fillStyle = styles.getPropertyValue('--muted').trim();
        ctx.fillText(`C${i}`, 0, i * rowH + rowH / 2);
      }
      if (!h) continue;
      h.t.forEach((t, j) => {
        const xx = left + (1 - (tEnd - t) / span) * (cw - left) - colW;
        ctx.fillStyle = rampColor((h.v[j] ?? 0) / 100);
        ctx.fillRect(xx, i * rowH, colW + 0.5, rowH - 1);
      });
    }
    this.grad.style.background = `linear-gradient(90deg, ${[0, 0.12, 0.4, 0.7, 1].map(rampColor).join(', ')})`;

    if (this.hover) {
      const [fx, fy] = this.hover;
      const core = clamp(Math.floor(fy * n), 0, n - 1);
      const px = fx * cw;
      const h = hist.get(`core.${core}`);
      if (h && px >= left) {
        const t = tEnd - (1 - (px - left) / (cw - left)) * span;
        let best = 0, bd = Infinity;
        h.t.forEach((tt, j) => { const dd = Math.abs(tt - t); if (dd < bd) { bd = dd; best = j; } });
        ctx.strokeStyle = styles.getPropertyValue('--ink').trim();
        ctx.lineWidth = 1;
        ctx.strokeRect(left - 0.5, core * rowH - 0.5, cw - left, rowH);
        this.tip.innerHTML = `<div class="tt">${esc(fmt.ago(tEnd - h.t[best]))}</div>C${core}<b>${esc(fmt.pct(h.v[best]))}</b>`;
        this.tip.style.display = 'block';
        this.tip.style.top = `${((core + 1) / n * 100).toFixed(1)}%`;
        if (fx > 0.55) { this.tip.style.left = ''; this.tip.style.right = `${(100 - fx * 100 + 3).toFixed(1)}%`; }
        else { this.tip.style.right = ''; this.tip.style.left = `${(fx * 100 + 3).toFixed(1)}%`; }
        return;
      }
    }
    this.tip.style.display = 'none';
  }
}

/* ---------- 詳細パネル ---------- */

const P = { id: null, spec: null, charts: [], heat: null, stats: null, extra: null, detail: null, lastFetch: 0 };

function findDisk(name) { return S.snap?.disks.find(d => d.name === name); }
function findNic(name) { return S.snap?.nics.find(n => n.name === name); }
function findProc(pid) { return S.snap?.procs.find(p => p.pid === pid); }

function panelSpec(id) {
  const info = S.info || {};
  if (id === 'cpu') {
    return {
      color: 'cpu',
      title: () => 'CPU',
      sub: () => info.cpuModel,
      stats: () => {
        const c = S.snap.cpu;
        return [
          ['使用率 (全体)', fmt.pct(c.total)],
          ['論理コア', `${c.per.length}${info.physCores ? ` (物理 ${info.physCores})` : ''}`],
          ['ロードアベレージ', c.load.map(v => v.toFixed(2)).join(' / ')],
          ['コンテキストスイッチ', `${fmt.count(c.ctx)}/s`],
          ['割り込み', `${fmt.count(c.intr)}/s`],
          ['プロセス / スレッド', `${S.snap.counts.procs} / ${fmt.count(S.snap.counts.threads)}`],
        ];
      },
      charts: [{ title: 'CPU 使用率の内訳', keys: [['cpu.user', 'ユーザー'], ['cpu.system', 'システム'], ['cpu.iowait', 'I/O 待ち']], fmt: fmt.pct, type: 'pct' }],
      heat: true,
    };
  }
  if (id === 'mem') {
    return {
      color: 'mem',
      title: () => 'メモリ',
      sub: () => `WSL VM に割り当てられた ${fmt.bytes(S.snap.mem.total)}`,
      stats: () => {
        const m = S.snap.mem;
        return [
          ['使用中', `${fmt.bytes(m.used)} (${fmt.pct(m.percent)})`],
          ['利用可能', fmt.bytes(m.available)],
          ['キャッシュ / バッファ', fmt.bytes(m.cached)],
          ['スワップ', `${fmt.bytes(m.swapUsed)} / ${fmt.bytes(m.swapTotal)}`],
          ['ページフォルト', `${fmt.count(m.faults)}/s`],
          ['メジャーフォルト', `${fmt.count(m.majFaults)}/s`],
        ];
      },
      charts: [
        { title: 'メモリ使用量', keys: [['mem.used', '使用中'], ['mem.cache', 'キャッシュ']], fmt: fmt.bytes, type: 'bytes' },
        { title: 'ページフォルト (/s)', keys: [['mem.faults', 'ページフォルト']], fmt: v => fmt.count(v), type: 'num' },
      ],
    };
  }
  if (id === 'gpu') {
    return {
      color: 'gpu',
      title: () => 'GPU',
      sub: () => {
        const g = S.snap.gpu;
        return g.available ? `${g.name} · ドライバ ${g.driver ?? '—'}` : 'nvidia-smi で GPU を検出できません';
      },
      stats: () => {
        const g = S.snap.gpu;
        if (!g.available) return [];
        return [
          ['SM 使用率', fmt.pct(g.util)],
          ['VRAM', g.vramTotal ? `${fmt.bytes(g.vramUsed * MB)} / ${fmt.bytes(g.vramTotal * MB)}` : '—'],
          ['温度', fmt.num(g.temp, '°C')],
          ['電力', g.power == null ? '—' : `${g.power.toFixed(0)}${g.powerLimit ? ` / ${g.powerLimit.toFixed(0)}` : ''} W`],
          ['グラフィッククロック', fmt.num(g.sclk, ' MHz')],
          ['PCIe リンク', g.pcie ?? '—'],
        ];
      },
      charts: [
        { title: '使用率', keys: [['gpu.util', 'SM'], ['gpu.memUtil', 'メモリ帯域']], fmt: fmt.pct, type: 'pct' },
        { title: 'PCIe 転送量', keys: [['gpu.rx', 'CPU → GPU'], ['gpu.tx', 'GPU → CPU']], fmt: fmt.rate, type: 'bytes' },
        { title: '温度', keys: [['gpu.temp', '温度']], fmt: v => fmt.num(v, '°C'), type: 'temp' },
        { title: '消費電力', keys: [['gpu.power', '電力']], fmt: v => fmt.num(v, ' W'), type: 'num' },
      ],
      extra: box => {
        const apps = S.snap.gpu.apps || [];
        box.replaceChildren(el('div', 'sec-title', 'GPU を使っているプロセス'));
        if (!apps.length) {
          box.append(el('p', 'muted', 'なし (WSL ではドライバの制約でプロセス単位の GPU 情報が取れないことがあります)'));
          return;
        }
        const chips = el('div', 'chips');
        for (const a of apps) {
          const p = findProc(a.pid);
          const b = el('button', 'chip', `${p?.name ?? 'PID'} ${a.pid} · ${fmt.bytes((a.mem || 0) * MB)}`);
          b.type = 'button';
          b.addEventListener('click', () => select(`proc:${a.pid}`));
          chips.append(b);
        }
        box.append(chips);
      },
    };
  }
  if (id.startsWith('disk:')) {
    const name = id.slice(5);
    return {
      color: 'disk',
      title: () => `ディスク ${name}`,
      sub: () => { const d = findDisk(name); return d ? `${d.label}${d.size ? ` · ${fmt.bytes(d.size)}` : ''}` : '取り外されました'; },
      stats: () => {
        const d = findDisk(name);
        if (!d) return [];
        return [
          ['読み込み', fmt.rate(d.read)], ['書き込み', fmt.rate(d.write)],
          ['読み込み IOPS', fmt.count(d.riops)], ['書き込み IOPS', fmt.count(d.wiops)],
          ['稼働率', fmt.pct(d.busy)], ['種類', d.swap ? 'スワップ' : d.root ? 'ルート ファイルシステム' : 'ディスク'],
        ];
      },
      charts: [
        { title: 'スループット', keys: [[`disk.${name}.read`, '読み込み'], [`disk.${name}.write`, '書き込み']], fmt: fmt.rate, type: 'bytes' },
        { title: '稼働率', keys: [[`disk.${name}.busy`, '稼働率']], fmt: fmt.pct, type: 'pct' },
      ],
      extra: box => {
        const d = findDisk(name);
        box.replaceChildren(el('div', 'sec-title', 'マウント先'));
        if (!d?.mounts?.length) { box.append(el('p', 'muted', d?.swap ? 'スワップ領域として使用中' : 'マウントされていません')); return; }
        for (const mp of d.mounts) box.append(el('div', 'mono', mp));
      },
    };
  }
  if (id.startsWith('nic:')) {
    const name = id.slice(4);
    return {
      color: 'net',
      title: () => `ネットワーク ${name}`,
      sub: () => { const n = findNic(name); return n ? [n.addr, n.up === false ? '停止中' : 'リンクアップ', n.speed ? `${n.speed} Mbps` : null].filter(Boolean).join(' · ') : '消えました'; },
      stats: () => {
        const n = findNic(name);
        if (!n) return [];
        return [['受信', fmt.rate(n.rx)], ['送信', fmt.rate(n.tx)], ['受信パケット', `${fmt.count(n.rxPkts)}/s`], ['送信パケット', `${fmt.count(n.txPkts)}/s`]];
      },
      charts: [{ title: '転送量', keys: [[`nic.${name}.rx`, '受信'], [`nic.${name}.tx`, '送信']], fmt: fmt.rate, type: 'bytes' }],
    };
  }
  if (id === 'vhdx') {
    return {
      color: 'disk',
      title: () => '仮想ディスク (VHDX)',
      sub: () => 'WSL のブロックデバイスは Windows 上の .vhdx ファイルとして保存されています',
      stats: () => {
        const ds = S.snap.disks;
        return [['読み込み (合計)', fmt.rate(ds.reduce((a, d) => a + d.read, 0))], ['書き込み (合計)', fmt.rate(ds.reduce((a, d) => a + d.write, 0))]];
      },
      charts: [{ title: 'すべてのディスクの合計', keys: [['vhdx.read', '読み込み'], ['vhdx.write', '書き込み']], fmt: fmt.rate, type: 'bytes' }],
    };
  }
  if (id === 'hostnet') {
    const up = info.uplink;
    return {
      color: 'net',
      title: () => 'Windows ネットワーク',
      sub: () => `WSL の ${up ?? '?'} は Windows 側の仮想スイッチを通って外に出ます`,
      stats: () => [
        ['ネットワーク モード', info.netMode || '—'],
        ['ゲートウェイ', info.gateway || '—'],
        ['WSL 側 IP', findNic(up)?.addr || '—'],
        ['WSL バージョン', info.wsl || '—'],
      ],
      charts: up ? [{ title: `${up} の転送量`, keys: [[`nic.${up}.rx`, '受信'], [`nic.${up}.tx`, '送信']], fmt: fmt.rate, type: 'bytes' }] : [],
    };
  }
  if (id === 'procs') {
    return {
      color: 'cpu',
      title: () => 'プロセス一覧',
      sub: () => `全 ${S.snap.counts.procs} プロセス · ${fmt.count(S.snap.counts.threads)} スレッド (100% = 1 コア分)`,
      stats: () => [],
      charts: [],
      extra: renderProcTable,
    };
  }
  if (id.startsWith('proc:')) {
    const pid = Number(id.slice(5));
    return {
      color: 'cpu',
      title: () => findProc(pid)?.name ?? P.detail?.name ?? `PID ${pid}`,
      sub: () => { const p = findProc(pid); return `PID ${pid}${p?.user ? ` · ${p.user}` : ''}`; },
      stats: () => {
        const p = findProc(pid);
        if (!p) return [['状態', P.detail?.gone ? '終了' : '上位 60 件の外']];
        return [
          ['CPU (100% = 1 コア)', fmt.pct(p.cpu)],
          ['メモリ (RSS)', `${fmt.bytes(p.rss)} (${fmt.pct(p.mem)})`],
          ['スレッド', String(p.threads ?? '—')],
          ['最後に実行したコア', p.core != null ? `C${p.core}` : '—'],
          ['ディスク読み込み', fmt.rate(p.read)],
          ['ディスク書き込み', fmt.rate(p.write)],
        ];
      },
      charts: [
        { title: 'CPU 使用率', keys: [[`proc.${pid}.cpu`, 'CPU']], fmt: fmt.pct, type: 'pctx' },
        { title: 'メモリ (RSS)', keys: [[`proc.${pid}.rss`, 'RSS']], fmt: fmt.bytes, type: 'bytes' },
      ],
      extra: box => renderProcDetail(box, pid),
    };
  }
  return { color: 'cpu', title: () => id, sub: () => '', stats: () => [], charts: [] };
}

function buildPanel() {
  const panel = $('#panel');
  P.id = S.selected;
  P.spec = panelSpec(P.id);
  P.charts = [];
  P.heat = null;
  P.detail = null;
  P.lastFetch = 0;
  panel.replaceChildren();

  const head = el('div', `ph k-${P.spec.color}`);
  const titles = el('div');
  P.title = el('h2');
  P.sub = el('div', 'psub');
  titles.append(P.title, P.sub);
  head.append(el('span', 'sw'), titles);
  panel.append(head);

  P.stats = el('dl', 'stats');
  panel.append(P.stats);
  for (const cfg of P.spec.charts) P.charts.push(new Chart(panel, cfg));
  if (P.spec.heat) P.heat = new Heatmap(panel);
  P.extra = el('div');
  panel.append(P.extra);

  const hint = el('p', 'hint');
  hint.innerHTML = 'ノードはドラッグで移動、クリックで詳細表示。線にカーソルを当てると流量、CPU のコア行に当てるとそのコアで動いたプロセスが分かります。<kbd>Space</kbd> で一時停止。';
  panel.append(hint);
}

function updatePanel() {
  if (!S.snap) return;
  if (P.id !== S.selected) buildPanel();
  P.title.textContent = P.spec.title();
  P.sub.textContent = P.spec.sub() ?? '';
  P.stats.replaceChildren(...P.spec.stats().map(([k, v]) => {
    const d = el('div');
    d.append(el('dt', '', k), el('dd', '', v));
    return d;
  }));
  for (const c of P.charts) c.draw();
  P.heat?.draw();
  P.spec.extra?.(P.extra);
}

function renderProcTable(box) {
  const table = el('table', 'ptable');
  table.innerHTML = '<thead><tr><th>プロセス</th><th class="num">PID</th><th class="num">CPU</th><th class="num">メモリ</th></tr></thead>';
  const tbody = el('tbody');
  for (const p of sortedProcs().slice(0, 40)) {
    const tr = el('tr');
    tr.title = p.cmd || p.name;
    if (S.nodes.has(`proc:${p.pid}`)) tr.classList.add('vis');
    tr.append(el('td', 'pname', p.name), el('td', 'num', String(p.pid)), el('td', 'num', fmt.pct(p.cpu)), el('td', 'num', fmt.bytes(p.rss)));
    tr.addEventListener('click', () => select(`proc:${p.pid}`));
    tbody.append(tr);
  }
  table.append(tbody);
  box.replaceChildren(el('div', 'sec-title', `${prefs.procSort === 'mem' ? 'メモリ' : 'CPU'} 順 (行をクリックで詳細、左線 = 図に表示中)`), table);
}

function renderProcDetail(box, pid) {
  if (Date.now() - P.lastFetch > 3000) {
    P.lastFetch = Date.now();
    const id = `proc:${pid}`;
    const req = S.demo
      ? Promise.resolve(S.demo.detail(pid)).then(d => d ?? Promise.reject(new Error('404')))
      : DESKTOP
        ? DESKTOP.procDetail(pid)
        : fetch(`${SERVER}/api/proc?pid=${pid}`).then(r => (r.ok ? r.json() : Promise.reject(new Error(String(r.status)))));
    req
      .then(d => { if (P.id === id) { P.detail = d; drawProcDetail(box); } })
      .catch(() => { if (P.id === id) { P.detail = { gone: true }; drawProcDetail(box); } });
  }
  if (!box.childElementCount) drawProcDetail(box);
}

function drawProcDetail(box) {
  const d = P.detail;
  const title = el('div', 'sec-title', 'プロセス詳細');
  if (!d) { box.replaceChildren(title, el('p', 'muted', '読み込み中…')); return; }
  if (d.gone) { box.replaceChildren(title, el('p', 'muted', 'このプロセスは終了しました。')); return; }
  const rows = [
    ['コマンド', d.cmdline?.length ? d.cmdline.join(' ') : null, 'mono'],
    ['実行ファイル', d.exe, 'mono'],
    ['作業ディレクトリ', d.cwd, 'mono'],
    ['ユーザー', d.user],
    ['状態', d.status],
    ['起動', d.created ? new Date(d.created * 1000).toLocaleString('ja-JP') : null],
    ['nice', d.nice],
    ['ファイル記述子', d.fds],
    ['ネットワーク接続', d.conns],
    ['CPU 時間', d.cpuUser != null ? `ユーザー ${d.cpuUser.toFixed(1)} 秒 · システム ${d.cpuSystem.toFixed(1)} 秒` : null],
    ['コンテキストスイッチ', d.ctxVol != null ? `自発 ${fmt.count(d.ctxVol)} · 強制 ${fmt.count(d.ctxInvol)}` : null],
    ['I/O 累計', d.ioRead != null ? `読み ${fmt.bytes(d.ioRead)} · 書き ${fmt.bytes(d.ioWrite)}` : null],
    ['仮想メモリ', d.vms != null ? fmt.bytes(d.vms) : null],
  ];
  const dl = el('dl', 'detail');
  for (const [k, v, cls] of rows) {
    dl.append(el('dt', '', k), el('dd', v == null || v === '' ? 'muted' : cls || '', v == null || v === '' ? '— (権限なし / なし)' : String(v)));
  }
  const procChip = (cpid, name) => {
    const b = el('button', 'chip', `${name ?? '?'} ${cpid}`);
    b.type = 'button';
    b.addEventListener('click', () => select(`proc:${cpid}`));
    return b;
  };
  dl.append(el('dt', '', '親プロセス'));
  const parent = el('dd');
  if (d.ppid) parent.append(procChip(d.ppid, d.parent));
  else parent.append(el('span', 'muted', '—'));
  dl.append(parent);
  dl.append(el('dt', '', `子プロセス (${d.childCount ?? 0})`));
  const kids = el('dd', 'chips');
  if (d.children?.length) kids.append(...d.children.map(c => procChip(c.pid, c.name)));
  else kids.append(el('span', 'muted', 'なし'));
  dl.append(kids);
  if (d.connList?.length) {
    dl.append(el('dt', '', '接続 (先頭 8 件)'));
    const dd = el('dd', 'mono');
    dd.textContent = d.connList.map(c => `${c.l} → ${c.r || '*'} ${c.s}`).join('\n');
    dd.style.whiteSpace = 'pre-wrap';
    dl.append(dd);
  }
  box.replaceChildren(title, dl);
}

/* ---------- ヘッダー・接続 ---------- */

const LIVE_TEXT = {
  wait: '接続中…', live: 'ライブ', demo: 'デモ', paused: '一時停止中', down: '切断 — 再接続を試みています',
  start: 'WSL を起動中…', error: '起動できません',
};

function setLive(state) {
  $('#live').dataset.state = state;
  $('#liveText').textContent = LIVE_TEXT[state];
}

function runState() { return S.paused ? 'paused' : S.demo ? 'demo' : 'live'; }

function updateHeader(snap) {
  const i = S.info || {};
  $('#hostinfo').textContent = S.demo
    ? '架空のマシンのデータです · 手元で server.py を起動すると実データに切り替わります'
    : [i.hostname, i.wsl ? `WSL ${i.wsl}` : null, `起動から ${fmt.dur(snap.uptime)}`].filter(Boolean).join(' · ');
}

function apply(snap, fresh = true) {
  S.snap = snap;
  if (fresh) record(snap);
  ensureNodes(snap);
  updateNodes(snap);
  measure();
  S.links = buildLinks(snap);
  syncLinkEls();
  applyFocus();
  for (const n of S.nodes.values()) n.el.classList.toggle('sel', n.id === S.selected);
  updatePanel();
  updateHeader(snap);
  $('#waiting').classList.add('hidden');
  S.dirty = true;
}

function receive(snap) {
  if (S.paused) { S.pending = snap; return; }
  apply(snap);
}

/* データ源を切り替えるときは、前のデータ源の履歴と選択を捨てる */
function resetData() {
  hist.clear();
  S.ema.clear();
  S.snap = S.pending = null;
  if (/^(proc|disk|nic):/.test(S.selected)) S.selected = 'cpu';
  P.id = null;
}

function startDemo() {
  if (S.demo) return;
  resetData();
  S.demo = createDemo();
  S.info = S.demo.info;
  drawRegions();
  // チャートが空にならないよう、直近の履歴を先に作っておく
  const now = Date.now() / 1000;
  for (let i = HIST - 1; i > 0; i--) record(S.demo.next(now - i * interval()));
  receive(S.demo.next(now));
  S.demoTimer = setInterval(() => receive(S.demo.next()), interval() * 1000);
  setLive(runState());
}

function stopDemo() {
  clearInterval(S.demoTimer);
  S.demo = null;
  resetData();
}

let retryMs = 3000;

function connect() {
  const es = new EventSource(`${SERVER}/events`);
  let ok = false;
  // 接続を待たせずにデモを始め、後からサーバーが見つかれば実データに切り替える
  const fallback = setTimeout(startDemo, 1500);
  es.addEventListener('hello', e => {
    ok = true;
    retryMs = 3000;
    clearTimeout(fallback);
    if (S.demo) stopDemo();
    S.info = JSON.parse(e.data);
    drawRegions();
    setLive(runState());
  });
  es.onmessage = e => receive(JSON.parse(e.data));
  es.onerror = () => {
    if (ok) { setLive('down'); return; }   // 一度繋がった後の切断は EventSource が自動で再接続する
    es.close();
    clearTimeout(fallback);
    startDemo();
    setTimeout(connect, retryMs);
    retryMs = Math.min(retryMs * 2, 60000);
  };
}

/* デスクトップ版: アプリが起動した server.py から IPC でデータが届く。起動の進み具合やエラーも知らせてくる */
function connectDesktop() {
  showWaiting('WSL の中で server.py を起動しています…');
  DESKTOP.onStatus(desktopStatus);
  DESKTOP.onHello(info => {
    S.info = info;
    drawRegions();
    setLive(runState());
  });
  DESKTOP.onSnapshot(receive);
  DESKTOP.ready();
}

function desktopStatus(st) {
  if (st.reset) resetData();   // ディストリビューションを切り替えた
  if (st.state === 'live') return;   // 表示は hello と最初のスナップショットで切り替わる
  setLive(st.state === 'starting' ? 'start' : st.state);
  if (st.state === 'error') showDesktopError(st);
  else if (!S.snap || st.reset) showWaiting(st.state === 'down' ? st.message : 'WSL の中で server.py を起動しています…');
}

function showWaiting(...content) {
  const box = $('#waiting');
  box.replaceChildren(...content);
  box.classList.add('over');
  box.classList.remove('hidden');
}

function showDesktopError(st) {
  const box = el('div', 'wait-box');
  const retry = el('button', 'btn', '再試行');
  retry.type = 'button';
  retry.addEventListener('click', () => DESKTOP.restart());
  box.append(el('h2', null, 'WSL のバックエンドを起動できませんでした'), el('p', null, st.message));
  if (st.detail) box.append(el('pre', 'mono', st.detail));
  box.append(retry, el('p', 'muted', 'ディストリビューションの切り替えと設定ファイルは、Alt キーで出るメニューの「ファイル」にあります。'));
  showWaiting(box);
  retry.focus();
}

function togglePause() {
  S.paused = !S.paused;
  $('#pauseBtn').textContent = S.paused ? '▶ 再開' : '⏸ 一時停止';
  setLive(runState());
  if (!S.paused && S.pending) { apply(S.pending); S.pending = null; }
}

/* ---------- 初期化 ---------- */

function init() {
  applyTheme();
  applyPanel();
  $('#procCount').value = String(prefs.procCount);
  $('#procSort').value = prefs.procSort;

  $('#pauseBtn').addEventListener('click', togglePause);
  $('#panelBtn').addEventListener('click', () => {
    prefs.panel = !prefs.panel;
    saveJSON(PREFS_KEY, prefs);
    applyPanel();
  });
  $('#themeBtn').addEventListener('click', () => {
    const order = ['system', 'light', 'dark'];
    prefs.theme = order[(order.indexOf(prefs.theme) + 1) % order.length];
    saveJSON(PREFS_KEY, prefs);
    applyTheme();
    P.heat?.draw();
  });
  $('#procCount').addEventListener('change', e => {
    prefs.procCount = Number(e.target.value);
    saveJSON(PREFS_KEY, prefs);
    if (S.snap) apply(S.snap, false);
  });
  $('#procSort').addEventListener('change', e => {
    prefs.procSort = e.target.value;
    saveJSON(PREFS_KEY, prefs);
    if (S.snap) apply(S.snap, false);
  });
  $('#resetBtn').addEventListener('click', () => {
    S.layout = {};
    saveJSON(LAYOUT_KEY, S.layout);
    for (const n of S.nodes.values()) {
      if (n.kind === 'proc') continue;
      const p = defaultPos(n);
      n.tx = p.x;
      n.ty = p.y;
    }
    retargetProcs();
  });
  document.addEventListener('keydown', e => {
    if (e.code === 'Space' && !['SELECT', 'INPUT', 'BUTTON', 'TEXTAREA'].includes(document.activeElement?.tagName)) {
      e.preventDefault();
      togglePause();
    }
  });
  matchMedia('(prefers-color-scheme: dark)').addEventListener('change', () => P.heat?.draw());

  new ResizeObserver(fit).observe(wrap);
  fit();
  drawRegions();
  requestAnimationFrame(frame);
  if (PARAMS.has('demo')) startDemo();
  else if (DESKTOP) connectDesktop();
  else connect();
}

init();
