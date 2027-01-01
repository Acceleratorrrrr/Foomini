# Foomini Cast Server v2.2.0 — 飞牛 fnOS / Wyse 5070 (x86_64) Dockerfile
# 预编译的 .NET 8 linux-x64 自包含程序直接打入镜像，NAS 上构建无需外网拉取 NuGet 依赖，约 20 秒完成。
FROM debian:bookworm-slim

ENV TZ=Asia/Shanghai \
    DEBIAN_FRONTEND=noninteractive \
    DOTNET_SYSTEM_GLOBALIZATION_INVARIANT=false \
    ASPNETCORE_ENVIRONMENT=Production

# 切换国内阿里云 Debian 镜像源（如失败自动回退官方源），安装音频转码、SQLite 与 ICU 编码库
RUN set -eux; \
    if [ -f /etc/apt/sources.list.d/debian.sources ]; then \
        sed -i 's|deb.debian.org|mirrors.aliyun.com|g; s|security.debian.org|mirrors.aliyun.com|g' /etc/apt/sources.list.d/debian.sources; \
    elif [ -f /etc/apt/sources.list ]; then \
        sed -i 's|deb.debian.org|mirrors.aliyun.com|g; s|security.debian.org|mirrors.aliyun.com|g' /etc/apt/sources.list; \
    fi; \
    apt-get update && apt-get install -y --no-install-recommends \
        ffmpeg \
        flac \
        opus-tools \
        libsqlite3-0 \
        libicu72 \
        ca-certificates \
        tzdata \
    && ln -snf /usr/share/zoneinfo/$TZ /etc/localtime && echo $TZ > /etc/timezone \
    && rm -rf /var/lib/apt/lists/*

WORKDIR /app
COPY app-linux-x64/ /app/
RUN chmod +x /app/FoominiCast

# 准备默认挂载点
RUN mkdir -p /music /data /foomini /lyrics

EXPOSE 18499/tcp
EXPOSE 18499/udp

ENTRYPOINT ["/app/FoominiCast"]
