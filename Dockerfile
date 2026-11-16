# syntax=docker/dockerfile:1.7
# 多阶段：builder 装 Python/Node 依赖并构建前端；runtime 只保留运行所需的
# Debian slim + python3 + Node 二进制 + venv/构建产物，不带 git、pip、编译工具。
# 注意：Python 依赖里有 glibc 的 manylinux wheel（pandas / mini-racer / curl_cffi），
# 不能用 Alpine(musl)，所以最小可用底座是 Debian bookworm-slim。
FROM node:24-bookworm-slim AS builder

ARG VRA_BUILD_VERSION=dev
LABEL org.opencontainers.image.title="Vibe Research" \
      org.opencontainers.image.description="A 股、美股、港股的投研工作台" \
      org.opencontainers.image.version="${VRA_BUILD_VERSION}" \
      org.opencontainers.image.source="https://github.com/simonlin1212/Vibe-Research"

ENV DEBIAN_FRONTEND=noninteractive \
    PYTHONUNBUFFERED=1 \
    PYTHONDONTWRITEBYTECODE=1 \
    PIP_NO_CACHE_DIR=1 \
    VRA_LAN=1 \
    VRA_PREVIEW_HOST=0.0.0.0

# builder 需要 python3/venv/pip 与源码打包工具；这些不会进最终镜像
RUN apt-get update \
 && apt-get install -y --no-install-recommends ca-certificates git python3 python3-venv python3-pip tini \
 && rm -rf /var/lib/apt/lists/*

WORKDIR /app

# Python 取数层依赖
COPY .agents/skills/data-access/scripts/requirements.txt /tmp/requirements.txt
RUN python3 -m venv /opt/venv \
 && /opt/venv/bin/pip install --upgrade pip \
 && /opt/venv/bin/pip install -r /tmp/requirements.txt

# Node 依赖（单独一层，源码改动不触发重装）
COPY orchestrator/package.json orchestrator/package-lock.json orchestrator/
COPY desktop/package.json desktop/package-lock.json desktop/
RUN npm ci --prefix orchestrator --no-audit --no-fund \
 && npm ci --prefix desktop --no-audit --no-fund

# 源码 + 前端产物
COPY . .
RUN npm run build --prefix desktop \
 && chmod +x deploy/entrypoint.sh

# ---------------------------------------------------------------------------
# 运行时：debian bookworm-slim + 最小运行时依赖（约 90 MB 底座）
# ---------------------------------------------------------------------------
FROM debian:bookworm-slim AS runtime

ARG VRA_BUILD_VERSION=dev
LABEL org.opencontainers.image.title="Vibe Research" \
      org.opencontainers.image.description="A 股、美股、港股的投研工作台" \
      org.opencontainers.image.version="${VRA_BUILD_VERSION}" \
      org.opencontainers.image.source="https://github.com/simonlin1212/Vibe-Research"

ENV DEBIAN_FRONTEND=noninteractive \
    PYTHONUNBUFFERED=1 \
    PYTHONDONTWRITEBYTECODE=1 \
    VRA_LAN=1 \
    VRA_PREVIEW_HOST=0.0.0.0

# python3 必须来自同一个 Debian 版本：builder 里的 venv 指向 /usr/bin/python3。
# libstdc++6 给 Node 二进制；libgomp1/libgfortran5/tzdata 给 numpy/pandas。
RUN apt-get update \
 && apt-get install -y --no-install-recommends \
      ca-certificates libstdc++6 libgomp1 libgfortran5 libbz2-1.0 liblzma5 zlib1g python3 tini tzdata \
 && rm -rf /var/lib/apt/lists/*

WORKDIR /app

# builder 里只装一次，这里是最终体积的全部来源
COPY --from=builder /usr/local/bin/node /usr/local/bin/node
COPY --from=builder /opt/venv /opt/venv
COPY --from=builder /app /app

EXPOSE 5930

HEALTHCHECK --interval=30s --timeout=5s --start-period=60s --retries=5 \
  CMD node -e "const fs=require('fs');fetch('http://127.0.0.1:8765/health',{headers:{Authorization:'Bearer '+fs.readFileSync('/app/.local/api.token','utf8').trim()}}).then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"

ENTRYPOINT ["/usr/bin/tini", "--"]
CMD ["/app/deploy/entrypoint.sh"]
