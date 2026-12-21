#!/usr/bin/env python3
"""Vibe Research 更新侧车。

app 容器没有 Docker socket；这个侧车有。它只执行两组固定命令：
  source: git pull --ff-only → docker compose build --pull <app服务> → docker compose up -d --no-deps --force-recreate <app服务>
  image : docker compose pull <app服务> → docker compose up -d --no-deps --force-recreate <app服务>

app 服务名不写死：优先取 VRA_APP_SERVICE，其次 compose 里的 app，再按镜像名/自身服务排除自动识别。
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
PROJECT_DIR = os.environ.get("VRA_PROJECT_DIR", "/project").strip() or "/project"
COMPOSE_CANDIDATES = ("compose.yaml", "compose.yml", "docker-compose.yml")


def _detect_compose_file():
    """显式配置优先；否则按 compose.yaml / compose.yml / docker-compose.yml 顺序找。"""
    configured = os.environ.get("VRA_COMPOSE_FILE", "").strip()
    candidates = ([configured] if configured else []) + [os.path.join(PROJECT_DIR, name) for name in COMPOSE_CANDIDATES]
    for path in candidates:
        if path and os.path.isfile(path):
            return path
    return configured or os.path.join(PROJECT_DIR, COMPOSE_CANDIDATES[0])


COMPOSE_FILE = _detect_compose_file()
PROJECT = os.environ.get("VRA_COMPOSE_PROJECT", "").strip()


def _inspect_self_label(label):
    """从 updater 自己的 compose 标签取值：-p 改名或服务名自定义时也能定位。"""
    try:
        out = subprocess.check_output(
            ["docker", "inspect", "--format", '{{ index .Config.Labels "%s" }}' % label, socket.gethostname()],
            text=True, stderr=subprocess.DEVNULL, timeout=5,
        ).strip()
        return out if out and out != "<no value>" else ""
    except Exception:
        return ""


def _detect_project():
    return _inspect_self_label("com.docker.compose.project")


def _detect_self_service():
    return _inspect_self_label("com.docker.compose.service")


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


def _compose_config(env):
    """返回 compose 里的服务名列表和 {服务名: 镜像}；优先 JSON，旧版 compose 退回 --services。"""
    proc = subprocess.run(
        _compose("config", "--format", "json"), cwd=PROJECT_DIR, env=env,
        stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True, timeout=30,
    )
    if proc.returncode == 0:
        try:
            data = json.loads(proc.stdout)
            services = data.get("services") if isinstance(data, dict) else None
            if isinstance(services, dict) and services:
                images = {
                    name: str(cfg.get("image") or "")
                    for name, cfg in services.items() if isinstance(cfg, dict)
                }
                return list(services.keys()), images
        except Exception:
            pass
    proc = subprocess.run(
        _compose("config", "--services"), cwd=PROJECT_DIR, env=env,
        stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True, timeout=30,
    )
    if proc.returncode != 0:
        lines = [ln.strip() for ln in (proc.stderr or proc.stdout or "").splitlines() if ln.strip()]
        detail = lines[-1] if lines else "未知错误"
        raise RuntimeError("读取 compose 配置失败（退出码 %s）：%s" % (proc.returncode, detail[:300]))
    services = [ln.strip() for ln in proc.stdout.splitlines() if ln.strip()]
    return services, {}


def _resolve_app_service(env):
    """确定要 pull/build/重建的 app 服务名，避免 compose 服务不叫 app 时直接失败。"""
    services, images = _compose_config(env)
    if not services:
        raise RuntimeError("compose 文件里没有定义任何服务：%s" % COMPOSE_FILE)
    explicit = os.environ.get("VRA_APP_SERVICE", "").strip()
    if explicit:
        if explicit not in services:
            raise RuntimeError("VRA_APP_SERVICE=%s 不在 compose 服务里（可用：%s）" % (explicit, ", ".join(services)))
        return explicit, services
    if "app" in services:
        return "app", services
    self_service = _detect_self_service()
    others = [name for name in services if name != self_service]
    if len(others) == 1:
        return others[0], services
    image = os.environ.get("VRA_IMAGE", "").strip()
    if image:
        matched = [name for name in (others or services) if (images.get(name) or "").strip() == image]
        if len(matched) == 1:
            return matched[0], services
    named = [name for name in (others or services) if "vibe" in name.lower() or "research" in name.lower()]
    if len(named) == 1:
        return named[0], services
    raise RuntimeError("无法确定 app 服务名（可用服务：%s）；请在 .env 设置 VRA_APP_SERVICE=<服务名>" % ", ".join(services))


def _normalize_version(value):
    return str(value).strip().lstrip("vV")


def _check_image_tag(version):
    """image 模式若把 VRA_IMAGE 固定到了旧版本 tag，明确报错而不是静默拉旧镜像。"""
    if MODE != "image" or not version:
        return
    image = os.environ.get("VRA_IMAGE", "").strip()
    if not image:
        return
    last = image.rsplit("/", 1)[-1]
    if ":" not in last:
        return
    tag = last.rsplit(":", 1)[1]
    if tag in ("latest", "app-latest", "updater-latest"):
        return
    match = re.search(r"(\d+\.\d+\.\d+)$", tag)
    if match and _normalize_version(match.group(1)) != _normalize_version(version):
        raise RuntimeError(
            "VRA_IMAGE 固定为 %s，无法自动跨版本升级到 v%s；请把 .env 中 VRA_IMAGE 改为 ...:app-latest 后重建 updater 再试。"
            % (image, _normalize_version(version))
        )


def _run(label, cmd, env):
    _append("\n$ %s" % label)
    _append("  " + " ".join(cmd))
    proc = subprocess.Popen(
        cmd, cwd=PROJECT_DIR, env=env,
        stdout=subprocess.PIPE, stderr=subprocess.STDOUT,
        text=True, bufsize=1,
    )
    assert proc.stdout is not None
    tail = []
    for line in proc.stdout:
        _append(line)
        if line.strip():
            tail.append(line.strip())
            if len(tail) > 3:
                tail.pop(0)
    code = proc.wait()
    if code != 0:
        detail = tail[-1] if tail else ""
        raise RuntimeError("%s失败（退出码 %s）%s" % (label, code, ("：" + detail[:240]) if detail else ""))


def _read_source_version():
    try:
        with open(os.path.join(PROJECT_DIR, "orchestrator", "package.json"), "r", encoding="utf-8") as fh:
            value = json.load(fh).get("version")
        return str(value) if value else None
    except Exception:
        return None


def _parse_version(value):
    m = re.match(r"^v?(\d{1,6})\.(\d{1,6})\.(\d{1,6})$", str(value or "").strip())
    return tuple(int(m.group(i)) for i in (1, 2, 3)) if m else None


def _image_version(ref):
    """镜像里真实的版本号：优先 OCI 标签，没有就直接读镜像内的 package.json。

    image 模式下这是判断「registry 上的 tag 到底是不是新版本」的唯一依据：
    pull 成功、容器重建成功，都不代表版本变了。
    """
    try:
        out = subprocess.check_output(
            ["docker", "image", "inspect", "--format",
             '{{ index .Config.Labels "org.opencontainers.image.version" }}', ref],
            text=True, stderr=subprocess.DEVNULL, timeout=20,
        ).strip()
        if _parse_version(out):
            return out.lstrip("vV")
    except Exception:
        pass
    try:
        out = subprocess.check_output(
            ["docker", "run", "--rm", "--entrypoint", "cat", ref, "/app/orchestrator/package.json"],
            text=True, stderr=subprocess.DEVNULL, timeout=120,
        )
        return str(json.loads(out).get("version") or "").lstrip("vV") or None
    except Exception:
        return None


def _running_app_version(service, env):
    """当前 app 容器所用镜像的版本号；读不到返回 None。"""
    try:
        cid = subprocess.check_output(
            _compose("ps", "-q", service), cwd=PROJECT_DIR, env=env,
            text=True, stderr=subprocess.DEVNULL, timeout=20,
        ).strip().splitlines()
        if not cid:
            return None
        image_id = subprocess.check_output(
            ["docker", "inspect", "--format", "{{.Image}}", cid[0].strip()],
            text=True, stderr=subprocess.DEVNULL, timeout=20,
        ).strip()
        return _image_version(image_id) if image_id else None
    except Exception:
        return None


def _worker(version):
    try:
        env = os.environ.copy()
        env["GIT_TERMINAL_PROMPT"] = "0"
        if PROJECT:
            env["COMPOSE_PROJECT_NAME"] = PROJECT
        _append("模式：%s；目标版本：%s" % (MODE, version or "最新"))
        _append("compose 文件：%s" % COMPOSE_FILE)
        service, services = _resolve_app_service(env)
        _append("compose 服务：%s（可用：%s）" % (service, ", ".join(services)))
        before = _running_app_version(service, env)
        if before:
            _append("当前运行版本：%s" % before)
        if MODE == "image":
            _check_image_tag(version)
            _run("拉取镜像", _compose("pull", service), env)
            # pull 只保证 tag 拉下来了，不保证 tag 指向新版本。先把镜像里的真实版本读出来，
            # 免得「更新成功」之后页面还是旧版本，却没人知道为什么。
            image_ref = (os.environ.get("VRA_IMAGE", "").strip()
                         or (_compose_config(env)[1].get(service) or ""))
            pulled = _image_version(image_ref) if image_ref else None
            _append("拉到的镜像版本：%s" % (pulled or "读不到"))
            if version and pulled and _parse_version(version) and _parse_version(pulled):
                if _parse_version(pulled) < _parse_version(version):
                    raise RuntimeError(
                        "registry 上 %s 仍是 v%s，不是请求的 v%s；请先构建并推送 v%s 的镜像再升级。"
                        % (image_ref, pulled, version.lstrip("vV"), version.lstrip("vV"))
                    )
            elif version and not pulled:
                _append("提示：读不到镜像版本号，无法确认是否真的升级到 v%s。" % version.lstrip("vV"))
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
            _run("重新构建镜像", _compose("build", "--pull", service), env)
        else:
            raise RuntimeError("VRA_UPDATE_MODE 只能是 source 或 image")
        _run("重建 app 容器", _compose("up", "-d", "--no-deps", "--force-recreate", service), env)
        after = _running_app_version(service, env)
        if after:
            _append("重建后运行版本：%s" % after)
        if version and after and _parse_version(after) and _parse_version(version) \
                and _parse_version(after) < _parse_version(version):
            raise RuntimeError(
                "容器已重建，但版本仍是 v%s，没有升到 v%s；请检查 registry 上的镜像 tag 是否已更新。"
                % (after, version.lstrip("vV"))
            )
        _finish("succeeded", "更新完成，%s 容器已用 v%s 重建。" % (service, after or "新版本"))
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
    print("[updater] listening on :%d（mode=%s project=%s file=%s）" % (PORT, MODE, PROJECT or "auto", COMPOSE_FILE), flush=True)
    server.serve_forever()
    return 0


if __name__ == "__main__":
    sys.exit(main())
