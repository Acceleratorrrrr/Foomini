# Foomini Cast Server v2.3.0 — 飞牛 fnOS (Wyse 5070) + 异地完整听歌部署指南

把 Foomini 网播服务端放到 **Dell Wyse 5070 + 飞牛 fnOS** 上 24 小时低功耗运行后，不论在家还是出差/过节回家，**手机 App** 与 **异地电脑完整版 Foomini (`Foomini-Remote-Portable.zip`)** 都能接收到与家里主力电脑 **100% 一致的歌单目录、480 点响度曲线（含 4 频段频谱与副歌判决）、缓存/内嵌歌词（含 `0.1s` 延迟与纯音乐标记）**，并默认保持 **严格只读不回写**。

---

## 一、核心升级亮点 (v2.3.0)

1. **默认严格只读 + 可控服务端后门**
   - 所有远端写入接口（红心切换、写歌词、改延迟/纯音乐、重载曲库、启动预热）默认返回 `403 READ_ONLY_MODE`。
   - 仅当你在服务端显式配置 `FOOMINI_WRITE_KEY` 并在客户端填入对应密钥，或在 NAS 本机管理台手动点击「临时开放写入 30 分钟」时才会放行写入。
2. **歌单 / 波形 / 歌词 100% 跨平台一致**
   - **歌单**：支持多盘符 `FOOMINI_PATH_MAPS` + 目录尾段兜底恢复、自动过滤隐藏歌单 `[Foomini 红心]`、原生支持单文件内嵌 CUE（FLAC/TAK 等）精确分轨切片。
   - **响度曲线**：启动时按桌面 `.foomini-audio-cache/*.json` 内容建立跨平台路径索引，彻底消除 Windows→Linux 路径哈希不一致问题；支持 NAS 闲时后台一键预热全库波形，异地切歌毫秒出曲线。
   - **缓存歌词**：补齐 FLAC/MP3/WAV/DSF/M4A/APEv2 **音频内嵌歌词**提取 + 完整同步桌面 `config.sqlite` 中的**纯音乐标记 / `0.1s` 延迟偏移 / 外置词优先 / 手动副歌覆盖表**。
3. **异地流畅度 & EasyTier 专项调优**
   - 服务端自动过滤 EasyTier / Tailscale / Docker 虚拟网卡，绝不干扰家里局域网投屏 HiFiMAN EF499。
   - 新增 **`mode=opus`（256k Ogg/Opus，省 95%+ 流量）** 与 **`mode=flac`（无损压缩，省 50% 流量）**，配合 `GET /api/ping` 维持对称 NAT 映射不老化。

---

## 二、飞牛 fnOS 部署步骤

### 方式 1（推荐）：Docker Compose
1. 把整个 `FoominiCast-NAS` 目录上传到飞牛，例如 `/vol1/1000/docker/foomini-cast/`。
2. 音乐库归档规划（对应电脑多盘符）：
   ```text
   /vol1/1000/music/
   ├── main/    ← G:\music
   ├── baidu/   ← F:\BaiduNetdiskDownloads
   ├── qmusic/  ← H:\Qmusic
   └── xunlei/  ← G:\迅雷下载
   ```
3. 编辑 `docker-compose.yml`：
   - 确认音乐目录挂在 `/music:ro`，保持 `network_mode: host`。
   - 取消 `FOOMINI_PROFILE_DIR=/foomini/profile`、`FOOMINI_PATH_MAPS=...` 与 `./foomini:/foomini:ro` 的注释。
4. 电脑上双击运行 **`Sync-Foomini-To-NAS.bat`**，把歌单、红心、歌词、波形缓存与索引增量同步到 `./foomini/profile`。
5. 在飞牛 Docker Compose 中点击**构建并启动**（或 `docker compose up -d --build`）。
6. 首次启动后，在 NAS 本机或带 Write-Key 访问 `http://<NAS_IP>:18499` 点击**「后台预热波形」**，利用闲时预生成全库 480 点响度曲线。

### 方式 2（备选）：零 Docker 原生 `systemd`
```bash
cd /vol1/1000/docker/foomini-cast
sudo bash install-native-fnos.sh /vol1/1000/music /vol1/1000/docker/foomini-cast/foomini/profile "G:\music=/vol1/1000/music/main;F:\BaiduNetdiskDownloads=/vol1/1000/music/baidu;H:\Qmusic=/vol1/1000/music/qmusic;G:\迅雷下载=/vol1/1000/music/xunlei"
```

---

## 三、EasyTier 异地组网调优建议

- **飞牛 NAS 端**：参考附带的 **`easytier-fnos-sample.toml`**，开启：
  - `enable_quic_proxy = true`（QUIC+BBR 改善弱网丢包与拖动卡顿）
  - `mtu = 1280`（避免 4G/5G 与 PPPoE 封装分片黑洞）
  - `disable_ipv6 = false`（优先 IPv6 P2P 直连跑满家宽上行）
  - 在飞牛宿主机限制 `tun0` 仅放行 `18499/tcp`，防止非信任节点访问 NAS 管理口。
- **Android 手机端**：
  - 打开新版 `Foomini-Android.apk` → 右上角连接设置：
    - 局域网地址填 `http://<NAS局域网IP>:18499`
    - 异地地址填 `http://10.126.126.1:18499`（NAS 的 EasyTier IP）
    - 音质选「智能音质（局域网 WAV / 异地 FLAC 无损）」或弱网选「省流 Opus 256k」
    - **后门写入密钥留空即默认严格只读**。
  - 在手机系统设置里给 EasyTier 与 Foomini 开启电池「无限制」+ 多任务加锁。
- **出差 / 过节回家其他电脑（完整桌面版 Foomini）**：
  - 直接解压 **`G:\Foomini-Remote-Portable.zip`** 到任意电脑（内置完整 foobar2000 + ASIO/WASAPI/DSD + BSP 平铺 + 沉浸歌词 + 桌面歌词 + 迷你浮窗）。
  - 把官方 `easytier-core.exe` 放到包内 `EasyTier\` 目录并双击 **`Start-EasyTier-NoTun.bat`**（免管理员权限、免虚拟网卡、**与 Clash/Mihomo 100% 不冲突**，自动映射至 `127.0.0.1:18499`）。
  - 启动 `foobar2000.exe` 即自动进入**远程只读接收模式**；平时在顶栏点击**「选择库 ▾」**可随时在「本地曲库」与「远程服务端库」之间一键来回切换！
