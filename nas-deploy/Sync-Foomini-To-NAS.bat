@echo off
chcp 65001 >nul
setlocal enabledelayedexpansion

echo ====================================================================
echo   Foomini 桌面元数据一键同步到飞牛 NAS 工具 (v2.3.0 混合模式)
echo ====================================================================
echo.
echo 本工具只增量同步电脑端 Foomini 的：
echo   1. 全部歌单 (playlists-v2.0)
echo   2. ESLyric 缓存歌词 (lyrics)
echo   3. 480 点响度曲线 + 4 频段频谱 + 副歌缓存 (.foomini-audio-cache)
echo   4. 红心 / 纯音乐标记 / 歌词延迟 / 手动副歌 / 曲库索引 (config.sqlite + metadb.sqlite)
echo 体积很小（通常几十 MB），不会改动 NAS 上的音乐文件。
echo.

REM 自动检测当前 Foomini 根目录下的 profile（即便日后改文件夹名也能直接使用）
set "SRC_PROFILE=%~dp0..\profile"
for %%I in ("%SRC_PROFILE%") do set "SRC_PROFILE=%%~fI"
if not exist "%SRC_PROFILE%" set "SRC_PROFILE=G:\Foocolor\profile"
if not exist "%SRC_PROFILE%" (
    echo [错误] 未找到电脑端 Foomini profile 目录: %SRC_PROFILE%
    pause
    exit /b 1
)

set "NAS_TARGET=%~1"
set "NAS_API=%~2"
set "WRITE_KEY=%~3"

if "%NAS_TARGET%"=="" (
    echo 请输入 NAS 上存放 Foomini 配置的 SMB 共享路径，例如：
    echo   \\192.168.0.200\docker\foomini-cast\foomini\profile
    echo.
    set /p "NAS_TARGET=目标 SMB 路径: "
)
if "%NAS_TARGET%"=="" (
    echo 已取消。
    pause
    exit /b 0
)

if "%NAS_API%"=="" (
    echo.
    echo [可选] 输入 NAS 网播服务地址以在同步完成后自动热重载（留空跳过），例如：
    echo   http://192.168.0.200:18499
    set /p "NAS_API=NAS 服务地址: "
)

if not "%NAS_API%"=="" if "%WRITE_KEY%"=="" (
    echo [可选] 若 NAS 已设置 FOOMINI_WRITE_KEY 写入密钥，请输入以授权自动热重载（留空跳过）：
    set /p "WRITE_KEY=Write-Key: "
)

echo.
echo 源目录  : %SRC_PROFILE%
echo 目标目录: %NAS_TARGET%
echo.

if not exist "%NAS_TARGET%" mkdir "%NAS_TARGET%" 2>nul

echo [1/4] 同步歌单 (playlists-v2.0)...
robocopy "%SRC_PROFILE%\playlists-v2.0" "%NAS_TARGET%\playlists-v2.0" /MIR /R:2 /W:1 /NFL /NDL /NJH /NJS

echo [2/4] 同步歌词缓存 (lyrics)...
if exist "%SRC_PROFILE%\lyrics" (
    robocopy "%SRC_PROFILE%\lyrics" "%NAS_TARGET%\lyrics" /E /R:2 /W:1 /NFL /NDL /NJH /NJS
)

echo [3/4] 同步 480 点响度波形与副歌缓存 (.foomini-audio-cache)...
if exist "%SRC_PROFILE%\.foomini-audio-cache" (
    robocopy "%SRC_PROFILE%\.foomini-audio-cache" "%NAS_TARGET%\.foomini-audio-cache" /E /R:2 /W:1 /NFL /NDL /NJH /NJS
)

echo [4/4] 同步红心、纯音乐、歌词延迟与索引库 (config.sqlite / metadb.sqlite)...
robocopy "%SRC_PROFILE%" "%NAS_TARGET%" config.sqlite metadb.sqlite /R:2 /W:1 /NFL /NDL /NJH /NJS

if not "%NAS_API%"=="" (
    echo.
    echo [附加] 正在触发 NAS 服务端热重载 (%NAS_API%/api/reload)...
    if not "%WRITE_KEY%"=="" (
        curl -s -S -X POST -H "X-Foomini-Write-Key: %WRITE_KEY%" "%NAS_API%/api/reload"
    ) else (
        curl -s -S -X POST "%NAS_API%/api/reload"
    )
    echo.
)

echo.
echo ====================================================================
echo   同步完成！
echo   若服务端默认严格只读且未填 Write-Key，请在 NAS 本机访问
echo   http://127.0.0.1:18499 点击「重新扫描曲库」使新数据立刻生效。
echo ====================================================================
pause
