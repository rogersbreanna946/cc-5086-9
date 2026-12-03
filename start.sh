#!/usr/bin/env bash
# 轮胎磨耗身份实验室 · 图形入口启动脚本
# 直接用浏览器打开 index.html 也可以（零依赖、无需构建）；
# 本脚本仅在本机起一个静态服务器并打印入口地址。
set -e
cd "$(dirname "$0")"
PORT="${PORT:-8080}"
echo "轮胎磨耗身份实验室"
echo "  图形入口（直接双击也可打开）: $(pwd)/index.html"
echo "  本地服务器: http://localhost:${PORT}/index.html"
echo "  复核命令:   python3 tools/verify_review.py"
echo "  测试命令:   node tests/check.js"
exec python3 -m http.server "$PORT"
