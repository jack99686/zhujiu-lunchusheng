@echo off
chcp 65001 >nul
cd /d "%~dp0"
title 煮酒论出生 - 服务器

set "NODE_EXE="
where node >nul 2>nul
if %errorlevel%==0 set "NODE_EXE=node"

if not defined NODE_EXE (
  if exist "C:\Users\fzcy\AppData\Local\Programs\DeepSeek Harness\resources\runtime\primary-runtime\dependencies\node\bin\node.exe" (
    set "NODE_EXE=C:\Users\fzcy\AppData\Local\Programs\DeepSeek Harness\resources\runtime\primary-runtime\dependencies\node\bin\node.exe"
  )
)

if not defined NODE_EXE (
  echo.
  echo 没有找到 Node.js。请先安装 Node.js，或者用这台机器上的 DSH 启动。
  echo.
  pause
  exit /b 1
)

"%NODE_EXE%" server.js

echo.
echo 服务器已经停止。按任意键关闭。
pause >nul
