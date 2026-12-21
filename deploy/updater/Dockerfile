# 更新侧车：docker CLI + compose 插件 + git + Python 标准库 HTTP 服务。
# 只挂 docker.sock 和项目目录；不对外发布端口，只有同一 compose 网络里的 app 能访问。
FROM docker:27-cli

# 与 app 用同一个构建参数，这样 `docker image inspect` 能直接核对版本；
# CI 的 docker-image.yml 对两个镜像都传了 VRA_BUILD_VERSION。
ARG VRA_BUILD_VERSION=dev
LABEL org.opencontainers.image.title="Vibe Research Updater" \
      org.opencontainers.image.description="Vibe Research 页面内升级侧车" \
      org.opencontainers.image.version="${VRA_BUILD_VERSION}" \
      org.opencontainers.image.source="https://github.com/simonlin1212/Vibe-Research"

RUN apk add --no-cache python3 git

COPY updater.py /updater/updater.py

EXPOSE 8766

HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD python3 -c "import urllib.request; urllib.request.urlopen('http://127.0.0.1:8766/health', timeout=3)"

CMD ["python3", "/updater/updater.py"]
