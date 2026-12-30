<div align="center">

# Foomini

**面向 foobar2000 x64 的现代毛玻璃 WebView2 音频界面**

[![Version](https://img.shields.io/badge/version-v2.0.2-4f88f0?style=flat-square)](../../releases)
[![License](https://img.shields.io/badge/license-MIT-2ea043?style=flat-square)](./LICENSE)
[![foobar2000](https://img.shields.io/badge/foobar2000-v2.0+%20x64-6e7681?style=flat-square)](https://www.foobar2000.org/)
[![WebView2](https://img.shields.io/badge/UI-foo__ui__webview2%20v2.3.0-8b5cf6?style=flat-square)](#安装与使用)

纯原生 HTML / CSS / JavaScript 零构建实现 · BSP 自适应无重叠平铺 · 低 CPU 占用 · 深/浅色动态封面取色

</div>

---

## 界面预览

### 深色毛玻璃模式（96 kHz / 24-bit Hi-Res 小金标 · 双语同步歌词 · 动态背景频谱）
![Foomini Dark Mode](./docs/screenshots/01-dark-mode.png)

### 浅色通透模式（DSD64 Hi-Res · 下滑式歌单选择器 · 柔和圆角阴影）
![Foomini Light Mode](./docs/screenshots/02-light-mode.png)

### 一级设置中心（输出 / SACD / DSP 管理 / 关于 / 原生详细设置）
| 输出设备与增益快捷设置 | 关于 Foomini |
| :---: | :---: |
| ![Settings Output](./docs/screenshots/04-settings-output.png) | ![Settings About](./docs/screenshots/03-settings-about.png) |

---

## 核心特性

- **BSP 自适应平铺布局 & 沉浸模式**：
  - 非重叠式自由分栏，拖动分隔线流畅伸缩，拖动标题栏可拆分/互换组件，内置多种布局预设（标准沉浸 / 极简播放器 / 全屏歌词 / 曲库总览），组件增删后自动填满画布。
  - **沉浸模式 & 独立真全屏**：单舞台沉浸视图（大尺寸封面 + 居中双语同步歌词 + 背景虚化频谱），舞台玻璃透明度与普通模式一致；顶部悬停滑出极简控制栏（支持窗口拖拽、设置与外观入口），底部悬停滑出无边框居中播放控制与进度条，右侧悬停滑出完整播放列表抽屉（支持搜索、切歌、红心、批量与固定常驻）；`F11` / `Esc` 真全屏与沉浸模式完全独立互不绑定，且每次启动自动记忆上次退出时的界面模式与封面样式。
- **迷你悬浮窗播放器**：独立置顶 Windows 11 原生 Acrylic 毛玻璃迷你浮窗；常态显示封面、曲名/歌手与微型柱状实时频谱，鼠标悬停展开播停/切歌/循环/音量/红心与可拖拽进度条；支持拖拽移动、四边/四角缩放与透明度自定义，主窗口最小化时亦实时同步曲目信息。
- **动态封面毛玻璃、黑胶环绕频谱 & 低 CPU 优化**：自动根据当前专辑封面提取强调色并平滑双层交叉淡入；支持随封面自动切换深/浅色主题及 Acrylic / Mica / 纯色底板；圆形旋转黑胶封面内置外圈柔和线形频谱且暂停时保留当前旋转角度；无播放或后台最小化时自动停歇 60 FPS 渲染循环。
- **ESLyric 多源逐字歌词 & 桌面穿透歌词**：
  - 优先读取内嵌歌词与 ESLyric 本地缓存，一键多源自动搜索（ESLyric 库 / QQ 音乐 QRC 逐字+双语翻译 / 网易云 YRC / 酷狗 KRC / LRCLIB / eLyrics.net），支持在线预览、选用并保存。
  - 支持以 `0.1s` 为步进手动微调歌词延迟并自动记忆（已保存歌词同步写入 LRC `[offset:]` 标签），主界面与桌面歌词实时联动。
  - 独立无边框 WebView2 桌面歌词窗口：支持逐字卡拉 OK 进度、双语翻译、左/中/右对齐、鼠标穿透锁定与悬停解锁，并带置顶防沉底守护。
  - 主界面歌词支持桌面端通知栏式缓冲下滑工具条、触控端精简 `⋯` 工具条、纯音乐记忆标记及自动记忆字体大小。
- **内嵌视频播放器（支持全屏）**：打开含视频轨的多媒体文件时，歌词模块自动切换为与 foobar2000 音频时钟零漂移同步的视频播放器（声音仍走 fb2k 的 WASAPI / ASIO / DSP 链路），支持双击全屏、适应/铺满切换与临时切回歌词。
- **Sony Hi-Res Audio 小金标**：自动解析采样率与位深，PCM ≥ 48 kHz / 24-bit 或 DSD 音源自动在封面舞台点亮黑金双色 Hi-Res 认证徽标。
- **「所有单曲」聚合库、红心对齐播放、手动改标 & 批量处理**：
  - 自动将「基本音频」升级为「所有单曲」聚合库，自动汇总全歌单音频并去重、过滤视频，方便全局随机播放与集中筛选红心曲目。
  - 专辑封面、播放列表与迷你浮窗跨组件联动红心收藏；开启「♥ 仅看红心」后后端播放队列严格对齐，随机/顺序切歌仅在红心曲目内流转。
  - 单曲右键菜单内置手动标签编辑器（标准标签 / ReplayGain / 自定义字段）与加入播放队列；**支持无标题/艺术家曲目自动按文件名提取并写入标签**（搜词前即时补全，大幅提升歌词命中率）；内置纯 JS WAV ID3v2.3 UTF-16LE 无损写入引擎及只读文件自动解锁，100% 保留原有 PCM 音频与内嵌 `APIC` 封面。
  - 支持批量模式：全选 / 一键选同专辑 / 批量改标签 / 整张专辑 ReplayGain 扫描与相对 `±dB` 微调 / 安全批量删除。
- **一级快捷设置菜单**：点击顶栏「设置」即可实时管理 **输出设备与缓冲**（ASIO 模式自动显示「驱动自定位深」）、**SACD / DSD 处理器**、**DSP 效果链与预设**、**浮窗与显示（透明度 / 沉浸 / 真全屏）**，并随时可进入 foobar2000 原生详细设置。
- **触控 / 手机串流适配模式**：一键放大交互热区、单击即播、长按呼出右键菜单、平滑下滑歌单选择。

---

## 安装与使用

### 方式一：绿色便携整合包（开箱即用，推荐）
1. 前往本仓库 [Releases](../../releases) 下载 **`Foomini-Portable-v2.0.2.zip`**。
2. 解压到任意全英文/常规本地目录（例如 `D:\Foomini\`）。
3. 双击运行 **`foobar2000.exe`** 即可直接使用（已默认启用 WebView2 界面并完成隐私脱敏清理）。

### 方式二：安装到你已有的 foobar2000 x64
1. 确保已安装 **foobar2000 v2.0+ (x64)** 与 **`foo_ui_webview2 v2.3.0+`** 组件（可选搭配 `foo_uie_eslyric`、`foo_input_sacd`、`foo_dsd_processor`、`foo_out_asio+dsd`、`foo_out_wasapis`）。
2. 从 [Releases](../../releases) 下载轻量皮肤包 **`Foomini-UI-v2.0.2.zip`**（或直接克隆本仓库）。
3. 将 `webview-ui/default/` 完整复制到你的 foobar2000 配置目录 `profile/webview-ui/default/`。
4. 在 foobar2000 `参数选项 → 显示 → 用户界面模块` 中切换为 **WebView2** 并重启即可。

---

## 常见问题（FAQ）

<details>
<summary><b>使用 DSD 处理器播放 DSD 音乐时，动态频谱为什么不动？</b></summary>

foobar2000 的可视化总线（`visualisation_manager`）仅接收 PCM 采样流。当 `foo_input_sacd` 的输出类型设为纯 `DSD` 时，1-bit DSD 数据会绕过可视化总线直接发往 DAC。

**解决方法（零音质损失）**：打开 **设置 → SACD → 打开原生 SACD 参数页**，将输出类型从 **`DSD`** 切换为 **`DSD+PCM`** 即可。发往 DAC 的依然是 100% 原生 DSD 流，同时后台会并行提供一份专供频谱可视化的影子 PCM 流。
</details>

<details>
<summary><b>如何修改 SACD (.dff / .iso) 文件的标签？</b></summary>

打开 **设置 → SACD → 打开原生 SACD 参数页**，勾选 **可编辑标签（Editable tags）** 后即可保存。压缩包（`.rar` / `.zip`）内的音频需先解压为本地文件再编辑标签。
</details>

<details>
<summary><b>如何获得更低的 CPU / GPU 占用？</b></summary>

默认已关闭每张卡片的实时 `backdrop-filter`（保留全屏专辑封面模糊背景与轻质感卡片光泽），若在「布局 → 外观与材质」中开启了「单卡独立毛玻璃」或高帧率背景频谱，关闭后即可恢复极低占用。
</details>

---

## 项目结构

```text
Foomini/
├── LICENSE                         # MIT 开源协议
├── README.md                       # 项目说明文档
├── docs/screenshots/               # 深浅色与设置界面展示图
└── webview-ui/default/             # Foomini 前端纯源码（零构建依赖）
    ├── index.html                  # 主界面结构、沉浸舞台与设置/标签编辑弹窗
    ├── desktop-lyrics.html         # 独立透明 WebView2 桌面歌词页
    ├── mini-float.html             # 独立置顶毛玻璃迷你悬浮窗播放器
    ├── css/
    │   ├── style.css               # 主界面与沉浸模式深浅色主题样式
    │   ├── desktop-lyrics.css      # 桌面歌词逐字与对齐样式
    │   └── mini-float.css          # 迷你悬浮窗毛玻璃与悬停展开样式
    ├── js/
    │   ├── app.js                  # 主控逻辑、沉浸模式、视频播放器与播放列表
    │   ├── layout.js               # BSP 无重叠平铺引擎
    │   ├── lyrics.js               # ESLyric / QRC / YRC / KRC 歌词与延迟记忆引擎
    │   ├── desktop-lyrics.js       # 桌面歌词渲染与穿透/置顶守护
    │   ├── mini-float.js           # 迷你悬浮窗渲染、实时频谱与跨窗同步
    │   ├── palette.js              # 专辑封面动态取色与亮度感知
    │   ├── tag-tools.js            # 红心、WAV ID3v2 无损写标、批量改标/增益
    │   └── settings-hub.js         # 一级设置菜单（输出 / SACD / DSP / 浮窗与显示 / 关于）
    └── vendor/
        └── bridge.global.js        # foo_ui_webview2 官方桥接 SDK
```

---

## 署名与致谢

- **创作者**：**無言書生** & **哈基米**
- **协议**：Foomini 前端界面源码基于 [MIT License](./LICENSE) 开源发布。
- **特别致谢**：
  - [foobar2000](https://www.foobar2000.org/)（Peter Pawlowski）
  - `foo_ui_webview2`、`foo_uie_eslyric`、`foo_input_sacd`、`foo_dsd_processor`、`foo_out_asio+dsd`、`foo_out_wasapis` 等组件作者。
  - 注：便携整合包中包含的 foobar2000 本体及第三方组件版权均归各自原作者所有，仅作学习交流与便捷体验之用。
