#!/usr/bin/env python3
"""Vibe Research 更新侧车。

app 容器没有 Docker socket；这个侧车有。它只执行两组固定命令：
  source: git pull --ff-only → docker compose build --pull app → docker compose up -d --no-deps --force-recreate app
  image : docker compose pull app → docker compose up -d --no-deps --force-recreate app

命令里没有用户输入（version 只做格式校验并写日志），令牌由 compose 注入。
端口不发布到宿主机，只有同一 compose 网络的 app 能访问。
"""
import hmac
import json
import os
import re
import socket
import subprocess
import sys
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

TOKEN = os.environ.get("VRA_UPDATE_TOKEN", "").strip()
MODE = os.environ.get("VRA_UPDATE_MODE", "source").strip().lower()
PORT = int(os.environ.get("VRA_UPDATER_PORT", "8766"))
PROJECT_DIR = os.environ.get("VRA_PROJECT_DIR", "/project")
COMPOSE_FILE = os.environ.get("VRA_COMPOSE_FILE", os.path.join(PROJECT_DIR, "docker-compose.yml"))
APP_SERVICE = os.environ.get("VRA_APP_SERVICE", "app")
PROJECT = os.environ.get("VRA_COMPOSE_PROJECT", "").strip()


def _detect_project():
    """从 updater 自己的 compose 标签取项目名：用户用 -p 改名时也不会重建出第二个栈。"""
    try:
        out = subprocess.check_output(
            ["docker", "inspect", "--format", '{{ index .Config.Labels "com.docker.compose.project" }}', socket.gethostname()],
            text=True, stderr=subprocess.DEVNULL, timeout=5,
        ).strip()
        return out if out and out != "<no value>" else ""
    except Exception:
        return ""


PROJECT = PROJECT or _detect_project() or "vibe-research"
MAX_LOG = 12_000
MAX_BODY = 4_096
VERSION_RE = re.compile(r"^v?\d{1,6}\.\d{1,6}\.\d{1,6}$")

_lock = threading.Lock()
_state = {
    "busy": False,
    "state": "idle",
    "message": "还没有触发过页面内更新。",
    "started_at": None,
    "finished_at": None,
    "log": "",
    "mode": MODE if MODE in ("source", "image") else None,
}


def _now():
    return time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime())


def _append(line):
    with _lock:
        log = (_state["log"] + line.rstrip("\n") + "\n")[-MAX_LOG:]
        _state["log"] = log


def _snapshot():
    with _lock:
        return {
            "busy": _state["busy"],
            "state": _state["state"],
            "message": _state["message"],
            "started_at": _state["started_at"],
            "finished_at": _state["finished_at"],
            "log": _state["log"],
            "mode": _state["mode"],
        }


def _finish(state, message):
    with _lock:
        _state.update(busy=False, state=state, message=message, finished_at=_now())
    _append("[%s] %s" % (state, message))


def _compose(*args):
    cmd = ["docker", "compose", "-f", COMPOSE_FILE]
    if PROJECT:
        cmd += ["-p", PROJECT]
    cmd += ["--project-directory", PROJECT_DIR]
    return cmd + list(args)


def _run(label, cmd, env):
    _append("\n$ %s" % label)
    _append("  " + " ".join(cmd))
    proc = subprocess.Popen(
        cmd, cwd=PROJECT_DIR, env=env,
        stdout=subprocess.PIPE, stderr=subprocess.STDOUT,
        text=True, bufsize=1,
    )
    assert proc.stdout is not None
    for line in proc.stdout:
        _append(line)
    code = proc.wait()
    if code != 0:
        raise RuntimeError("%s失败（退出码 %s）" % (label, code))


def _read_source_version():
    try:
        with open(os.path.join(PROJECT_DIR, "orchestrator", "package.json"), "r", encoding="utf-8") as fh:
            value = json.load(fh).get("version")
        return str(value) if value else None
    except Exception:
        return None


def _worker(version):
    try:
        env = os.environ.copy()
        env["GIT_TERMINAL_PROMPT"] = "0"
        if PROJECT:
            env["COMPOSE_PROJECT_NAME"] = PROJECT
        _append("模式：%s；目标版本：%s" % (MODE, version or "最新"))
        if MODE == "image":
            _run("拉取镜像", _compose("pull", APP_SERVICE), env)
        elif MODE == "source":
            if not os.path.isdir(os.path.join(PROJECT_DIR, ".git")):
                raise RuntimeError("源码目录不是 git 仓库；请用 VRA_UPDATE_MODE=image，或重新 git clone 后部署")
            # 容器内 root 与宿主机仓库属主不同时，git 会拒绝操作
            subprocess.run(["git", "config", "--global", "--add", "safe.directory", PROJECT_DIR],
                           stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, check=False)
            _run("更新源码", ["git", "-C", PROJECT_DIR, "pull", "--ff-only"], env)
            found = _read_source_version()
            _append("源码版本：%s" % (found or "读取不到"))
            if version and found and found.lstrip("v") != version.lstrip("v"):
                _append("提示：拉到的源码版本 %s 与请求的 %s 不同（可能在主分支上有更新的提交）。" % (found, version))
            _run("重新构建镜像", _compose("build", "--pull", APP_SERVICE), env)
        else:
            raise RuntimeError("VRA_UPDATE_MODE 只能是 source 或 image")
        _run("重建 app 容器", _compose("up", "-d", "--no-deps", "--force-recreate", APP_SERVICE), env)
        _finish("succeeded", "更新完成，app 容器已用新版本重建。")
    except Exception as exc:  # noqa: BLE001 - 失败原因要原样交给页面
        _finish("failed", str(exc)[:500])


class Handler(BaseHTTPRequestHandler):
    server_version = "VibeResearchUpdater/1"

    def log_message(self, *_args):
        return

    def _json(self, code, body):
        data = json.dumps(body, ensure_ascii=False).encode("utf-8")
        self.send_response(code)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(data)))
        self.send_header("Cache-Control", "no-store")
        self.end_headers()
        self.wfile.write(data)

    def _authorized(self):
        supplied = self.headers.get("X-VRA-Update-Token", "")
        return bool(TOKEN) and hmac.compare_digest(supplied, TOKEN)

    def do_GET(self):
        if self.path == "/health":
            return self._json(200, {"ok": True})
        if self.path == "/status":
            if not self._authorized():
                return self._json(401, {"error": "unauthorized", "message": "更新令牌不一致"})
            return self._json(200, _snapshot())
        return self._json(404, {"error": "not_found"})

    def do_POST(self):
        if self.path != "/apply":
            return self._json(404, {"error": "not_found"})
        if not self._authorized():
            return self._json(401, {"error": "unauthorized", "message": "更新令牌不一致"})
        try:
            length = int(self.headers.get("Content-Length") or "0")
        except ValueError:
            return self._json(400, {"error": "bad_length"})
        if length < 0 or length > MAX_BODY:
            return self._json(413, {"error": "body_too_large"})
        try:
            body = json.loads(self.rfile.read(length).decode("utf-8")) if length else {}
        except Exception:
            return self._json(400, {"error": "bad_json"})
        if not isinstance(body, dict):
            return self._json(400, {"error": "bad_json"})
        version = body.get("version")
        if version is not None and (not isinstance(version, str) or not VERSION_RE.match(version)):
            return self._json(400, {"error": "bad_version", "message": "版本号格式应为 x.y.z"})

        with _lock:
            if _state["busy"]:
                return self._json(409, _snapshot())
            _state.update(
                busy=True, state="running", message="正在更新…",
                started_at=_now(), finished_at=None, log="",
                mode=MODE if MODE in ("source", "image") else None,
            )
        thread = threading.Thread(target=_worker, args=(version,), daemon=True)
        thread.start()
        return self._json(202, _snapshot())


def main():
    if MODE not in ("source", "image"):
        print("[updater] VRA_UPDATE_MODE 只能是 source 或 image", file=sys.stderr)
        return 2
    if len(TOKEN) < 8:
        print("[updater] VRA_UPDATE_TOKEN 至少 8 位；不配置会拒绝所有请求", file=sys.stderr)
        return 2
    if not os.path.isfile(COMPOSE_FILE):
        print("[updater] 找不到 compose 文件：%s" % COMPOSE_FILE, file=sys.stderr)
        return 2
    server = ThreadingHTTPServer(("0.0.0.0", PORT), Handler)
    server.daemon_threads = True
    print("[updater] listening on :%d（mode=%s project=%s）" % (PORT, MODE, PROJECT or "auto"), flush=True)
    server.serve_forever()
    return 0


if __name__ == "__main__":
    sys.exit(main())
