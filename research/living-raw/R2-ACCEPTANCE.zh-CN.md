# Raw《在场》R2 共同操作验收记录

2026 年 12 月 31 日 · Linux x86-64 · Chrome 159.0.8154.112 · Node 22.23.4 · 分支 `codex/raw-reliability`

**决定**　R2 共同操作在 Linux 隔离环境通过验收。`draft-page.js` 已补齐此前漏检的 12 类接管与生命周期事件，同时避免因无关元素失焦而误判。真实 Chrome 159 源码版与精确解包制品均完成 18 项 R2 压测、27 项原有受管草稿场景、188 份被动事件回放及 16 项页面契约，R0/R1 归档批次复核与离线重放继续通过。未修改日常安装、前端视觉动效或公开远端。

## 先复现的问题与最小改动

本轮先在真实 Chrome 159 探测未修改的 `edge-bridge/extension/draft-page.js`，确认以下 12 类事件在监听期间触发后全部漏检（`caught` 为 `false`），同时 `smoke-page-contracts.mjs` 在 `keyup` 处失败，新增单元文件 `test/draft-r2.test.mjs` 的对应 13 项用例全部失败（初始日志 `r2-unit-red2.log` 与 `r2-page-red.log`）。

- 焦点与生命周期事件为 `window` 的 `blur` 以及 `document` 的 `resume`。
- 键盘、触摸与指针中断事件为 `keyup`、`touchmove`、`touchend`、`touchcancel` 与 `pointercancel`。
- 拖拽、剪贴板与菜单交互事件为 `dragstart`、`drop`、`paste`、`cut` 与 `contextmenu`。

实测同时确认 `Page.setWebLifecycleState({ state: 'frozen' })` 在 Chrome 159 依次派发 `blur:win`、`visibilitychange:doc`、`freeze:doc` 与 `resume:doc`。

最小改动位于 `edge-bridge/extension/draft-page.js`。在事件监听表中补入上述 12 类事件，并在 `observe` 顶部忽略 `event.type === 'blur' && event.target !== window`。当 Raw 自身的点击把焦点从无关非输入控件移向保存按钮时，元素级 `blur` 不会造成误报，而切换操作系统窗口、点击地址栏或切换标签触发的 `window` 级 `blur` 会立即置位 `intervened`。

## R2 真实 Chrome 159 验证汇总

本轮证据保存在本机忽略目录 `research/living-raw/.local/r2-run.BZGvNC8O`。解包制品 `raw-browser-0.9.2.tgz` 含 57 个文件，未混入研究材料、日志或测试代码。独立宿主沿用经 `fb34b91` 构建并核验的 linux-x64 单文件 `raw-edge-bridge`（本轮未改动 C# 宿主代码）。

| 验证项 | 源码构建 | 精确解包 |
|---|---:|---:|
| 版本检查、类型检查、构建 | 通过 | 沿用同批编译产物 |
| 全量 Node 测试（含新增 24 项 R2 用例） | 546 通过、0 失败、4 项 Windows 跳过 | 同批源码产物 |
| `smoke-browser.mjs` | 通过 | 同批源码产物 |
| `smoke-page-contracts.mjs` | 16/16 | 16/16 |
| `smoke-extension.mjs --r2-only` | 18/18 | 18/18 |
| `smoke-extension.mjs` 完整回归 | 未重跑 | 27/27 草稿场景、188 回放、15 基础设施 |
| R0/R1 批次 `run.djCm907h` 只读复核与重放 | 通过 | 通过 |

下表列出解包版 `r2-chrome-unpacked.log` 记录的 11 类接管与生命周期实测窗口。`preflightLookups` 均发生在人类输入之前（来自 `prepare` 基线查询），输入触发后的 `postFireLookups`、保存按下、保存释放、保存点击、保存请求与实际变更全部为 `0`。

| 场景 | 激活方式 | 事件 | 可信标记 | 页面可见性 | 捕获窗口 (ms) | 触发后查询 / 按下 / 释放 / 变更 |
|---|---|---|---|---|---:|---|
| `x11-key` | pointer | `keydown` | `true` | `visible` | `4.3` | `0 / 0 / 0 / 0` |
| `x11-keyup-held-across-bind` | pointer | `keyup` | `true` | `visible` | `1.8` | `0 / 0 / 0 / 0` |
| `x11-pointer-field` | pointer | `pointerdown` | `true` | `visible` | `5.1` | `0 / 0 / 0 / 0` |
| `cdp-composition` | pointer | `compositionstart` | `true` | `visible` | `0.5` | `0 / 0 / 0 / 0` |
| `cdp-touch-start` | pointer | `touchstart` | `true` | `visible` | `18.2` | `0 / 0 / 0 / 0` |
| `cdp-touch-move-existing` | pointer | `touchmove` | `true` | `visible` | `17.8` | `0 / 0 / 0 / 0` |
| `cdp-wheel` | pointer | `wheel` | `true` | `visible` | `36.1` | `0 / 0 / 0 / 0` |
| `window-blur-new-window` | pointer | `blur` | `true` | `visible` | `0.2` | `0 / 0 / 0 / 0` |
| `cdp-freeze-background` | element | `freeze` | `true` | `hidden` | `0.1` | `0 / 0 / 0 / 0` |
| `contextmenu` | pointer | `contextmenu` | `false` | `visible` | `0.1` | `0 / 0 / 0 / 0` |
| `paste` | pointer | `paste` | `false` | `visible` | `0.1` | `0 / 0 / 0 / 0` |

另有单独的防误报检查在绑定前让无关 `<button id="other">` 获得焦点，随后执行真实 `pointer` 提交，`confirmed_applied` 与 `E3` 成立，保存按下与释放均为 `1`。

## 并发竞态、暂停恢复、取消与重启

- 竞态矩阵在 `commit` 启动后按 `0, 5, 10, 15, 20, 25, 30, 35, 45, 60` 毫秒错峰经独立 CDP 通道注入可信 `Shift` 按下与抬起。源码版 `pointer` 拦截 `9/10`、`1/10`（`waitMs=60`）在最后检查后发出并配对完成 1 次按下与 1 次释放且保留 `HUMAN_INTERVENTION` 与 `confirmed_applied`，`element` 拦截 `10/10`。解包版 `pointer` 与 `element` 各拦截 `9/10`、各 `1/10`（`waitMs=60`）在最后检查后发出并如实保留 `HUMAN_INTERVENTION` 与 `confirmed_applied`。两组共 40 次试验中零次失衡按下释放、零次额外输入、零次虚假未发。
- 双代理争抢在同一来源上以 2 个 MCP 客户端与 3 个标签页执行 8 轮交替测试。争抢记录 `731` 的后到者 8/8 返回 `RESOURCE_BUSY`，无关记录 `842` 在同轮并行下 8/8 完成 `confirmed_applied` 与 `E3`。
- 显式 `pause / controlState / resume` 链路拒绝错误令牌（`HANDOFF_TOKEN_INVALID`），拒绝人工把值改为 `27` 后的陈旧观测（`HANDOFF_STATE_CHANGED`），恢复后旧受管句柄保持无效，重新 `bind` 报 `FIELD_CHANGED` 并保留 `27`。标签级暂停不影响另一客户端对无关记录 `842` 的操作。
- 取消压测在 `onLookup` 预检期间取消 5 次，全部零点击零请求并确认监听清理。在 `onSave` 已入站期间取消 2 次，均只生效 1 次，原句柄仍在时 `reconcile` 拒绝（`USE_ORIGINAL_CONTEXT`），第 1 次经原句柄 `verify` 取得 `E3`，第 2 次在 `release` 后经 `reconcile` 取得 `E3` 并清空 `rawDraftPending`。
- 联合 worker 重启在 Chrome 159 中同时保留 `rawDraftPending`（1 笔未决）与 `rawScopedControls`（另一标签页暂停）。关闭旧 worker 并切换新宿主代际后，旧 `contextId` 报 `DRAFT_CONTEXT_INVALID`，新标签页准备记录 `731` 报 `OUTCOME_UNRESOLVED`，暂停页保持 `paused` 为 `true`。放开回执后 `reconcile` 核销 `E3` 且不影响暂停页，随后显式观测并恢复暂停页。最后向临时 profile 写入损坏的 `rawDraftPending` 内容 `[{}]`，后续准备返回 `DRAFT_STORAGE_UNCONFIRMED` 并零输入零请求。

单元测试 `test/draft-r2.test.mjs` 另行验证了 Linux 单调时钟冻结时的墙钟前跳 `+40000` ms 与回退 `-5000` ms、`mousePressed` 在途时暂停拦截 `Raw.resume`（`HANDOFF_IN_FLIGHT`）并完成配对释放、`mouseReleased` 超时期间保持租约占用、`Raw.pause` 客户端作用域隔离、`Raw.pause` 存储失败保持暂停并阻断 `Raw.resume`（`HANDOFF_STORAGE_UNCONFIRMED`），以及 `rawDraftPending` 在 `retire` 与 `dispute` 阶段写失败后仍通过 `recordDraftResult` 校验并阻断下次写入。

## 关键文件与日志 SHA-256

| 文件 | SHA-256 |
|---|---|
| `raw-browser-0.9.2.tgz` (57 文件) | `fb2daedd3922066ef82a5b690501e0e25da2608de8cd7858055c37df6640c3aa` |
| `native/raw-edge-bridge` | `b5a34c1c3c614db81982f815e562f0e824378734e12dd33c5bf9bae3a19b73d9` |
| `edge-bridge/extension/draft-page.js` | `81859d0b75b693750a88cb37eee29dbefdf2966aad3a89b0aab6bfca21667e84` |
| `edge-bridge/extension/bridge-core.js` | `7de2721754298d7be796aa5816e21e2352aa46833da3ebf94e95fe0412301f36` |
| `dist/managed-draft.js` | `fbaf9445ff3993da9586b9e23c00e6466c823272d02f49a29ec3414d424ae1ff` |
| `r2-unit-red2.log` | `66732d56c55093110b70f0c0e636751c1afdcd78cab51edb8a7473e636f51507` |
| `r2-page-red.log` | `16d12c555769aeb3cd0f5340adf44b040099e8d5126e11b0b6e85da5e37c6ad7` |
| `r2-node.log` | `49ded795eed36df54c288896d48f1e1626b25fd0c8ff0be8587d6c9505739738` |
| `r2-browser.log` | `bfb7526000692329e9caf4e82b5ba4bfd20a9a759cd179cdbd6f79c3b4711444` |
| `r2-page-final.log` | `a0472fa99c27b75b40090095e67eb97e4968bc3d3c185a703ad3467e3a0b7352` |
| `r2-page-unpacked.log` | `5f877ac3693ca2433f99bf7287c739cb4fdfbe7ed74219b7d51c3b04dba6fd66` |
| `r2-chrome-source-verified.log` | `d04dc3be2a799a89db5ec1cd4b0a0d94a3913721226b36bf64bd659eb3a0f332` |
| `r2-chrome-unpacked.log` | `9b5f9d43f6b009041011a2c1bd3050d9ab3bcc90e0ed4c332857e56b9850acc7` |
| `r2-unpacked-full.log` | `755f5c8a77d92f62d10e09058deba884f8ffba084a75d7255c9d8b15d1d8845b` |
| `r0r1-reaudit.log` | `ebf6b0c0d0df88947fced57b505789c07f29c8ce59d7b3fb410cdfec6022f2ff` |

## 残余限制、自主决定与下一步

- 竞态矩阵中的 `waitMs=60` 样本直接证实了最后页面检查与动作发出之间存在不可消除的异步竞争窗口。当前依赖配对释放、站点操作号去重、版本检查及 `HUMAN_INTERVENTION` 如实上报，无法在浏览器跨进程传输中宣称绝对零竞争。
- `src/browser.ts` 的 `page.pause` 当前固定传入 `scope: "tab"`，而扩展侧 `Raw.pause` 同时支持 `tab` 与 `client` 两种作用域，客户端作用域隔离已在单元测试中验证。
- Xvfb 下导航后偶发迟到 `resize` 事件会让 `draft-page.js` 在 `prepare` 阶段按几何变化主动让位。`test-support/draft-r2.mjs` 在 `navigate()` 后复用 `draft-extension.mjs` 的 150 ms 布局稳定等待以排除测试自身窗口事件干扰，同时保留了产品侧对真实 `resize` 的让位行为。
- 显式 `Raw.pause` 的 `resumeToken` 按既有 `scoped-handoff` 契约跨 MV3 worker 重启保留，以便原控制者完成显式观测与恢复。受管草稿的 `contextId`、写租约与 `epoch` 均不跨重启保留。
- 本轮仍仅覆盖 Linux x86-64、Chrome 159 与本机合成双店站点，未验证真实操作系统输入法候选窗、物理触摸屏、Windows、macOS、Edge、真人感知及完整浏览器重启后的存储留存。`contextmenu` 与 `paste` 在本轮真实 Chrome 套件中以合成事件触发。
- 源码版 `smoke-extension.mjs` 完整回归未在解包版通过后重复运行。本轮未重新执行 `dotnet publish`，直接沿用 `fb34b91` 的同源宿主单文件。
- 下一阶段按 [技术实施计划](TECHNICAL.zh-CN.md) 进入 R3 找回现场（扩展 tab 元数据到 host、bridge 与 `raw_tabs`，覆盖 T04 的 50 页含 15 休眠、T05 三层滚动与草稿差异及 T11 双读者快照）。若发现 R2 误写、未配对按下释放或抢焦回退，停用受管入口并保留暂停与人类修改现场，恢复仅需回退本提交中的 `edge-bridge/extension/draft-page.js`。
