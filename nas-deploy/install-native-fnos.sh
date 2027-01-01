#!/usr/bin/env bash
# Foomini Cast Server v2.3.0 — 飞牛 fnOS / Debian 12 零 Docker 原生 systemd 一键安装脚本
# 适合 Wyse 5070：不经过 Docker，常驻内存仅约 40MB，原生享有 host 网络（UDP 发现 + EF499 DLNA 直推）
#
# 用法：
#   sudo bash install-native-fnos.sh /vol1/1000/music
#   (可选第二个参数：同步过来的 foomini profile 目录，例如 /vol1/1000/foomini/foomini/profile)

set -euo pipefail

if [ "$(id -u)" -ne 0 ]; then
  echo "[错误] 请使用 root / sudo 权限运行，例如：sudo bash install-native-fnos.sh /vol1/1000/music"
  exit 1
fi

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
MUSIC_DIR="${1:-/vol1/1000/music}"
PROFILE_DIR="${2:-}"
PATH_MAPS="${3:-D:\\Music=${MUSIC_DIR}}"
INSTALL_DIR="/opt/foomini-cast"
DATA_DIR="/var/lib/foomini-cast"

if [ ! -f "${SCRIPT_DIR}/app-linux-x64/FoominiCast" ]; then
  echo "[错误] 未找到 ${SCRIPT_DIR}/app-linux-x64/FoominiCast，请确保完整上传了 FoominiCast-NAS 文件夹！"
  exit 1
fi

echo "==> [1/4] 安装系统运行依赖 (ffmpeg, flac, libsqlite3-0, libicu72)..."
apt-get update
apt-get install -y --no-install-recommends ffmpeg flac opus-tools libsqlite3-0 libicu72 ca-certificates

echo "==> [2/4] 复制程序到 ${INSTALL_DIR}..."
mkdir -p "${INSTALL_DIR}" "${DATA_DIR}"
rm -rf "${INSTALL_DIR:?}"/*
cp -a "${SCRIPT_DIR}/app-linux-x64/." "${INSTALL_DIR}/"
chmod +x "${INSTALL_DIR}/FoominiCast"

echo "==> [3/4] 生成 systemd 服务 (/etc/systemd/system/foomini-cast.service)..."
cat > /etc/systemd/system/foomini-cast.service <<EOF
[Unit]
Description=Foomini Cast Hi-Fi Streaming Server v2.3.0
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
WorkingDirectory=${INSTALL_DIR}
ExecStart=${INSTALL_DIR}/FoominiCast
Restart=always
RestartSec=3
Environment=DOTNET_SYSTEM_GLOBALIZATION_INVARIANT=false
Environment=TZ=Asia/Shanghai
Environment=FOOMINI_NAME=Foomini · 飞牛NAS
Environment=FOOMINI_PORT=18499
Environment=FOOMINI_MUSIC_DIRS=${MUSIC_DIR}
Environment=FOOMINI_DATA_DIR=${DATA_DIR}
EOF

if [ -n "${PROFILE_DIR}" ]; then
  cat >> /etc/systemd/system/foomini-cast.service <<EOF
Environment=FOOMINI_PROFILE_DIR=${PROFILE_DIR}
Environment=FOOMINI_PATH_MAPS=${PATH_MAPS}
EOF
fi

cat >> /etc/systemd/system/foomini-cast.service <<EOF

[Install]
WantedBy=multi-user.target
EOF

echo "==> [4/4] 启动并设置开机自启..."
systemctl daemon-reload
systemctl enable --now foomini-cast
sleep 2
systemctl --no-pager --full status foomini-cast || true

LAN_IP="$(hostname -I 2>/dev/null | awk '{print $1}')"
echo ""
echo "============================================================"
echo "  Foomini Cast 已成功运行在飞牛 NAS 上！"
echo "  Web 管理面板: http://${LAN_IP:-<NAS_IP>}:18499"
echo "  查看实时日志: sudo journalctl -u foomini-cast -f"
echo "  修改配置后重启: sudo systemctl restart foomini-cast"
echo "============================================================"
