<div align="center">

# Foomini

**面向 foobar2000 x64 的现代毛玻璃 WebView2 音频前端 · 跨平台 Hi-Fi 网播与 Android 客户端**

[![Version](https://img.shields.io/badge/version-v2.1.0--beta.1-4f88f0?style=flat-square)](../../releases)
[![License](https://img.shields.io/badge/license-MIT-2ea043?style=flat-square)](./LICENSE)
[![foobar2000](https://img.shields.io/badge/foobar2000-v2.0+%20x64-6e7681?style=flat-square)](https://www.foobar2000.org/)
[![Android](https://img.shields.io/badge/Android-USB%20独占%20%2B%20DLNA-3ddc84?style=flat-square)](#方式三安装-android-客户端)
[![CastServer](https://img.shields.io/badge/FoominiCast-.NET%208%20%7C%20PC%20%26%20NAS-8b5cf6?style=flat-square)](#方式四部署-nas--linux-网播服务端可选)

纯原生 HTML / CSS / JavaScript 零构建桌面端 · 艺术滚动歌词与声学副歌引擎 · 按封面归类的 3D 专辑书架 · 全链路无损网播生态

</div>

---

## 界面预览

### 沉浸模式「艺术滚动歌词 v2」（光学景深 · 逐字羽化扫光 · 副歌提亮渐变 · 纯低频呼吸背景）
![Immersive Artistic Lyrics](./docs/screenshots/05-immersive-artistic.png)

### 「专辑探索」3D 磨砂玻璃书架 & 收藏夹（按视觉封面去重归并 · 深/浅双色 · 共享元素 FLIP 详情页）
| 深色 3D 玻璃书架（含置顶收藏架） | 浅色通透书架 |
| :---: | :---: |
| ![Album Explorer Dark](./docs/screenshots/06-album-explorer-dark.png) | ![Album Explorer Light](./docs/screenshots/07-album-explorer-light.png) |

### 桌面端主界面（深色毛玻璃 · 浅色通透 · 一级设置中心）
| 深色毛玻璃模式（96 kHz / 24-bit Hi-Res） | 浅色通透模式（DSD64 Hi-Res） |
| :---: | :---: |
| ![Foomini Dark Mode](./docs/screenshots/01-dark-mode.png) | ![Foomini Light Mode](./docs/screenshots/02-light-mode.png) |

### Foomini Android 客户端（USB 硬件独占 DAC · 局域网/异地网播 · 多源逐字搜词）
| 极简毛玻璃播放页（USB 独占 & 响度波形） | 长按歌词呼出「歌词匹配与延迟」 |
| :---: | :---: |
| ![Android Player](./docs/screenshots/08-android-player.png) | ![Android Lyrics Sheet](./docs/screenshots/09-android-lyrics.png) |

---

## v2.1.0 核心特性总览

### 1. 精准逐字歌词引擎全面升级（`lyrics-core.js` + `lyrics.js`）
- **并行多源搜词 + 综合评分择优**：多源接口采用 `Promise.allSettled` + 单源超时并行查询，按「歌名/歌手归一化相似度 + 时长差门控（过滤 Live/Remix 错配）+ 格式权重（真逐字 >> 逐行、双语加分）」统一打分排序；手动搜词列表直观展示逐字/逐行/双语标签与时长差。
- **接入 AMLL TTML 逐字源**：原生 `DOMParser` 解析开源 AMLL TTML DB 的逐字时间轴、双语翻译、罗马音、和声（`x-bg`）与对唱分轨（`agent`），带缓存与网络异常静默降级。
- **跨源翻译贴合 & 伪逐字估算兜底**：最优真逐字源缺少翻译时，自动从同批高分候选中按 `±250 ms` 时间容差贴合翻译轨且不破坏主轨逐字时间；纯逐行 LRC 自动按行时长与字长权重估算伪逐字扫光，主界面与桌面歌词均平滑自然。
- **手动保存自动替换原词 + 延迟微调记忆**：手动选用并保存更佳歌词时，自动覆盖替换原内嵌标签或缓存目录中的旧歌词；支持 `0.1s` 步进手动调整延迟并持久化写入 `[offset:]`。

### 2. 沉浸模式「艺术滚动歌词 v2」& 智能副歌判决引擎 v4（`audio-analyzer.js`）
- **艺术化排版与光学景深**：上下缘柔光羽化、按距当前行远近的轻量 `text-shadow` 光学虚化（悬停或滚轮即刻清晰）、切行涟漪弹簧过渡、逐字羽化扫光、拖音长尾上浮、超过 `4.5s` 间奏自动浮现呼吸三点倒数；支持现代无衬线 / 文艺衬线 / 清雅楷体及罗马音切换、对唱左右分栏、和声上浮、当前行中文译文加粗；可在设置中一键切换「艺术质感 / 经典清晰」。
- **平滑形态切换**：普通模式 ↔ 沉浸模式具备专辑封面 FLIP 飞入/缩回过渡；人声曲目 ↔ 纯音乐之间平滑切换居中大封面形态，纯音乐时黑胶环绕频谱适度增强。
- **策略 A 全格式音频剖析 + 副歌判决引擎 v4 + 右键手标副歌**：
  - 首次打开曲目即独立于歌词提取并磁盘缓存 480 点 RMS 波形与 4 频段 FFT 声学特征，全兼容单文件 FLAC/WAV/MP3、外置/内嵌 `.cue` 分轨、TAK/APE 及 `.dsf/.dff` DSD。
  - **声学与歌词脱钩评分**：结合响度、频谱结构相似度与滑窗子序列匹配，大幅提升「换词不重复副歌」识别率；深色模式下副歌段自动叠加提亮宝石渐变与氛围光。
  - **右键手动标记副歌**：沉浸模式右键（触控长按）任意歌词即可单句或整段切换副歌状态或恢复自动判断，已保存歌词持久记忆。
- **纯低频呼吸缩放 & 一次性预模糊静态纹理（极低 CPU/GPU 占用）**：
  - 严格锁定 `30–98 Hz` 纯低频段，采用未平滑原始 FFT 正向瞬态通量 + 低频/中高频占比门控 + 陡峭响度滚降，人声/吉他/军鼓零误触、弱低频不夸张、高响度压缩副歌依然保有清晰的底鼓呼吸律动；原生 DSD (`ASIO+DSD`) 实时频谱静音时自动使用已解码音频轮廓无缝驱动可视化。
  - 切歌或调节模糊/亮度滑块时将背景封面**一次性烘焙为无损预模糊静态纹理**并撤除实时 CSS `filter: blur()`，播放与缩放全程 `filter: none`，每帧 **0 次**全屏模糊着色器计算。

### 3. 「专辑探索」3D 磨砂玻璃书架 & 收藏夹（`album-explorer.js`）
- **按视觉封面去重归类**：抛弃传统易重复的“按专辑名分组”，改为在复用 `16×16` Canvas 上计算封面 **64-bit 感知 dHash + 4×4 RGB 色彩签名**（带持久化缓存，二次打开毫秒级瞬出）。同一封面的多碟（`Disc 1 / Disc 2`）或异名附加发行自动归并为单张唱片（附 `N 辑合一` 角标与详情页子专辑分组头），同目录不同封面的单曲独立成册，无封面曲目自动隔离至 `无封面` 筛选。
- **书架、收藏架与丝滑动画**：顶栏「探索」与沉浸 HUD「专辑探索」双入口（支持 `Alt+E` 与分层 `Esc`）；支持 3D 磨砂玻璃书架 / 画廊网格切换、一键 `★` 置顶至顶部「★ 我的专辑收藏架」、搜索 / 筛选（收藏夹 / 含红心 / Hi-Res / 无封面）/ 排序 / `🎲 漫游`；点击封面通过纯 GPU **1:1 共享元素 FLIP 动画**平滑飞入详情页（支持 `← / →` 唱片翻页）；完整支持本地 CUE 分轨播放与远程 NAS 曲库。

### 4. Foomini 跨平台网播生态（PC / NAS / 桌面远程模式 / Android 客户端）
- **桌面端免 UAC 一键启停 & 远程只读接收模式（`remote-client.js`）**：
  - 在「设置 → 网播与投放」中可免 UAC 一键后台静默启停本地 `FoominiCast` 服务并可选随软件自启。
  - 顶栏新增「选择库 ▾」，支持在「本地曲库」与「远程 NAS / 服务端只读曲库」间一键切换（支持局域网 + EasyTier 异地双地址、无损 FLAC / 原码 / 省流 Opus / WAV 音质切换），在异地电脑上依然完整享有本机 foobar2000 的 ASIO/WASAPI/DSD 输出、频谱、沉浸歌词、桌面词、迷你浮窗与专辑探索，且默认严格只读保护曲库。
- **跨平台服务端（`cast-server/` & `nas-deploy/`）**：基于 .NET 8 Kestrel，同时支持 Windows PC（直读 foobar2000 媒体库/歌单/红心/歌词/波形）与 Linux / 飞牛 fnOS NAS（支持零 foobar2000 独立文件夹扫描模式与混合同步模式、原生 `.dsf/.dff` DoP 24-bit 封装、CUE 分轨切片、EasyTier 异地穿透与默认严格只读保护）。
- **Foomini Android 客户端（`android/`）**：
  - 现代极简毛玻璃 WebView 界面，支持局域网与异地双地址自动探测、无损 FLAC / 原码 / Opus 256k 音质切换与 480 点波形进度条。
  - **C++20 原生 USB 硬件独占 DAC 引擎**（Linux `usbdevfs` UAC1/UAC2 异步反馈、满电平直出、DoP DSD64/128）+ Android 14+ `Bit-Perfect` 双引擎独占输出；内置纯 Kotlin UPnP/DLNA 控制点支持一键投放到网络解码器/功放（支持无缝切歌与息屏前台服务续播）。
  - **内置与桌面端同源的多源歌词引擎**：支持并行多源精准自动搜词与跨源翻译，单击封面进入歌词、单击歌词返回封面、长按歌词呼出「歌词匹配与延迟」面板（支持 `0.1s` 延迟微调记忆、手动搜词预览/选用并本地缓存覆盖服务端旧词）。

### 5. 桌面端基础体验延续
- **BSP 无重叠自适应平铺布局**、**独立置顶毛玻璃迷你悬浮窗**、**独立透明鼠标穿透桌面歌词**、**「所有单曲」全曲聚合库与红心后端对齐播放**、**内嵌音画同步视频播放器**、**WAV UTF-16LE 无损写标 / 只读自动解锁 / 无标曲目按文件名自动补全标签**、**一级快捷设置中心（输出 / SACD / DSP / 浮窗与沉浸 / 网播与投放）**、**Sony Hi-Res Audio 小金标（PCM ≥ 24-bit / 48 kHz 或 DSD）** 及 **手机串流触控适配模式**。

---

## 安装与使用

### 方式一：Windows 桌面端绿色便携整合包（开箱即用，推荐）
1. 前往本仓库 [Releases](../../releases) 下载 **`Foomini-Portable-v2.1.0-beta.1.zip`**。
2. 解压至任意常规本地目录（例如 `D:\Foomini\`）。
3. 双击运行 **`foobar2000.exe`** 即可使用（已默认启用官方原版 `foo_ui_webview2 v2.3.0`、内置 `FoominiCast` Windows 网播服务并完成隐私脱敏清理）。

### 方式二：安装到你已有的 foobar2000 x64
1. 确保已安装 **foobar2000 v2.0+ (x64)** 与 **`foo_ui_webview2 v2.3.0+`** 组件（可选搭配 `foo_uie_eslyric`、`foo_input_sacd`、`foo_dsd_processor`、`foo_out_asio+dsd`、`foo_out_wasapis`）。
2. 从 [Releases](../../releases) 下载轻量前端皮肤包 **`Foomini-UI-v2.1.0-beta.1.zip`**。
3. 将 `webview-ui/default/` 完整覆盖到你的 foobar2000 配置目录 `profile/webview-ui/default/`，在 `参数选项 → 显示 → 用户界面模块` 中切换为 **WebView2** 并重启即可。

### 方式三：安装 Android 客户端
1. 从 [Releases](../../releases) 下载 **`Foomini-Android-v2.1.0-beta.1.apk`** 安装到 Android 8.0+ 手机（支持 `arm64-v8a` / `armeabi-v7a`）。
2. 在桌面端 Foomini 打开 **设置 → 网播与投放 → 开启网播服务**（或连接已部署的 NAS 服务端）。
3. 在手机端填写局域网/异地服务端地址或点击自动发现，即可连接播放、切换 USB 独占 DAC 或投放至局域网 DLNA 设备。

### 方式四：部署 NAS / Linux 网播服务端（可选）
1. 从 [Releases](../../releases) 下载 **`Foomini-Cast-NAS-v2.1.0-beta.1.zip`**（含自包含 `app-linux-x64`、Docker 编排与飞牛 fnOS / Debian 原生 systemd 安装脚本）。
2. 参照包内 `README-fnOS.md` 选择 Docker Compose 或 `sudo bash install-native-fnos.sh /你的音乐目录` 一键启动，访问 `http://<NAS_IP>:18499` 进入管理台。

---

## 常见问题（FAQ）

<details>
<summary><b>使用原生 DSD 输出播放 DSD 音乐时，频谱与低频律动会动吗？</b></summary>

v2.1.0 已内置 **DSD 频谱与低频律动无缝兜底**：当检测到实时可视化流静音超过 `650 ms` 时，自动调用本地已解码缓存的音频频段轮廓驱动频谱与背景呼吸。若希望获取实时最高精度 PCM 频谱，仍可在 **设置 → SACD → 打开原生 SACD 参数页** 中将输出类型设为 **`DSD+PCM`**（发往 DAC 依然保持 100% 原生 DSD 流）。
</details>

<details>
<summary><b>专辑探索如何刷新或重新归类封面？</b></summary>

进入「专辑探索」后点击右上角 **↻ 刷新** 按钮即可重新扫描曲库并更新封面视觉分组；封面指纹保存在本地缓存，日常反复打开无需重新扫描。
</details>

<details>
<summary><b>桌面端开启「远程库」连接 NAS 后会误改 NAS 上的歌单或歌词吗？</b></summary>

不会。服务端默认开启**严格只读保护**，远程端（桌面远程模式与 Android 端）的曲库浏览、红心、歌词匹配与副歌标记均默认只作用于本地或仅读取服务端，不会回写 NAS 数据（除非管理员在服务端显式配置写入密钥或开启临时后门）。
</details>

<details>
<summary><b>如何修改 SACD (.dff / .iso) 文件的标签？</b></summary>

打开 **设置 → SACD → 打开原生 SACD 参数页**，勾选 **可编辑标签（Editable tags）** 后即可保存。压缩包（`.rar` / `.zip`）内的音频需先解压为本地文件再编辑标签。
</details>

---

## 项目结构

```text
Foomini/
├── LICENSE                         # MIT 开源协议
├── README.md                       # 项目说明文档
├── docs/screenshots/               # 桌面端、沉浸歌词、专辑探索与手机端展示图
├── webview-ui/default/             # Foomini 桌面端前端纯源码（零构建依赖）
│   ├── index.html                  # 主界面、沉浸舞台、专辑探索舞台与全部设置弹窗
│   ├── desktop-lyrics.html         # 独立透明 WebView2 桌面歌词页
│   ├── mini-float.html             # 独立置顶毛玻璃迷你悬浮窗播放器
│   ├── css/                        # 深/浅色主题、沉浸艺术歌词、书架、桌面词与浮窗样式
│   ├── js/
│   │   ├── app.js                  # 主控逻辑、沉浸模式、纯低频预模糊呼吸与播放列表
│   │   ├── album-explorer.js       # 专辑探索：视觉封面感知去重、3D 书架与 FLIP 详情页
│   │   ├── audio-analyzer.js       # 全格式音频波形/4频段 FFT 剖析与磁盘缓存
│   │   ├── lyrics-core.js          # 多源打分择优、TTML/QRC/YRC/KRC 解析与副歌引擎 v4
│   │   ├── lyrics.js               # 并行多源搜词、跨源贴合翻译、保存覆盖与延迟记忆
│   │   ├── remote-client.js        # 远程 NAS / FoominiCast 只读接收与双地址切换
│   │   ├── layout.js               # BSP 无重叠平铺引擎
│   │   ├── palette.js              # 专辑封面动态取色与亮度感知
│   │   ├── tag-tools.js            # 红心、WAV ID3v2 无损写标、自动补标与批量工具
│   │   ├── settings-hub.js         # 一级设置中心（输出 / SACD / DSP / 显示 / 网播 / 关于）
│   │   ├── desktop-lyrics.js       # 桌面歌词渲染与穿透/置顶守护
│   │   └── mini-float.js           # 迷你悬浮窗渲染、实时频谱与跨窗同步
│   └── vendor/bridge.global.js     # foo_ui_webview2 官方桥接 SDK
├── cast-server/                    # .NET 8 跨平台网播服务端源码（PC & Linux/NAS）
├── nas-deploy/                     # 飞牛 fnOS / Linux NAS Docker 与原生 systemd 部署模板
└── android/                        # Foomini Android 客户端源码（Kotlin + C++20 USB 独占）
```

---

## 署名与致谢

- **创作者**：**無言書生** & **哈基米**
- **协议**：Foomini 开源源码基于 [MIT License](./LICENSE) 发布。
- **特别致谢**：
  - [foobar2000](https://www.foobar2000.org/)（Peter Pawlowski）
  - `foo_ui_webview2`、`foo_uie_eslyric`、`foo_input_sacd`、`foo_dsd_processor`、`foo_out_asio+dsd`、`foo_out_wasapis` 等组件作者
  - 开源社区项目 AMLL TTML DB 与 Folia 带来的歌词与视觉灵感。
  - 注：便携整合包中包含的 foobar2000 本体及第三方组件版权均归各自原作者所有，仅作学习交流与便捷体验之用。
