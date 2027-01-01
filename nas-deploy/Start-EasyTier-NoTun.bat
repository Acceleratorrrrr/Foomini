@echo off
chcp 65001 >nul
setlocal

echo ====================================================================
echo   Foomini 异地电脑 · EasyTier 免虚拟网卡 (--no-tun) 端口转发启动器
echo ====================================================================
echo   优点：
echo     1. 无需管理员权限，不安装任何虚拟网卡驱动，走人直接删目录
echo     2. 与 Clash / Mihomo / v2ray 等代理软件 100%% 完美共存不冲突
echo     3. 启动后直接在 Foomini 电脑端顶部「选择库」连接 http://127.0.0.1:18499
echo ====================================================================
echo.

REM === 请将下面三项改成与飞牛 NAS 一致的 EasyTier 网络配置 ===
set "ET_NETWORK_NAME=请改为你自己的私密网络名"
set "ET_NETWORK_SECRET=请改为高强度随机密码"
set "ET_PEER=tcp://public.easytier.top:11010"
set "NAS_VIRTUAL_IP=10.126.126.1"
set "LOCAL_PORT=18499"

set "ET_BIN=%~dp0easytier-core.exe"
if not exist "%ET_BIN%" (
    echo [提示] 请将 easytier-core.exe 放到本脚本同目录下：
    echo        %~dp0
    echo        官方下载：https://github.com/EasyTier/EasyTier/releases
    echo.
    pause
    exit /b 1
)

if "%ET_NETWORK_NAME%"=="请改为你自己的私密网络名" (
    echo [提示] 请先右键编辑本文件，把 ET_NETWORK_NAME 与 ET_NETWORK_SECRET 改为与飞牛 NAS 一致！
    pause
    exit /b 1
)

echo 正在建立加密隧道并将 NAS (%NAS_VIRTUAL_IP%:18499) 映射至本机 http://127.0.0.1:%LOCAL_PORT% ...
echo （保持本窗口运行，关掉窗口即断开隧道；Foomini 电脑端默认严格只读不回写）
echo.

"%ET_BIN%" ^
  --no-tun ^
  --network-name "%ET_NETWORK_NAME%" ^
  --network-secret "%ET_NETWORK_SECRET%" ^
  --peers "%ET_PEER%" ^
  --enable-quic-proxy ^
  --mtu 1280 ^
  --port-forward "tcp://127.0.0.1:%LOCAL_PORT%/%NAS_VIRTUAL_IP%:18499"

pause
