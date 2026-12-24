#!/usr/bin/env python3
"""WSL Aquarium: WSL2 上の CPU / GPU / メモリ / ディスク / ネットワーク / プロセスの動きを
ブラウザでリアルタイムに可視化するローカルサーバー (標準ライブラリ + psutil)。

    python3 server.py --open        # 起動して Windows のブラウザで開く
    python3 server.py --stdio       # デスクトップ版から起動される (HTTP を使わず標準入出力でやり取りする)
"""

import argparse
import atexit
import json
import os
import platform
import shutil
import socket
import struct
import subprocess
import sys
import threading
import time
import webbrowser
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import parse_qs, urlparse

try:
    import psutil
except ImportError:
    raise SystemExit("psutil が見つかりません。`pip install psutil` を実行してから起動してください。")

STATIC_DIR = os.path.join(os.path.dirname(os.path.abspath(__file__)), "static")
PAGES_ORIGIN = "https://yosuke1512.github.io"   # GitHub Pages 版のオリジン (既定でここからの接続を許可する)
PAGE_SIZE = os.sysconf("SC_PAGE_SIZE")
CONTENT_TYPES = {
    ".html": "text/html; charset=utf-8",
    ".js": "text/javascript; charset=utf-8",
    ".css": "text/css; charset=utf-8",
    ".svg": "image/svg+xml",
}


def num(value):
    try:
        return float(value)
    except (TypeError, ValueError):
        return None


def run_text(cmd, timeout=3):
    try:
        out = subprocess.run(cmd, capture_output=True, text=True, timeout=timeout, check=False)
        return out.stdout.strip() if out.returncode == 0 else ""
    except (OSError, subprocess.SubprocessError):
        return ""


def read_vmstat(keys):
    out = {}
    try:
        with open("/proc/vmstat") as f:
            for line in f:
                key, value = line.split()
                if key in keys:
                    out[key] = int(value)
    except OSError:
        pass
    return out


def default_route():
    """(インターフェース名, ゲートウェイ IP) を /proc/net/route から読む。"""
    try:
        with open("/proc/net/route") as f:
            next(f)
            for line in f:
                parts = line.split()
                if len(parts) > 2 and parts[1] == "00000000":
                    return parts[0], socket.inet_ntoa(struct.pack("<L", int(parts[2], 16)))
    except (OSError, ValueError, StopIteration):
        pass
    return None, None


def parent_block(dev):
    """パーティション名 (sdd1 など) を親ディスク名 (sdd) に変換する。"""
    if os.path.exists(f"/sys/class/block/{dev}/partition"):
        return os.path.basename(os.path.dirname(os.path.realpath(f"/sys/class/block/{dev}")))
    return dev


class GpuMonitor:
    """nvidia-smi を常駐 (dmon) + 定期クエリで読み、最新の GPU 状態を保持する。"""

    QUERY = ["name", "driver_version", "memory.used", "memory.total", "utilization.gpu",
             "utilization.memory", "temperature.gpu", "power.draw", "power.limit",
             "clocks.gr", "clocks.mem", "pcie.link.gen.current", "pcie.link.width.current"]

    def __init__(self, interval):
        self.smi = shutil.which("nvidia-smi")
        if not self.smi and os.path.exists("/usr/lib/wsl/lib/nvidia-smi"):
            self.smi = "/usr/lib/wsl/lib/nvidia-smi"
        self.interval = max(1, round(interval))
        self.lock = threading.Lock()
        self.dmon = {}
        self.dmon_at = 0.0
        self.query = {}
        self.apps = []
        self.proc = None
        if self.smi:
            atexit.register(self.stop)
            threading.Thread(target=self._dmon_loop, daemon=True).start()
            threading.Thread(target=self._query_loop, daemon=True).start()

    def stop(self):
        if self.proc and self.proc.poll() is None:
            self.proc.terminate()

    def _dmon_loop(self):
        # dmon は 1 行/秒で SM 使用率・電力・温度・クロック・PCIe 転送量を出し続ける
        while True:
            try:
                self.proc = subprocess.Popen(
                    [self.smi, "dmon", "-s", "puct", "-d", str(self.interval)],
                    stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, text=True, bufsize=1)
                cols = None
                for line in self.proc.stdout:
                    stripped = line.strip()
                    if not stripped:
                        continue
                    if stripped.startswith("#"):
                        header = stripped[1:].split()
                        if header and header[0].lower() == "gpu":
                            cols = header
                        continue
                    parts = stripped.split()
                    if cols and len(parts) == len(cols) and parts[0] == "0":
                        row = {c: num(v) for c, v in zip(cols, parts)}
                        with self.lock:
                            self.dmon = row
                            self.dmon_at = time.monotonic()
                self.proc.wait()
            except OSError:
                pass
            time.sleep(5)

    def _query_loop(self):
        while True:
            out = run_text([self.smi, "--query-gpu=" + ",".join(self.QUERY), "--format=csv,noheader,nounits"])
            info = dict(zip(self.QUERY, [v.strip() for v in out.splitlines()[0].split(",")])) if out else {}
            apps = []
            out = run_text([self.smi, "--query-compute-apps=pid,used_memory", "--format=csv,noheader,nounits"])
            for line in out.splitlines():
                parts = [p.strip() for p in line.split(",")]
                if len(parts) == 2 and parts[0].isdigit():
                    apps.append({"pid": int(parts[0]), "mem": num(parts[1])})
            with self.lock:
                self.query = info
                self.apps = apps
            time.sleep(2)

    def snapshot(self):
        if not self.smi:
            return {"available": False}
        with self.lock:
            q, d, apps = dict(self.query), dict(self.dmon), list(self.apps)
            fresh = time.monotonic() - self.dmon_at < 5
        if not q and not fresh:
            return {"available": False, "pending": True}

        def pick(dkey, qkey):
            if fresh and d.get(dkey) is not None:
                return d[dkey]
            return num(q.get(qkey))

        gen, width = q.get("pcie.link.gen.current"), q.get("pcie.link.width.current")
        return {
            "available": True,
            "name": q.get("name") or "NVIDIA GPU",
            "driver": q.get("driver_version"),
            "util": pick("sm", "utilization.gpu"),
            "memUtil": pick("mem", "utilization.memory"),
            "temp": pick("gtemp", "temperature.gpu"),
            "power": pick("pwr", "power.draw"),
            "powerLimit": num(q.get("power.limit")),
            "sclk": pick("pclk", "clocks.gr"),
            "mclk": pick("mclk", "clocks.mem"),
            "vramUsed": num(q.get("memory.used")),
            "vramTotal": num(q.get("memory.total")),
            "enc": d.get("enc") if fresh else None,
            "dec": d.get("dec") if fresh else None,
            "rxMBs": d.get("rxpci") if fresh else None,
            "txMBs": d.get("txpci") if fresh else None,
            "pcie": f"Gen{gen} x{width}" if num(gen) and num(width) else None,
            "apps": apps,
        }


class Collector:
    """一定間隔でシステム全体の状態を集め、JSON にして購読者 (SSE) に配る。"""

    def __init__(self, interval, gpu):
        self.interval = interval
        self.gpu = gpu
        self.cond = threading.Condition()
        self.seq = 0
        self.payload = None
        self.prev = {}
        self.cache = {}
        uplink, gateway = default_route()
        self.info = {
            "hostname": socket.gethostname(),
            "distro": self._distro(),
            "kernel": platform.release(),
            "cpuModel": self._cpu_model(),
            "cores": psutil.cpu_count() or 1,
            "physCores": psutil.cpu_count(logical=False),
            "wsl": (run_text(["wslinfo", "--version"]).splitlines() or [""])[0],
            "netMode": run_text(["wslinfo", "--networking-mode"]),
            "uplink": uplink,
            "gateway": gateway,
            "selfPid": os.getpid(),
            "interval": interval,
        }
        psutil.cpu_percent(percpu=True)
        psutil.cpu_times_percent()
        threading.Thread(target=self._loop, daemon=True).start()

    @staticmethod
    def _distro():
        try:
            with open("/etc/os-release") as f:
                for line in f:
                    if line.startswith("PRETTY_NAME="):
                        return line.split("=", 1)[1].strip().strip('"')
        except OSError:
            pass
        return platform.system()

    @staticmethod
    def _cpu_model():
        try:
            with open("/proc/cpuinfo") as f:
                for line in f:
                    if line.startswith("model name"):
                        return " ".join(line.split(":", 1)[1].split())
        except OSError:
            pass
        return platform.processor()

    def _loop(self):
        while True:
            started = time.monotonic()
            try:
                payload = json.dumps(self.collect(), separators=(",", ":")).encode()
                with self.cond:
                    self.payload = payload
                    self.seq += 1
                    self.cond.notify_all()
            except Exception as exc:  # 1 回の収集失敗でループを止めない
                print(f"[collector] {exc!r}", file=sys.stderr)
            time.sleep(max(0.05, self.interval - (time.monotonic() - started)))

    def _rates(self, key, now, counters):
        """累積カウンタ {名前: (値, ...)} を前回との差分から毎秒レートに変換する。"""
        prev_t, prev = self.prev.get(key, (None, {}))
        self.prev[key] = (now, counters)
        dt = now - prev_t if prev_t else None
        out = {}
        for name, values in counters.items():
            old = prev.get(name)
            if dt and old:
                out[name] = tuple(max(0.0, (a - b) / dt) for a, b in zip(values, old))
            else:
                out[name] = tuple(0.0 for _ in values)
        return out

    def _cached(self, key, ttl, now, fn):
        hit = self.cache.get(key)
        if hit and now - hit[0] < ttl:
            return hit[1]
        value = fn()
        self.cache[key] = (now, value)
        return value

    @staticmethod
    def _disk_meta():
        mounts = {}
        for part in psutil.disk_partitions(all=False):
            mounts.setdefault(parent_block(os.path.basename(part.device)), []).append(part.mountpoint)
        swaps = set()
        try:
            with open("/proc/swaps") as f:
                next(f)
                for line in f:
                    swaps.add(parent_block(os.path.basename(line.split()[0])))
        except (OSError, StopIteration, IndexError):
            pass
        meta = {}
        for name in sorted(os.listdir("/sys/block")):
            if name.startswith(("loop", "ram")):
                continue
            try:
                with open(f"/sys/block/{name}/size") as f:
                    size = int(f.read()) * 512
            except (OSError, ValueError):
                size = None
            mps = sorted(mounts.get(name, []), key=len)
            if "/" in mps:
                label = "/ (ルート)"
            elif name in swaps:
                label = "スワップ"
            elif mps:
                label = mps[0]
            else:
                label = "未マウント"
            meta[name] = {"label": label, "size": size, "mounts": mps, "swap": name in swaps, "root": "/" in mps}
        return meta

    @staticmethod
    def _nic_meta():
        addrs, stats = psutil.net_if_addrs(), psutil.net_if_stats()
        meta = {}
        for name, items in addrs.items():
            ipv4 = next((a.address for a in items if a.family == socket.AF_INET), None)
            st = stats.get(name)
            meta[name] = {"addr": ipv4, "up": bool(st and st.isup), "speed": st.speed if st else None}
        return meta

    def _processes(self, now, mem_total, gpu_apps):
        rows = []
        io_now = {}
        threads = 0
        attrs = ["pid", "name", "username", "num_threads", "memory_info", "cpu_num", "status"]
        for p in psutil.process_iter(attrs):
            try:
                cpu = p.cpu_percent(None)
            except psutil.Error:
                continue
            info = p.info
            threads += info.get("num_threads") or 0
            try:
                io = p.io_counters()
                io_now[p.pid] = (io.read_bytes, io.write_bytes)
            except (psutil.Error, AttributeError):
                pass
            mi = info.get("memory_info")
            rows.append((p, cpu, mi.rss if mi else 0, info))

        io_rates = self._rates("pio", now, io_now)
        by_cpu = sorted(rows, key=lambda r: (r[1], r[2]), reverse=True)[:40]
        by_mem = sorted(rows, key=lambda r: r[2], reverse=True)[:20]
        seen, out = set(), []
        for p, cpu, rss, info in by_cpu + by_mem:
            if p.pid in seen:
                continue
            seen.add(p.pid)
            try:
                cmd = " ".join(p.cmdline())[:240]
            except psutil.Error:
                cmd = ""
            r, w = io_rates.get(p.pid, (0.0, 0.0))
            out.append({
                "pid": p.pid,
                "name": info.get("name") or "?",
                "user": info.get("username"),
                "cpu": round(cpu, 1),
                "rss": rss,
                "mem": round(rss / mem_total * 100, 2) if mem_total else 0,
                "threads": info.get("num_threads"),
                "core": info.get("cpu_num"),
                "status": info.get("status"),
                "read": r,
                "write": w,
                "cmd": cmd,
                "gpuMem": gpu_apps.get(p.pid),
            })
        return out, {"procs": len(rows), "threads": threads}

    def collect(self):
        now = time.monotonic()

        per = psutil.cpu_percent(percpu=True)
        tp = psutil.cpu_times_percent()
        st = psutil.cpu_stats()
        ctx, intr, soft = self._rates("cpu", now, {"x": (st.ctx_switches, st.interrupts, st.soft_interrupts)})["x"]
        freq = psutil.cpu_freq()
        cpu = {
            "total": round(sum(per) / len(per), 1),
            "per": [round(v, 1) for v in per],
            "user": round(tp.user + tp.nice, 1),
            "system": round(tp.system + getattr(tp, "irq", 0) + getattr(tp, "softirq", 0), 1),
            "iowait": round(getattr(tp, "iowait", 0), 1),
            "steal": round(getattr(tp, "steal", 0), 1),
            "freq": freq.current if freq else None,
            "load": [round(v, 2) for v in os.getloadavg()],
            "ctx": ctx, "intr": intr, "softirq": soft,
        }

        vm, sw = psutil.virtual_memory(), psutil.swap_memory()
        vs = read_vmstat({"pgfault", "pgmajfault", "pswpin", "pswpout"})
        faults, majf, swin, swout = self._rates("vm", now, {"x": tuple(
            vs.get(k, 0) for k in ("pgfault", "pgmajfault", "pswpin", "pswpout"))})["x"]
        mem = {
            "total": vm.total, "used": vm.used, "available": vm.available, "free": vm.free,
            "cached": getattr(vm, "cached", 0) + getattr(vm, "buffers", 0),
            "percent": vm.percent, "swapTotal": sw.total, "swapUsed": sw.used,
            "faults": faults, "majFaults": majf, "swapIn": swin * PAGE_SIZE, "swapOut": swout * PAGE_SIZE,
        }

        meta = self._cached("disks", 30, now, self._disk_meta)
        dio = psutil.disk_io_counters(perdisk=True, nowrap=True) or {}
        drates = self._rates("disk", now, {
            n: (d.read_bytes, d.write_bytes, getattr(d, "busy_time", 0), d.read_count, d.write_count)
            for n, d in dio.items() if n in meta})
        disks = [{
            "name": n, "read": r[0], "write": r[1], "busy": round(min(100.0, r[2] / 10), 1),
            "riops": r[3], "wiops": r[4], **meta[n],
        } for n, r in sorted(drates.items())]

        nmeta = self._cached("nics", 10, now, self._nic_meta)
        nio = psutil.net_io_counters(pernic=True, nowrap=True) or {}
        nrates = self._rates("net", now, {
            n: (c.bytes_recv, c.bytes_sent, c.packets_recv, c.packets_sent)
            for n, c in nio.items() if n != "lo" and not n.startswith("veth")})
        uplink = self.info["uplink"]
        nics = sorted(({
            "name": n, "rx": r[0], "tx": r[1], "rxPkts": r[2], "txPkts": r[3], **nmeta.get(n, {}),
        } for n, r in nrates.items()), key=lambda x: (x["name"] != uplink, x["name"]))[:4]

        gpu = self.gpu.snapshot()
        gpu_apps = {a["pid"]: a["mem"] for a in gpu.get("apps", [])}
        procs, counts = self._processes(now, vm.total, gpu_apps)

        return {
            "t": time.time(),
            "uptime": time.time() - psutil.boot_time(),
            "cpu": cpu, "mem": mem, "gpu": gpu, "disks": disks, "nics": nics,
            "procs": procs, "counts": counts,
        }


def proc_detail(pid):
    p = psutil.Process(pid)

    def get(fn, default=None):
        try:
            return fn()
        except (psutil.AccessDenied, psutil.ZombieProcess, OSError, AttributeError):
            return default

    with p.oneshot():
        parent = get(p.parent)
        ct = get(p.cpu_times)
        mi = get(p.memory_info)
        io = get(p.io_counters)
        cs = get(p.num_ctx_switches)
        conns = get(lambda: p.net_connections(kind="inet"))
        children = get(p.children, []) or []
        return {
            "pid": pid,
            "name": get(p.name),
            "exe": get(p.exe),
            "cmdline": get(p.cmdline),
            "cwd": get(p.cwd),
            "user": get(p.username),
            "status": get(p.status),
            "created": get(p.create_time),
            "nice": get(p.nice),
            "ppid": get(p.ppid),
            "parent": get(lambda: parent.name()) if parent else None,
            "threads": get(p.num_threads),
            "fds": get(p.num_fds),
            "core": get(p.cpu_num),
            "cpuUser": ct.user if ct else None,
            "cpuSystem": ct.system if ct else None,
            "rss": mi.rss if mi else None,
            "vms": mi.vms if mi else None,
            "ioRead": io.read_bytes if io else None,
            "ioWrite": io.write_bytes if io else None,
            "ctxVol": cs.voluntary if cs else None,
            "ctxInvol": cs.involuntary if cs else None,
            "conns": len(conns) if conns is not None else None,
            "connList": [{
                "l": f"{c.laddr.ip}:{c.laddr.port}" if c.laddr else "",
                "r": f"{c.raddr.ip}:{c.raddr.port}" if c.raddr else "",
                "s": c.status,
            } for c in (conns or [])[:8]],
            "children": [{"pid": c.pid, "name": get(c.name)} for c in children[:12]],
            "childCount": len(children),
        }


class Handler(BaseHTTPRequestHandler):
    server_version = "WSLAquarium/1.0"
    collector = None
    allow_origins = set()

    def log_message(self, fmt, *args):
        pass

    def do_GET(self):
        url = urlparse(self.path)
        if url.path == "/":
            return self._file("index.html")
        if url.path == "/events":
            return self._events()
        if url.path == "/api/proc":
            return self._proc(parse_qs(url.query).get("pid", [""])[0])
        self._file(url.path.lstrip("/"))

    def _cors(self):
        """許可したオリジン (GitHub Pages 版など) のページにだけ、レスポンスの読み取りを許す。"""
        origin = self.headers.get("Origin")
        if origin in self.allow_origins:
            self.send_header("Access-Control-Allow-Origin", origin)
            self.send_header("Vary", "Origin")

    def _send(self, status, body, ctype):
        self.send_response(status)
        self._cors()
        self.send_header("Content-Type", ctype)
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-store")
        self.end_headers()
        self.wfile.write(body)

    def _file(self, name):
        name = os.path.normpath(name)
        if name.startswith("..") or os.path.isabs(name):
            return self.send_error(404)
        path = os.path.join(STATIC_DIR, name)
        try:
            with open(path, "rb") as f:
                body = f.read()
        except OSError:
            return self.send_error(404)
        self._send(200, body, CONTENT_TYPES.get(os.path.splitext(name)[1], "application/octet-stream"))

    def _proc(self, pid):
        try:
            body = json.dumps(proc_detail(int(pid))).encode()
        except (ValueError, psutil.NoSuchProcess):
            return self._send(404, b'{"error":"not found"}', "application/json")
        self._send(200, body, "application/json")

    def _events(self):
        self.send_response(200)
        self._cors()
        self.send_header("Content-Type", "text/event-stream; charset=utf-8")
        self.send_header("Cache-Control", "no-cache")
        self.end_headers()
        c = self.collector
        seq = -1
        try:
            self.wfile.write(b"event: hello\ndata: " + json.dumps(c.info).encode() + b"\n\n")
            self.wfile.flush()
            while True:
                with c.cond:
                    c.cond.wait_for(lambda: c.seq != seq, timeout=15)
                    cur, payload = c.seq, c.payload
                if cur != seq and payload:
                    self.wfile.write(b"data: " + payload + b"\n\n")
                    seq = cur
                else:
                    self.wfile.write(b": keepalive\n\n")
                self.wfile.flush()
        except (BrokenPipeError, ConnectionResetError, ConnectionAbortedError):
            pass


def serve_stdio(collector):
    """デスクトップ版用: 標準出力に 1 行 1 JSON でスナップショットを流し、標準入力の要求に答える。

    出力: {"type":"hello","data":{...}} / {"type":"snap","data":{...}} / {"type":"reply","id":n,"data"|"error":...}
    入力: {"id":n,"op":"proc","pid":p}
    標準入力が閉じたら (アプリが終了したら) 戻る。
    """
    out = sys.stdout.buffer
    lock = threading.Lock()

    def send(line):
        try:
            with lock:
                out.write(line + b"\n")
                out.flush()
        except (BrokenPipeError, ValueError):
            os._exit(0)

    def stream():
        c = collector
        seq = -1
        while True:
            with c.cond:
                c.cond.wait_for(lambda: c.seq != seq and c.payload)
                seq, payload = c.seq, c.payload
            send(b'{"type":"snap","data":' + payload + b"}")

    send(json.dumps({"type": "hello", "data": collector.info}).encode())
    threading.Thread(target=stream, daemon=True).start()
    for line in sys.stdin.buffer:
        try:
            req = json.loads(line)
            rid = req.get("id")
        except (ValueError, AttributeError):
            continue
        try:
            if req.get("op") != "proc":
                raise ValueError("unknown op")
            reply = {"type": "reply", "id": rid, "data": proc_detail(int(req.get("pid")))}
        except (TypeError, ValueError, psutil.Error):
            reply = {"type": "reply", "id": rid, "error": "not found"}
        send(json.dumps(reply).encode())


def open_browser(url):
    """WSL からは Windows 側の既定ブラウザで開く。"""
    if shutil.which("wslview"):
        subprocess.Popen(["wslview", url], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    elif shutil.which("cmd.exe"):
        subprocess.Popen(["cmd.exe", "/c", "start", "", url], cwd="/mnt/c" if os.path.isdir("/mnt/c") else None,
                         stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    else:
        webbrowser.open(url)


def main():
    ap = argparse.ArgumentParser(description="WSL のハードウェアとプロセスの動きをリアルタイムに可視化する")
    ap.add_argument("--host", default="127.0.0.1", help="待ち受けアドレス (既定: 127.0.0.1)")
    ap.add_argument("--port", type=int, default=8765, help="ポート番号 (既定: 8765)")
    ap.add_argument("--interval", type=float, default=1.0, help="更新間隔 (秒、既定: 1.0)")
    ap.add_argument("--open", action="store_true", help="起動後に Windows のブラウザで開く")
    ap.add_argument("--allow-origin", action="append", metavar="ORIGIN",
                    help=f"このオリジンのページからの接続を許可する (複数指定可、既定: {PAGES_ORIGIN})")
    ap.add_argument("--stdio", action="store_true",
                    help="HTTP サーバーを立てず、標準入出力でデスクトップ版とやり取りする")
    args = ap.parse_args()

    gpu = GpuMonitor(args.interval)
    if args.stdio:
        try:
            serve_stdio(Collector(args.interval, gpu))
        except KeyboardInterrupt:
            pass
        gpu.stop()
        os._exit(0)   # 収集スレッドの終わりを待たずに終了する
    Handler.collector = Collector(args.interval, gpu)
    Handler.allow_origins = set(args.allow_origin or [PAGES_ORIGIN])
    try:
        server = ThreadingHTTPServer((args.host, args.port), Handler)
    except OSError as exc:
        raise SystemExit(f"ポート {args.port} で起動できません ({exc})。--port で別の番号を指定してください。")
    server.daemon_threads = True

    url = f"http://localhost:{args.port}/"
    print(f"WSL Aquarium: {url}  (Ctrl+C で終了)")
    if args.host not in ("127.0.0.1", "localhost"):
        print("注意: プロセス一覧やコマンドラインがネットワーク上の他の端末から見える状態です。")
    if args.open:
        open_browser(url)
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        pass
    finally:
        gpu.stop()
        server.server_close()


if __name__ == "__main__":
    main()
