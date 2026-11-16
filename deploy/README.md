# 预构建镜像部署

目标机器只需要 Docker + Compose 插件，不需要 Node / Python / git。

```bash
mkdir -p /opt/vibe-research && cd /opt/vibe-research
# 从仓库复制这两个文件（或直接保存本目录内容）
#   docker-compose.yml
#   .env.example → .env
cp .env.example .env
# 改 .env：VRA_DEPLOY_DIR 建议填本目录的绝对路径（NAS GUI 不会设置 PWD）
docker compose up -d
docker compose logs app | grep '本机打开'
```

默认镜像（Gitea 项目 `show/Vibe-Research-Docker` 下的同一镜像仓库）：

- app：`git.5hehouse.eu.org/show/vibe-research-docker:app-latest` / `:app-2.2.8`
- updater：`git.5hehouse.eu.org/show/vibe-research-docker:updater-latest` / `:updater-2.2.8`

Docker Hub 备选：`macdean8868/vibe-research:latest`、`macdean8868/vibe-research-updater:latest`

Gitea registry 登录（如果拉取时报未授权）：

```bash
docker login git.5hehouse.eu.org
```

数据目录用相对路径 `./vibe-data`，就在 compose 文件旁边。为了让 updater 在容器里重新渲染时解析到同一个宿主机目录，compose 会把 `VRA_DEPLOY_DIR` 按**同一个绝对路径**挂进 updater：

- 从部署目录运行 `docker compose` 时，`VRA_DEPLOY_DIR` 可留空，默认取 `$PWD`。
- 用 NAS 的 Compose GUI 部署时不会设置 `PWD`，在 `.env` 里显式填写，例如 `VRA_DEPLOY_DIR=/volume1/docker/vibe-research`。

页面侧栏底部的版本号点开即可升级；`VRA_UPDATE_MODE=image` 时 updater 只执行：

```bash
docker compose pull app
docker compose up -d --no-deps --force-recreate app
```

固定版本就把 `:latest` 换成 `:2.2.8`；固定版本后页面内“更新”只会重新拉同一个 tag，不会自动跨版本。
