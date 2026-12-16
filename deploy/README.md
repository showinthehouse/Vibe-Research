# 预构建镜像部署

目标机器只需要 Docker + Compose 插件，不需要 Node / Python / git。

```bash
mkdir -p /opt/vibe-research && cd /opt/vibe-research
# 从仓库复制这两个文件（或直接保存本目录内容）
#   compose.yaml
#   .env.example → .env
cp .env.example .env
# 改 .env：VRA_DEPLOY_DIR 建议填本目录的绝对路径（NAS GUI 不会设置 PWD）
docker compose up -d
docker compose logs app | grep '本机打开'
```

默认镜像（Gitea 项目 `show/Vibe-Research-Docker` 下的同一镜像仓库）：

- app：`git.5hehouse.eu.org/show/vibe-research-docker:app-latest` / `:app-2.3.0`
- updater：`git.5hehouse.eu.org/show/vibe-research-docker:updater-latest` / `:updater-2.3.0`

Docker Hub 备选：`macdean8868/vibe-research:latest`、`macdean8868/vibe-research-updater:latest`

Gitea registry 登录（如果拉取时报未授权）：

```bash
docker login git.5hehouse.eu.org
```

数据目录默认是部署目录旁边的 `vibe-data`，实际传给 Docker 的是宿主机绝对路径：

```text
${VRA_DEPLOY_DIR}/vibe-data
```

updater 固定把部署目录挂到容器的 `/project`，数据卷用上面的绝对路径，所以不会出现 NAS 上“容器里找不到 compose 文件 / 相对路径跑到 /project”的问题。

- 从部署目录运行 `docker compose` 时，`VRA_DEPLOY_DIR` 可留空，默认取 `$PWD`。
- 用 NAS 的 Compose GUI 部署时不会设置 `PWD`，在 `.env` 里显式填写，例如 `VRA_DEPLOY_DIR=/volume1/docker/vibe-research`。
- 默认 compose 文件名是 `compose.yaml`（updater 用 `/project/compose.yaml`）。如果你的文件叫 `docker-compose.yml`，在 `.env` 加 `VRA_COMPOSE_FILE=/project/docker-compose.yml`；未配置时 updater 也会按 `compose.yaml` → `compose.yml` → `docker-compose.yml` 自动查找。
- 想换数据位置再设 `VRA_DATA_DIR`（绝对路径）。
- app 服务默认按 `VRA_APP_SERVICE` → `app` → 镜像/自身服务自动识别；旧部署里 compose 服务叫 `vibe-research` 也能直接升级，也可以在 `.env` 显式写 `VRA_APP_SERVICE=vibe-research`。

页面侧栏底部的版本号点开即可升级；`VRA_UPDATE_MODE=image` 时 updater 只执行：

```bash
docker compose pull app
docker compose up -d --no-deps --force-recreate app
```

固定版本就把 `:latest` 换成 `:app-2.3.0` 这类版本 tag；固定后页面请求跨版本升级会明确报错并提示改回 `:app-latest`，不会静默拉旧镜像。
