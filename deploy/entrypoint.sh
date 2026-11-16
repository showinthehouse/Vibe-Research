#!/bin/sh
# 容器入口：幂等初始化数据根，然后交给产品自己的启动器（它同时管理 API 与 Vite preview）。
set -eu
cd /app

# compose 会把未设置的变量展开成空串；产品把「存在但为空」当作填错，这里统一还原成未设置
if [ -z "${VRA_ACCESS_TOKEN:-}" ]; then unset VRA_ACCESS_TOKEN; fi
if [ -z "${VRA_PUBLIC_URL:-}" ]; then unset VRA_PUBLIC_URL; fi

# 数据根固定 /app/.local（compose 挂载 vibe-data 到这里）；第一次启动生成 config.json
node orchestrator/src/init.ts --python /opt/venv/bin/python >/dev/null

# 页面端口由 compose 传入，映射到宿主的同一个端口，日志里打印的链接才和用户实际访问的一致
set -- --prebuilt --no-open --port "${VRA_UI_PORT:-5930}" --api-port 8765

# 远程访问模式（默认）：页面必须带 access 链接；口令未配置时由启动器生成到 .local/access.token
case "${VRA_REMOTE:-0}" in
  1|true|TRUE|yes|YES) set -- "$@" --remote ;;
esac
if [ -n "${VRA_PUBLIC_URL:-}" ]; then
  set -- "$@" --public-url "${VRA_PUBLIC_URL}"
fi

exec node orchestrator/src/startup.ts "$@"
