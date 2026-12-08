import json
import os
import re
import socket
import subprocess
import threading
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

PORT = int(os.environ.get("PORT", 8080))
BASE_DIR = Path(__file__).resolve().parent
SYNC_FILE = BASE_DIR / "sync_data.json"
SYNC_LOCK = threading.Lock()


def get_lan_ips():
    """Return all non-VPN/non-virtual local IPv4 addresses (prioritizing Wi-Fi/Ethernet)."""
    ips = []
    if os.name == "nt":
        try:
            out = subprocess.check_output(["ipconfig"], text=True, errors="ignore")
            current_adapter = ""
            for line in out.splitlines():
                if line and not line.startswith(" "):
                    current_adapter = line.strip()
                elif "IPv4 Address" in line:
                    m = re.search(r"(\d+\.\d+\.\d+\.\d+)", line)
                    if m:
                        ip = m.group(1)
                        lower_ad = current_adapter.lower()
                        if any(skip in lower_ad for skip in ("warp", "vethernet", "wsl", "virtual", "vmware", "vbox", "bluetooth", "loopback")):
                            continue
                        if ip.startswith("127.") or ip == "172.16.0.2":
                            continue
                        if "wi-fi" in lower_ad or "wifi" in lower_ad or "wireless" in lower_ad or "ethernet" in lower_ad:
                            ips.insert(0, ip)
                        else:
                            ips.append(ip)
        except Exception:
            pass

    if not ips:
        s = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
        try:
            s.connect(("8.8.8.8", 80))
            ips.append(s.getsockname()[0])
        except Exception:
            ips.append("127.0.0.1")
        finally:
            s.close()

    seen = set()
    return [x for x in ips if not (x in seen or seen.add(x))]


def get_lan_ip():
    return get_lan_ips()[0]


def get_mdns_url():
    host = socket.gethostname()
    return f"http://{host}.local:{PORT}"


def load_sync_file():
    if not SYNC_FILE.exists():
        return {"sessions": [], "deletedIds": {}}
    try:
        with open(SYNC_FILE, "r", encoding="utf-8") as f:
            data = json.load(f)
        return {
            "sessions": data.get("sessions", []) if isinstance(data.get("sessions"), list) else [],
            "deletedIds": data.get("deletedIds", {}) if isinstance(data.get("deletedIds"), dict) else {},
        }
    except Exception:
        return {"sessions": [], "deletedIds": {}}


def save_sync_file(data):
    tmp = SYNC_FILE.with_suffix(".tmp")
    with open(tmp, "w", encoding="utf-8") as f:
        json.dump(data, f, indent=2)
    tmp.replace(SYNC_FILE)


def merge_states(server_state, client_state):
    s_sessions = server_state.get("sessions", [])
    c_sessions = client_state.get("sessions", [])
    s_deleted = server_state.get("deletedIds", {})
    c_deleted = client_state.get("deletedIds", {})

    merged_deleted = {}
    for src in (s_deleted, c_deleted):
        if isinstance(src, dict):
            for sid, ts in src.items():
                ts_num = int(ts or 0)
                if ts_num > merged_deleted.get(sid, 0):
                    merged_deleted[sid] = ts_num

    session_map = {}
    for src in (s_sessions, c_sessions):
        if isinstance(src, list):
            for s in src:
                if not isinstance(s, dict) or not s.get("id"):
                    continue
                sid = s["id"]
                s_updated = int(s.get("updatedAt") or s.get("endTimestamp") or s.get("startTimestamp") or 0)
                existing = session_map.get(sid)
                if existing is None:
                    s_copy = dict(s)
                    s_copy["updatedAt"] = s_updated
                    session_map[sid] = s_copy
                else:
                    e_updated = int(existing.get("updatedAt") or existing.get("endTimestamp") or existing.get("startTimestamp") or 0)
                    if s_updated > e_updated:
                        s_copy = dict(s)
                        s_copy["updatedAt"] = s_updated
                        session_map[sid] = s_copy

    merged_sessions = []
    for sid, s in session_map.items():
        del_ts = merged_deleted.get(sid)
        s_updated = int(s.get("updatedAt") or s.get("endTimestamp") or s.get("startTimestamp") or 0)
        if del_ts is not None and del_ts >= s_updated:
            continue
        merged_sessions.append(s)

    merged_sessions.sort(
        key=lambda x: int(x.get("startTimestamp") or x.get("endTimestamp") or 0),
        reverse=True,
    )

    return {"sessions": merged_sessions, "deletedIds": merged_deleted}


class WorkoutHandler(SimpleHTTPRequestHandler):
    def __init__(self, *args, **kwargs):
        super().__init__(*args, directory=str(BASE_DIR), **kwargs)

    def send_cors_headers(self):
        self.send_header("Access-Control-Allow-Origin", "*")
        self.send_header("Access-Control-Allow-Methods", "GET, POST, OPTIONS")
        self.send_header("Access-Control-Allow-Headers", "Content-Type")

    def send_json(self, status, payload):
        body = json.dumps(payload).encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.send_cors_headers()
        self.end_headers()
        self.wfile.write(body)

    def do_OPTIONS(self):
        self.send_response(204)
        self.send_cors_headers()
        self.end_headers()

    def do_GET(self):
        if self.path.split("?")[0] == "/api/info":
            lan_ip = get_lan_ip()
            mdns_url = get_mdns_url()
            with SYNC_LOCK:
                data = load_sync_file()
            self.send_json(200, {
                "ip": lan_ip,
                "port": PORT,
                "url": mdns_url,
                "ipUrl": f"http://{lan_ip}:{PORT}",
                "mdnsUrl": mdns_url,
                "sessionCount": len(data["sessions"]),
            })
            return
        super().do_GET()

    def do_POST(self):
        if self.path.split("?")[0] == "/api/sync":
            try:
                length = int(self.headers.get("Content-Length", 0))
                raw_body = self.rfile.read(length) if length > 0 else b"{}"
                client_state = json.loads(raw_body.decode("utf-8"))
                with SYNC_LOCK:
                    server_state = load_sync_file()
                    merged = merge_states(server_state, client_state)
                    save_sync_file(merged)
                self.send_json(200, merged)
            except Exception as exc:
                self.send_json(400, {"error": str(exc)})
            return
        self.send_json(404, {"error": "Not found"})


if __name__ == "__main__":
    lan_ip = get_lan_ip()
    mdns_url = get_mdns_url()
    server = ThreadingHTTPServer(("0.0.0.0", PORT), WorkoutHandler)
    print("=" * 60)
    print("  Push-Up Workout Tracker & Smart Sync Server")
    print("=" * 60)
    print(f"  Laptop URL      : http://localhost:{PORT}")
    print(f"  Permanent Phone : {mdns_url}  <-- Use this!")
    print(f"  Direct IP URL   : http://{lan_ip}:{PORT}")
    print("  (Make sure phone and laptop are on the same Wi-Fi/Hotspot)")
    print("  Press Ctrl+C to stop.")
    print("=" * 60)
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        print("\nServer stopped.")
        server.server_close()
