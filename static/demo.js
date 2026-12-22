'use strict';

/* ============================================================
 *  WSL Live Topology — デモデータ
 *  server.py に繋がらないとき (GitHub Pages で開いたときなど) に使う。
 *  架空の WSL マシンの状態を、server.py と同じ形式のスナップショットとして作る。
 * ============================================================ */

function createDemo() {
  const MB = 1024 * 1024, GB = 1024 * MB;
  const CORES = 16;
  const MEM_TOTAL = 31.2 * GB;
  const T0 = Date.now() / 1000 - 180;      // 履歴を先に埋められるよう、少し前から動いていたことにする
  const BOOT = T0 - 2.6 * 3600;
  const ADDR = '172.29.85.214';
  const VSC = '/home/dev/.vscode-server/bin/f1e16e1e6214d7c44d078b1f0607b2388f29d729';

  const info = {
    hostname: 'demo',
    distro: 'Ubuntu 24.04.1 LTS',
    kernel: '6.6.87.2-microsoft-standard-WSL2',
    cpuModel: 'AMD Ryzen 7 7700 8-Core Processor',
    cores: CORES,
    physCores: 8,
    wsl: '2.6.1.0',
    netMode: 'nat',
    uplink: 'eth0',
    gateway: '172.29.80.1',
    selfPid: 2201,
    interval: 1,
  };

  const rnd = (a, b) => a + Math.random() * (b - a);
  const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));
  const r1 = v => Math.round(v * 10) / 10;
  const val = (x, t, a) => (typeof x === 'function' ? x(t, a) : x);
  const wave = (t, period) => 0.5 + 0.5 * Math.sin(t / period * 2 * Math.PI);
  // period 秒ごとに先頭 duty の割合だけ 1 になる (前後 1.5 秒かけて立ち上がり・下がる)
  const burst = (t, period, duty, offset) => {
    const x = (t + offset) % period, on = period * duty;
    return x < on ? clamp(Math.min(x, on - x) / 1.5, 0, 1) : 0;
  };
  const nth = (t, period, offset) => Math.floor((t + offset) / period);

  // 周期的に起きる出来事 (0〜1): ビルド・学習データの読み込み・ローカル LLM の推論・git fetch・ファイル保存・DB のチェックポイント
  const activity = t => ({
    build: burst(t, 55, 0.32, 48),
    load: burst(t, 6, 0.5, 0),
    llm: burst(t, 70, 0.22, 40),
    fetch: burst(t, 80, 0.1, 40),
    save: burst(t, 14, 0.2, 5),
    db: burst(t, 30, 0.12, 9),
  });

  const buildPid = t => 4100 + nth(t, 55, 48) * 37;
  const listen = addr => [addr, '', 'LISTEN'];
  const TRAIN = 'python3 train.py --epochs 40 --batch-size 64';

  // cpu は 100% = 1 コア、io は [読み, 書き] バイト/秒。関数の値は時刻 t と出来事 a から決まる
  const PROCS = [
    { pid: 1, ppid: 0, name: 'systemd', user: 'root', cmd: '/sbin/init', threads: 1, rss: 13 * MB, cpu: () => rnd(0, 0.3) },
    { pid: 61, ppid: 1, name: 'systemd-journal', user: 'root', cmd: '/usr/lib/systemd/systemd-journald', threads: 1, rss: 21 * MB, cpu: () => rnd(0, 0.4) },
    { pid: 204, ppid: 1, name: 'cron', user: 'root', cmd: '/usr/sbin/cron -f -P', threads: 1, rss: 2.8 * MB, cpu: () => 0 },
    { pid: 233, ppid: 1, name: 'sshd', user: 'root', cmd: 'sshd: /usr/sbin/sshd -D [listener] 0 of 10-100 startups', threads: 1, rss: 8.4 * MB, cpu: () => 0 },
    { pid: 298, ppid: 1, name: 'containerd', user: 'root', cmd: '/usr/bin/containerd', threads: 18, rss: 54 * MB, cpu: () => rnd(0.2, 1.1) },
    { pid: 331, ppid: 1, name: 'dockerd', user: 'root', cmd: '/usr/bin/dockerd -H fd:// --containerd=/run/containerd/containerd.sock', threads: 26, rss: 98 * MB, cpu: () => rnd(0.4, 2.2) },
    { pid: 812, ppid: 298, name: 'postgres', user: '999', cmd: 'postgres', threads: 1, rss: 212 * MB,
      cpu: (t, a) => rnd(0.5, 3) + 14 * a.db, io: (t, a) => [rnd(0, 0.2) * MB, (rnd(0.05, 0.4) + 22 * a.db) * MB] },
    { pid: 845, ppid: 298, name: 'redis-server', user: '999', cmd: 'redis-server *:6379', threads: 6, rss: 15 * MB, cpu: () => rnd(0.3, 1.4) },
    { pid: 1402, ppid: 1, name: 'node', user: 'dev', cmd: `${VSC}/node ${VSC}/out/server-main.js --host=127.0.0.1 --port=0`, threads: 12, rss: 132 * MB, cpu: () => rnd(0.5, 3) },
    { pid: 1466, ppid: 1402, name: 'node', user: 'dev', cmd: `${VSC}/node ${VSC}/out/bootstrap-fork --type=extensionHost`, threads: 15, rss: 860 * MB,
      cpu: (t, a) => rnd(1, 5) + 24 * a.save },
    { pid: 1530, ppid: 1402, name: 'zsh', user: 'dev', cmd: '/usr/bin/zsh -i', threads: 1, rss: 9 * MB, cpu: () => 0 },
    { pid: 1611, ppid: 1530, name: 'node', user: 'dev', cmd: 'node /home/dev/app/node_modules/.bin/vite --host', cwd: '/home/dev/app', threads: 11, rss: 384 * MB,
      cpu: (t, a) => rnd(0.8, 2.5) + 46 * a.save, conns: [listen('0.0.0.0:5173')] },
    { pid: 2201, ppid: 1530, name: 'python3', user: 'dev', cmd: 'python3 server.py --open', cwd: '/home/dev/WSL-aquarium', threads: 6, rss: 41 * MB,
      cpu: () => rnd(2.2, 4.6), conns: [listen('127.0.0.1:8765')] },
    { pid: 2817, ppid: 1530, name: 'python3', user: 'dev', cmd: TRAIN, cwd: '/home/dev/ml', threads: 41, gpu: 7420,
      rss: t => (5.2 + 0.4 * wave(t, 240)) * GB, cpu: t => 88 + 30 * wave(t, 9) + rnd(-6, 6),
      io: (t, a) => [a.load * rnd(60, 160) * MB, rnd(0, 0.3) * MB] },
    ...[2851, 2852].map(pid => ({
      pid, ppid: 2817, name: 'python3', user: 'dev', cmd: TRAIN, cwd: '/home/dev/ml', threads: 4, rss: 1.1 * GB,
      cpu: (t, a) => 16 + 42 * a.load + rnd(-4, 4), io: (t, a) => [a.load * rnd(20, 50) * MB, 0],
    })),
    { pid: 3120, ppid: 1, name: 'ollama', user: 'dev', cmd: '/usr/local/bin/ollama serve', threads: 28, rss: 1.9 * GB, gpu: 2860,
      cpu: (t, a) => rnd(0.1, 0.6) + 85 * a.llm, conns: [listen('127.0.0.1:11434')] },
    // 一定時間だけ現れるプロセス (回ごとに PID が変わる)
    { pid: buildPid, ppid: 1530, name: 'cargo', user: 'dev', cmd: 'cargo build --release', cwd: '/home/dev/app', threads: 9, rss: 118 * MB,
      alive: a => a.build > 0, cpu: () => rnd(2, 7) },
    { pid: t => buildPid(t) + 8, ppid: buildPid, name: 'rustc', user: 'dev', cwd: '/home/dev/app', threads: 20,
      cmd: 'rustc --crate-name app --edition=2021 src/main.rs --crate-type bin -C opt-level=3 -C codegen-units=16',
      alive: a => a.build > 0, rss: (t, a) => (0.6 + 1.6 * a.build) * GB, cpu: (t, a) => a.build * rnd(620, 1080),
      io: (t, a) => [a.build * rnd(4, 18) * MB, a.build * rnd(12, 70) * MB] },
    { pid: t => 5300 + nth(t, 80, 40) * 13, ppid: 1530, name: 'git', user: 'dev', cmd: 'git fetch origin', cwd: '/home/dev/app', threads: 3, rss: 24 * MB,
      alive: a => a.fetch > 0, cpu: () => rnd(6, 24), io: (t, a) => [0, a.fetch * rnd(3, 20) * MB],
      conns: [[`${ADDR}:51734`, '140.82.121.4:443', 'ESTABLISHED']] },
  ];

  const procState = new Map();
  let last = null, load = [1.6, 1.9, 1.8], gpuTemp = 56;

  function next(now = Date.now() / 1000) {
    const t = now - T0, a = activity(t);
    const dt = last ? clamp(now - last, 0.1, 5) : 1;
    last = now;

    const per = Array.from({ length: CORES }, () => rnd(0.3, 2.5));
    const procs = [], seen = new Set();
    let rd = 0, wr = 0, running = 0;
    for (const d of PROCS) {
      if (d.alive && !d.alive(a)) continue;
      const pid = val(d.pid, t, a);
      const cpu = Math.max(0, val(d.cpu, t, a));
      const rss = val(d.rss, t, a);
      const [r, w] = d.io ? d.io(t, a) : [0, 0];
      let st = procState.get(pid);
      if (!st) {
        const born = d.alive ? now : BOOT + pid * 0.8;
        st = { pid, def: d, born, core: Math.floor(Math.random() * CORES), cpuTime: (now - born) * cpu / 100, read: 0, write: 0 };
        procState.set(pid, st);
      }
      // 忙しいプロセスはときどき別のコアへ移り、1 コアに収まらない負荷は離れたコアにも配る
      if (cpu > 5 && Math.random() < 0.15) st.core = Math.floor(Math.random() * CORES);
      const n = Math.max(1, Math.ceil(cpu / 90));
      for (let i = 0; i < n; i++) per[(st.core + i * 5) % CORES] += cpu / n;
      Object.assign(st, { ppid: val(d.ppid, t, a), cpu, rss });
      st.cpuTime += cpu / 100 * dt;
      st.read += r * dt;
      st.write += w * dt;
      seen.add(pid);
      rd += r;
      wr += w;
      running += cpu / 100;
      procs.push({
        pid, name: d.name, user: d.user, cpu: r1(cpu), rss: Math.round(rss),
        mem: Math.round(rss / MEM_TOTAL * 1e4) / 100, threads: d.threads, core: st.core,
        status: cpu > 20 ? 'running' : 'sleeping', read: r, write: w, cmd: d.cmd, gpuMem: d.gpu ?? null,
      });
    }
    for (const pid of procState.keys()) if (!seen.has(pid)) procState.delete(pid);

    for (let i = 0; i < CORES; i++) per[i] = r1(Math.min(100, per[i]));
    const total = per.reduce((s, v) => s + v, 0) / CORES;
    // ロードアベレージは 1 / 5 / 15 分の指数移動平均
    load = load.map((v, i) => {
      const k = Math.exp(-dt / [60, 300, 900][i]);
      return v * k + running * (1 - k);
    });

    const used = procs.reduce((s, p) => s + p.rss, 0) + 2.4 * GB;
    const cached = (6.6 + 0.8 * wave(t, 300) + 0.9 * a.build) * GB;
    const swapIn = Math.random() < 0.05 ? rnd(64, 600) * 1024 : 0;
    const swapOut = Math.random() < 0.05 ? rnd(64, 900) * 1024 : 0;

    const util = clamp(64 + 20 * wave(t, 7) + 30 * a.llm + rnd(-5, 5), 0, 100);
    gpuTemp += (40 + util * 0.36 - gpuTemp) * (1 - Math.exp(-dt / 15));

    const dr = rd + rnd(0.02, 0.6) * MB, dw = wr + rnd(0.05, 1.2) * MB;
    const busy = v => (v > 0 ? r1(clamp(Math.log10(1 + v / MB) * 28 + rnd(0, 2), 0, 100)) : 0);
    const rx = rnd(8, 40) * 1024 + a.fetch * rnd(4, 24) * MB + a.llm * rnd(2, 12) * 1024;
    const tx = rnd(3, 14) * 1024 + a.fetch * rnd(80, 300) * 1024;
    const drx = rnd(20, 160) * 1024 * (1 + 4 * a.db), dtx = rnd(30, 260) * 1024 * (1 + 4 * a.db);

    return {
      t: now,
      uptime: now - BOOT,
      cpu: {
        total: r1(total), per,
        user: r1(total * 0.84), system: r1(total * 0.14), iowait: r1(rnd(0, 0.4) + 1.5 * a.build), steal: 0,
        freq: 3792.9, load: load.map(v => Math.round(v * 100) / 100),
        ctx: 9000 + total * 620 + rnd(0, 3000), intr: 6000 + total * 310 + rnd(0, 1500), softirq: 1500 + rx / 10240,
      },
      mem: {
        total: MEM_TOTAL, used, available: MEM_TOTAL - used, free: MEM_TOTAL - used - cached, cached,
        percent: r1(used / MEM_TOTAL * 100), swapTotal: 8 * GB, swapUsed: 310 * MB,
        faults: 2600 + 52000 * a.build + 9000 * a.save + rnd(0, 1800), majFaults: rnd(0, 6), swapIn, swapOut,
      },
      gpu: {
        available: true, name: 'NVIDIA GeForce RTX 4070', driver: '566.36',
        util: Math.round(util), memUtil: Math.round(util * 0.55 + rnd(-3, 3)), temp: Math.round(gpuTemp),
        power: r1(clamp(24 + util * 1.55 + rnd(-6, 6), 15, 200)), powerLimit: 200,
        sclk: Math.round(2550 + rnd(-60, 60)), mclk: 10501, vramUsed: 7420 + 2860 + 640, vramTotal: 12282,
        enc: 0, dec: 0, rxMBs: Math.round(a.load * rnd(380, 1300) + rnd(4, 20)), txMBs: Math.round(rnd(8, 30) + a.llm * rnd(40, 110)),
        pcie: 'Gen4 x16', apps: [{ pid: 2817, mem: 7420 }, { pid: 3120, mem: 2860 }],
      },
      disks: [
        { name: 'sda', read: 0, write: 0, busy: 0, riops: 0, wiops: 0, label: '未マウント', size: 388 * MB, mounts: [], swap: false, root: false },
        { name: 'sdb', read: swapIn, write: swapOut, busy: busy(swapIn + swapOut), riops: swapIn / 4096, wiops: swapOut / 4096,
          label: 'スワップ', size: 8 * GB, mounts: [], swap: true, root: false },
        { name: 'sdc', read: dr, write: dw, busy: busy(dr + dw), riops: dr / 98304, wiops: dw / 49152,
          label: '/ (ルート)', size: 1024 * GB, mounts: ['/', '/mnt/wslg/distro'], swap: false, root: true },
      ],
      nics: [
        { name: 'eth0', rx, tx, rxPkts: rx / 1100 + rnd(2, 12), txPkts: tx / 400 + rnd(2, 10), addr: ADDR, up: true, speed: 10000 },
        { name: 'docker0', rx: drx, tx: dtx, rxPkts: drx / 600, txPkts: dtx / 700, addr: '172.17.0.1', up: true, speed: 10000 },
      ],
      procs,
      counts: { procs: 58 + procs.length, threads: 310 + procs.reduce((s, p) => s + p.threads, 0) },
    };
  }

  // /api/proc と同じ形式の詳細。他ユーザーのプロセスは server.py と同じく権限のない項目を空にする
  function detail(pid) {
    const st = procState.get(pid);
    if (!st) return null;
    const d = st.def, mine = d.user === 'dev';
    const children = [...procState.values()].filter(c => c.ppid === pid);
    const conns = d.conns || [];
    return {
      pid, name: d.name,
      exe: mine ? (d.cmd.startsWith('/') ? d.cmd.split(' ')[0] : `/usr/bin/${d.name}`) : null,
      cmdline: d.cmd.split(' '),
      cwd: mine ? d.cwd ?? '/home/dev' : null,
      user: d.user, status: st.cpu > 20 ? 'running' : 'sleeping', created: st.born, nice: 0,
      ppid: st.ppid, parent: procState.get(st.ppid)?.def.name ?? null,
      threads: d.threads, fds: mine ? 12 + d.threads * 3 : null, core: st.core,
      cpuUser: st.cpuTime * 0.86, cpuSystem: st.cpuTime * 0.14, rss: st.rss, vms: st.rss * 2.4 + 300 * MB,
      ioRead: mine ? st.read : null, ioWrite: mine ? st.write : null,
      ctxVol: Math.round(st.cpuTime * 3800 + 400), ctxInvol: Math.round(st.cpuTime * 260 + 20),
      conns: mine ? conns.length : null,
      connList: mine ? conns.map(([l, r, s]) => ({ l, r, s })) : [],
      children: children.slice(0, 12).map(c => ({ pid: c.pid, name: c.def.name })),
      childCount: children.length,
    };
  }

  return { info, next, detail };
}
