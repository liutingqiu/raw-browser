# Raw《在场》R3 找回现场验收记录

2026 年 12 月 31 日 · Linux x86-64 · Chrome 159.0.8154.112 · Node 22.23.4 · 分支 `codex/raw-reliability`

**决定**　R3 找回现场在 Linux 隔离环境通过首轮验收。tab 元数据（`frozen`、`pinned`、`autoDiscardable`、`lastAccessed`、`restricted`、`missingFields`）已贯穿扩展、C# 宿主、bridge 与 `raw_tabs`，并新增 `src/scene-state.ts` 实现 C04 只读候选排序、C05 分层描述与恢复差异规划及 C11 多读者快照存储。本轮未修改日常安装、前端视觉动效或公开远端。

## 改动内容

- [bridge-core.js](../../edge-bridge/extension/bridge-core.js) 在 `serializableTab` 与 `targetInfo` 中补齐 `frozen`、`pinned`、`autoDiscardable`、`lastAccessed`、`restricted` 与 `missingFields`，保留原有字段。
- [Program.cs](../../edge-bridge/host/Program.cs) 在 `/json/list`、`Target.getTargets` 与 `Target.getTargetInfo` 中透传新增元数据，并以 `dotnet publish` 重新构建 linux-x64 自包含宿主。
- [raw-bridge.mjs](../../scripts/raw-bridge.mjs) 的 `tabs` 透传上述字段。
- [raw-browser-mcp.mjs](../../mcp/raw-browser-mcp.mjs) 为 `raw_tabs` 增加可选过滤参数（`query`、`origin`、`windowId`、`group`、`includeDiscarded`、`includeRestricted`、`limit`）。无参数调用保持原数组格式，带筛选参数时输出紧凑 JSON 候选列表并剥离 URL 查询参数。
- [scene-state.ts](../../src/scene-state.ts) 提供 `rankTabCandidates`、`describeSceneState`、`planSceneRestore` 与 `createReaderSnapshotStore`，并已注册到 `verify-release-assets.mjs`、`test/pack-smoke.test.mjs` 与 `test/release-assets.test.mjs`。

## 实测发现与修正

- 真实 Chrome 159 下 `chrome://version` 路径为空且标题可能本地化，初始按 `path` 过滤漏命中。已在 `rankTabCandidates` 中对受限页补充 `restricted-route` 匹配，不放开对 HTTP 查询串或端口的匹配。
- 52 个标签页的无参数 `raw_tabs` 或美化 JSON 的过滤输出超过 MCP 20 KB 文本上限。过滤分支已改为紧凑 JSON 序列化，使 49 个同源候选完整返回且不含任何查询参数。
- Chrome 执行 `chrome.tabs.discard` 后会分配新的 tab ID，且将 `chrome://version` 规范化为 `chrome://version/`，已在验收脚本清理逻辑中按前缀匹配回收。

## 验证汇总

证据批次位于 `research/living-raw/.local/r3-run.V5HpUIK7`。npm 包 `raw-browser-0.9.2.tgz` 含 58 个文件（新增 `dist/scene-state.js`）。

- `npm run check:versions`、`npm run typecheck`、`npm run build` 均通过。
- 全量 Node 测试 `555` 项中通过 `551` 项，失败 `0` 项，跳过 `4` 项 Windows 专属用例（含新增 `test/scene-state.test.mjs` 5 项）。
- 源码版与解包版 `smoke-extension.mjs --r3-only` 均通过 T04、T05、T11 并干净恢复标签集。
  - T04 创建 50 个合成标签页（含 15 个 `discarded`、2 组同标题、1 个 `chrome://version`）。执行 `raw_tabs` 过滤后激活页与 15 个休眠页集合完全不变（`activated=0, attached=0, woken=0`），同标题返回 2 个独立候选，受限页标记 `restricted=true` 与 `mayInspect=false`，无匹配查询返回空数组，结果中未出现任何 URL 查询串。
  - T05 读取真实 3 层滚动容器、筛选控件、未保存草稿、密码框与文件控件，确认 `describeSceneState` 剥离查询串、密码值与草稿正文。重排行、改变筛选并人工改写草稿至第 19 版后，`planSceneRestore` 返回 `status="partial"`、`completeClone=false`，按稳定键定位 `731`，列出缺失锚点 `anchor:missing-row` 并保留较新的人工草稿与版本。
  - T11 以 `reader-A` 与 `reader-B` 在真实 DOM 上交错执行 100 次快照。`reader-A` 的更新不作废 `reader-B` 的有效引用，DOM 节点复用显示新记录 `9999` 时触发 `invalidated`，视口外行标记 `unobserved`，超代际后返回 `resetRequired=true` 与 `HISTORY_EVICTED`，总代际数保持在 4 以内（`maxGenerationsPerReader=2`）。

## 关键文件 SHA-256

| 文件 | SHA-256 |
|---|---|
| `raw-browser-0.9.2.tgz` (58 文件) | `e36689179802bd556df894840b13a365913bcc6122556c3ce3af400bb3880892` |
| `native/raw-edge-bridge` | `ce2f97dfdd7b7fcd4810cbbda98d7e39bf7f2d8744d72778b7b239cd3be1f14b` |
| `dist/scene-state.js` | `b1a28e964af5906a820d4619e5536e7c48568f3412c366271c3af829b891ba6a` |
| `edge-bridge/extension/bridge-core.js` | `dee93f3e93a1849fd5af4e3026699f8f86e9cd791111c724d2aad1fb72accaa2` |
| `r3-chrome-source.log` | `6df836b5b4cdaa8d9e56fb98e327f0509c47705980e5ec326c12da98f6b0090a` |
| `r3-chrome-unpacked.log` | `1188762e1fb7135728476b454ff17a2ce6f1d81b0c2b51e460b2980f64fc856e` |

## 残余限制与回退

- 本轮仅提供只读的 `describeSceneState`、`planSceneRestore` 与 `createReaderSnapshotStore` 库函数，尚未接入自动恢复写入动作或新的 MCP 独立工具。
- 52 页无筛选参数的 `raw_tabs()` 仍会触发 MCP 20 KB 文本截断，检索大量标签页应传入 `query`、`origin` 或 `limit`。
- `frozen` 字段依赖浏览器 `chrome.tabs` 是否暴露布尔值，缺失时如实列入 `missingFields`。本轮 T04 在 Linux Chrome 159 中使用 15 个真实 `discarded` 标签页，尚未在系统级内存回收场景下验证 `frozen`。
- 回退只需撤回本提交对 `bridge-core.js`、`Program.cs`、`raw-bridge.mjs`、`raw-browser-mcp.mjs` 与 `src/scene-state.ts` 的改动。
