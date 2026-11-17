@echo off
REM ============================================================
REM  打包脚本 —— PyInstaller onedir + pywebview
REM  产物: dist\A股蜡烛图形态筛选\A股蜡烛图形态筛选.exe
REM  注意: 必须用 CRLF 换行（本文件已固定）
REM ============================================================
setlocal
cd /d "%~dp0"
chcp 65001 >nul

echo [1/5] 清理上次产物...
if exist build rmdir /s /q build
if exist dist rmdir /s /q dist

echo [2/5] 检查依赖...
"C:/Users/Edwar/.workbuddy/binaries/python/envs/default/Scripts/python.exe" -c "import PyInstaller, webview" 2>nul
if errorlevel 1 (
  echo   未安装 PyInstaller/pywebview，正在安装...
  "C:/Users/Edwar/.workbuddy/binaries/python/envs/default/Scripts/python.exe" -m pip install pyinstaller pywebview
)

echo [3/5] PyInstaller 打包...
"C:/Users/Edwar/.workbuddy/binaries/python/envs/default/Scripts/python.exe" -m PyInstaller ^
  --noconfirm ^
  --clean ^
  --windowed ^
  --name "A股蜡烛图形态筛选" ^
  --add-data "web;web" ^
  --add-data "data/themes.json;data" ^
  --hidden-import=mootdx ^
  --hidden-import=webview.platforms.edgechromium ^
  --collect-all=mootdx ^
  --collect-all=webview ^
  --collect-submodules=pandas ^
  --exclude-module=tkinter ^
  --exclude-module=matplotlib ^
  --exclude-module=PyQt5 ^
  --exclude-module=PySide2 ^
  desktop_app.py
if errorlevel 1 (
  echo   打包失败
  pause
  exit /b 1
)

echo [4/5] 拷贝随包资源...
if exist "dist\A股蜡烛图形态筛选\_internal\data" mkdir "dist\A股蜡烛图形态筛选\_internal\data"
copy /y "data\themes.json" "dist\A股蜡烛图形态筛选\_internal\data\themes.json" >nul 2>&1

echo [5/5] 完成
echo.
echo   可执行文件: dist\A股蜡烛图形态筛选\A股蜡烛图形态筛选.exe
echo   提示: 首次运行需在页面中做一次「数据来源 - 服务器」同步
echo.
pause
