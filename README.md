# 微信读书自动阅读插件工程 1.1.1

可直接安装的扩展源码位于 [weread-auto-reader](./weread-auto-reader/)。1.1.1 修复长章节分节处底部「下一页」导致自动阅读停止的问题，并保留 1.1 的最小化后台滚动、翻屏和切章能力。

请阅读 [中文安装与升级说明](./weread-auto-reader/README.md)，在 Chrome / Edge 116+ 中加载包含 [扩展清单](./weread-auto-reader/manifest.json) 的文件夹。无构建步骤、无运行时依赖。旧版升级后需要在扩展管理页重新加载插件，并刷新阅读页。

## 实现

- [core.js](./weread-auto-reader/core.js)：设置迁移与校验、阅读状态机、章内分节翻页与前后台速度处理。
- [reader.js](./weread-auto-reader/reader.js)：网页适配、Shadow DOM 面板、后台连接和消息驱动。
- [background.js](./weread-auto-reader/background.js)：后台会话、文档定位、自动丢弃保护及恢复、服务重启与错误处理。
- [offscreen.html](./weread-auto-reader/offscreen.html)、[offscreen.js](./weread-auto-reader/offscreen.js)、[heartbeat-worker.js](./weread-auto-reader/heartbeat-worker.js)：按需运行的后台 Worker 与节拍转发。
- [popup.html](./weread-auto-reader/popup.html)、[popup.css](./weread-auto-reader/popup.css)、[popup.js](./weread-auto-reader/popup.js)：工具栏弹窗。

## 开发与验证

安装 Node.js 后，在工程根目录运行：

```sh
node --test tests/core.test.cjs tests/background.test.cjs tests/reader-background.test.cjs
node tools/verify-package.cjs
```

共有 67 项状态机、后台和内容脚本集成测试，无需安装依赖。详见 [验证记录](./TESTING.md)。

[fixture.html](./tests/fixture.html) 可通过以下命令在本地启动，仅用于开发：

```sh
node tools/test-server.cjs
```

测试地址为 `http://127.0.0.1:8765/web/reader/fixture`。实际使用插件不需要运行本地服务。

仓库包含可重复运行的测试和开发工具。本机浏览器会话脚本、截图、原始诊断日志及生成的压缩包不纳入版本管理；浏览器验证的方法、结论与限制记录在 [验证记录](./TESTING.md) 中。
