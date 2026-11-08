# 验证记录

日期：2026-11-08。环境：Windows、Node 内置测试框架、ego-browser 提供的 Chromium。

## 1.1 后台阅读更新

共 **63 项自动化测试**：

- [core.test.cjs](./tests/core.test.cjs)：21 项。包括旧设置一次迁移、默认允许后台运行、每秒后台滚动速度、长时间冻结后的位移限制、隐藏时切章、前台原有行为，以及加载超时和定时停止。
- [background.test.cjs](./tests/background.test.cjs)：27 项。真实后台脚本在 Chrome API mock 中运行，验证多标签页共用离屏页面、文档定位、旧 token / 旧响应隔离、原始自动丢弃设置恢复、冷启动事件、服务重启恢复、初始化回滚、有界超时、离屏关闭失败恢复和 Worker 生命周期。
- [reader-background.test.cjs](./tests/reader-background.test.cjs)：15 项。直接加载发布用的阅读脚本和状态机，验证隐藏时由后台消息驱动、前台不重复推进、延迟响应不复活已停止的会话、后台启停失败明确提示、设置切换、页面关闭和离开阅读器时释放后台任务。

运行：

```sh
node --test tests/core.test.cjs tests/background.test.cjs tests/reader-background.test.cjs
```

### 真实微信读书网页

本次最小化后台阅读实测记录了 22 个 Worker 节拍，阅读页全程 `document.hidden === true`，窗口状态为 `minimized`：

- 从「编辑说明」自动进入「读《二千年间》」。
- 等待新章节加载后继续滚动。
- 速度设为 80 像素/秒，滚动位置从 62 逐秒推进到 1021，符合设定速度，没有只推进前台限幅的四分之一。
- 测试期间无脚本错误。

最小化翻屏和暂停实测验证：可视高度 943 像素，后台每屏移动 773 像素（约 82%）；显式打开后台暂停选项后，隐藏页位置保持 2319 不变。

测试注入实际发布的阅读脚本，使用真实 Worker 和自然产生的页面隐藏状态。Chrome 扩展消息及存储由测试替身提供，不依赖覆盖 `document.hidden`。直接用自动化工具轮询页面会激活标签页，因此正式记录采用页面内缓冲的 Worker 采样，测试结束后才读取结果。

### 验证边界

自动化浏览器不提供原生扩展加载接口；没有声称在此环境中验证了 Chrome 原生离屏 API、原生扩展消息和服务工作线程的完整端到端安装过程。后台 API 的错误、重启、并发和清理由 mock 集成测试覆盖；真实页面验证覆盖页面隐藏后的滚动、翻屏和切章执行。

短时最小化测试不代表长期压力测试。普通最小化目标已实现；系统休眠、浏览器关闭、强制冻结和进程终止不能由此扩展保证继续执行。没有承诺阅读时长计入平台统计。

实现依据：[Chrome Offscreen API](https://developer.chrome.com/docs/extensions/reference/api/offscreen)、[扩展 Service Worker 生命周期](https://developer.chrome.com/docs/extensions/develop/concepts/service-workers/lifecycle/)。

## 1.0 既有验证

原版本验证覆盖真实页面切章、滚动与暂停、模拟场景，以及设置、快捷键和弹窗。原始截图、诊断日志和包含特定机器路径的临时浏览器脚本仅保留在本地，不随仓库提交。

已验证纵向滚动、嵌套滚动容器、82% 翻屏重叠、一次切章后继续、手动滚轮和 Esc 暂停、购买入口不点击、切章无响应时只点击一次后停止、缺少下一章时停止，以及弹窗连接失败引导。

微信读书按钮要求点击位置坐标，插件使用标准 `MouseEvent`，不伪造事件可信标记，不改写网站事件保护或时长上报逻辑。PDF、漫画或横向双栏专用阅读器未承诺支持。
