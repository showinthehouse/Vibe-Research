# Docker Compose 部署

镜像里带好 Node 24、Python 3.11 和预构建页面。部署后，页面侧栏底部的版本号可以直接点开升级：app 把请求转给同一 compose 项目里的 `updater` 侧车，侧车拉取或重建镜像后只重建 app 容器；新容器启动后，页面里的版本号来自新镜像中的 `orchestrator/package.json`。

```
浏览器 ── 5930 ──> app（Vite preview + 本机 API）
                      │ /update/apply
                      ▼
                   updater（仅在 compose 网络内，8766）
                      │ docker.sock
                      ▼
               pull / build → 重建 app 容器
```

## 1. 启动

```bash
git clone https://github.com/simonlin1212/Vibe-Research.git
cd Vibe-Research
cp .env.example .env      # 可选；不建 .env 也能用默认值
docker compose up -d --build
docker compose logs app | grep -A3 '远程访问模式'
```

默认是**远程访问模式**（`VRA_REMOTE=1`）：打开日志里带 `?access=…` 的链接。口令首次启动自动生成，保存在 `vibe-data/access.token`，重启后链接不变。也可以：

- 想局域网内直接打开（不做口令校验）：`.env` 里设 `VRA_REMOTE=0`，然后 `docker compose up -d`。
- 想固定口令：设 `VRA_ACCESS_TOKEN`（≥ 32 位，字母、数字、`-`、`_`）。
- 放在 HTTPS 反向代理后面：设 `VRA_PUBLIC_URL=https://vibe.example.com`，访问 cookie 才会带 `Secure`。

数据都在 `./vibe-data`（挂载到容器 `/app/.local`）：配置、对话、台账、研报、运行记录、访问口令。升级重建容器不会动它。备份就是备份这个目录。
访问口令只在**明确是 HTTPS** 时加 `Secure`（部署者给了 `VRA_PUBLIC_URL=https://…`，或反代标了 `X-Forwarded-Proto: https`）。局域网明文 HTTP 直接访问不会加 `Secure`，刷新页面不会丢登录；放到 HTTPS 反代后请设 `VRA_PUBLIC_URL`。

镜像用多阶段构建：builder 装 Python/Node 依赖并构建前端，runtime 只留 Debian bookworm-slim + `python3` + Node 二进制 + venv/构建产物，不带 git、pip、编译工具。Python 依赖里有 glibc 的 manylinux wheel（pandas / mini-racer / curl_cffi），所以没有用 Alpine（musl 会编译或直接跑不起来）；Debian slim 是这套依赖下最小可用的底座。



## 2. 页面内升级

侧栏最下面会显示 `v2.3.0` 这样的版本号；有新版本时旁边有一个圆点。点版本号打开「版本与更新」：

1. **更新到 vX**：调用 `POST /api/update/apply`，侧车开始执行。
2. 对话框每 2.5 秒读一次侧车状态，构建日志会显示在面板里。
3. app 容器重建时页面会短暂断线；新容器可用后页面自动刷新，版本号变成新版本。

升级方式由 `VRA_UPDATE_MODE` 决定：

| 模式 | 侧车执行的命令 | 适用 |
|---|---|---|
| `source`（默认） | `git pull --ff-only` → `docker compose build --pull <app服务>` → `docker compose up -d --no-deps --force-recreate <app服务>` | 部署目录是 git clone，且允许在服务器上构建 |
| `image` | `docker compose pull <app服务>` → `docker compose up -d --no-deps --force-recreate <app服务>` | 已经把镜像推到 registry（GHCR / 私有 registry），服务器只拉镜像 |

侧车自动识别 app 服务名：优先 `VRA_APP_SERVICE`，其次 `app`，否则按镜像名并排除 updater 自己的服务。compose 里 app 服务叫 `vibe-research` 时也能正常升级，不需要改代码；也可以构建前在 `.env` 显式设置 `VRA_APP_SERVICE=vibe-research`。

已经用 CI 推到 registry 时，第一次启动要先拉镜像，避免 Compose 看到 `build:` 去本地构建：

```bash
# .env
# VRA_UPDATE_MODE=image
# VRA_IMAGE=ghcr.io/<owner>/vibe-research:latest

docker compose pull app
docker compose up -d --no-build
```

之后点版本号升级时，侧车只执行 `pull` + 重建 app 容器，不在服务器上编译。

`source` 模式的硬要求：

- `/project`（即宿主机部署目录）里有 `.git`，当前分支有 upstream，且没有会阻止 `pull --ff-only` 的本地改动。
- 服务器能访问 GitHub 和 Docker Hub（`build --pull` 会拉基础镜像）。
- 磁盘和内存够重新构建一次镜像（建议预留 ≥ 2 GB）。构建日志会显示在更新面板里；失败原因也会原样显示。

不想用页面按钮时，手动等价操作：

```bash
# source
git pull --ff-only
docker compose build --pull app
docker compose up -d --no-deps --force-recreate app

# image
docker compose pull app
docker compose up -d --no-deps --force-recreate app
```

## 3. 在 x86 构建机上构建

`Dockerfile` 不绑定架构；在 x86_64 主机上原生构建就是 x86 镜像：

```bash
# 在 192.168.88.10 这类 x86_64 构建机上
cd /opt/vibe-research
docker compose build --pull

# 只构建 app 并强制 amd64（在 arm 主机上需要 buildx + QEMU）
docker buildx build --platform linux/amd64 -t vibe-research:local --load .
```

构建完成后可以导出给离线机器：

```bash
docker save vibe-research:local vibe-research-updater:local | gzip > vibe-research-x86.tar.gz
# 目标机
gunzip -c vibe-research-x86.tar.gz | docker load
```

`docker-compose.yml` 里 app 和 updater 是两个镜像：`vibe-research:local`、`vibe-research-updater:local`（都可用 `VRA_IMAGE` / `VRA_UPDATER_IMAGE` 改名）。

## 4. 环境变量

| 变量 | 默认 | 说明 |
|---|---|---|
| `VRA_PORT` | `5930` | 宿主 / 容器页面端口（两边一致，日志里的链接可直接点） |
| `VRA_DEPLOY_DIR` | 空（取 `$PWD`） | 部署目录的绝对路径；数据默认取 `${VRA_DEPLOY_DIR}/vibe-data`。NAS GUI 建议显式填 |
| `VRA_BIND` | `0.0.0.0` | 宿主监听地址；只在本机用改成 `127.0.0.1` |
| `VRA_REMOTE` | `1` | 1 = 必须带 access 口令；0 = 局域网直接访问 |
| `VRA_ACCESS_TOKEN` | 空 | 固定访问口令；空 = 自动生成到 `vibe-data/access.token` |
| `VRA_PUBLIC_URL` | 空 | HTTPS 反代后的公网根地址 |
| `VRA_UPDATE_CHECK` | `1` | 每天查一次 GitHub 最新正式版；0 = 不联网 |
| `VRA_UPDATE_MODE` | `source` | `source` / `image` |
| `VRA_IMAGE` | `vibe-research:local` | app 镜像名（image 模式填 registry 地址） |
| `VRA_UPDATER_IMAGE` | `vibe-research-updater:local` | 侧车镜像名 |
| `VRA_UPDATE_TOKEN`（见 `.env.example`） | `vra-local-update-token` | app ↔ updater 的内部令牌；侧车端口不发布到宿主机 |
| `TZ` | `Asia/Shanghai` | 容器时区 |

模型 API key 不放在环境变量里：在页面「接入 AI」填写，只存在浏览器 localStorage，随请求发给本机 API。
本机订阅 Agent（Claude Code / Codex / WorkBuddy）默认没有装进容器；要在容器里用，需要自己扩展镜像并在容器内登录。

## 5. 安全边界

- `updater` 挂载了 `/var/run/docker.sock`，等价于宿主机 root 权限；它**不发布端口**，只有同一 compose 网络里的 app 能访问，并且要带内部令牌。
- app 不接触 Docker socket；页面只能触发固定的 pull/build/up 三条命令，不能传任意命令。
- 默认远程访问模式会拦住没有 access 口令的请求。把 5930 直接暴露到公网时，务必保持 `VRA_REMOTE=1` 并用 HTTPS。
- 更新令牌只在 compose 网络内有效；不要把它和访问口令混用，也不要发布 8766 端口。

## 6. 用预构建镜像部署到其他机器

目标机只需要 Docker + Compose。镜像已推到：

| registry | app | updater |
|---|---|---|
| Gitea（项目 `show/Vibe-Research-Docker`） | `git.5hehouse.eu.org/show/vibe-research-docker:app-latest` | `git.5hehouse.eu.org/show/vibe-research-docker:updater-latest` |
| Docker Hub | `macdean8868/vibe-research:latest` | `macdean8868/vibe-research-updater:latest` |

```bash
mkdir -p /opt/vibe-research && cd /opt/vibe-research
# 把仓库里的 deploy/docker-compose.yml 保存成 compose.yaml
cp /path/to/deploy/.env.example .env
# 编辑 .env：NAS 建议填 VRA_DEPLOY_DIR=/volume1/docker/vibe-research
docker compose up -d
docker compose logs app | grep '本机打开'
```

- Gitea registry 拉取报未授权时先 `docker login git.5hehouse.eu.org`；app/updater 用同一个 Gitea 镜像仓库，只是 tag 不同。
- 数据目录默认是 `VRA_DEPLOY_DIR/vibe-data`（宿主机绝对路径）。updater 固定把部署目录挂到 `/project`，数据卷用绝对路径；这样 NAS 上不会出现“容器里找不到 compose 文件”或相对路径跑到 `/project`。从部署目录运行 compose 时 `VRA_DEPLOY_DIR` 默认取 `$PWD`；NAS GUI 里显式填。
- 页面侧栏底部版本号 → 更新：`image` 模式只 `docker compose pull app` + 重建 app 容器，不在目标机编译。
- 要固定版本，把 `:latest` 换成带版本号的 tag（如 `:2.3.0` 或 `:app-2.3.0`）；固定 tag 后页面内请求跨版本更新会直接报错并提示改回 `:latest`，不会静默拉旧镜像。

## 7. 排查

```bash
docker compose ps
docker compose logs -f app
docker compose logs -f updater
```

- **页面打不开 / 401**：用日志里的完整 `?access=…` 链接；或 `cat vibe-data/access.token`。
- **版本号不显示**：`docker compose logs app` 看 API 是否起来了；健康检查访问 `127.0.0.1:8765/health`，需要 `.local/api.token`。
- **点更新后失败**：更新面板会显示侧车日志。常见原因：部署目录不是 git 仓库、`git pull` 被本地改动挡住、GitHub 不可达、磁盘不足。
- **更新后还是旧版本**：确认 `docker compose ps` 里 app 容器是新启动的；`docker compose images app` 看镜像 ID；浏览器强刷一次。
- **想彻底重置**：停掉服务后删除 `vibe-data` 会丢配置、对话和台账；只删 `access.token` 会换新访问链接。
