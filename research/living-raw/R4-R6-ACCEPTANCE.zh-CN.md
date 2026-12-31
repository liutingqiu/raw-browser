# Raw《在场》R4–R6 验收记录

2026 年 12 月 31 日 · Linux x86-64 · Chrome 159.0.8154.112 · Node 22.23.4 · 分支 `codex/raw-reliability`

**决定**　R4 证据与文件（C06/C07）、R5 观察与断点（C08/C09）和 R6 复杂现场（C10/C12）的核心契约模块及真实 Chrome 159 隔离验证均已通过。三个阶段以零依赖纯 TypeScript 模块落地并编译至 `dist/`，同时注册进发布校验门禁。本轮未修改日常安装、前端视觉动效或公开远端。

## 新增模块

- R4 [evidence-ledger.ts](../../src/evidence-ledger.ts) 实现合并单元格 `rowspan` / `colspan` 展开、脚注关联、中文日期解析（拒绝非法公历日期）、西语小数严格校验（缺地区、单位或列含义时返回 `ambiguous`）、图文冲突双留存、`recheckEvidenceSource` 来源重验，以及基于允许根目录实路径边界与 SHA-256 指纹的文件血缘台账 `createArtifactLedger`（独立维护下载、本地版本、已选上传和站点回执四段关系，清除任务记录不删除用户文件）。
- R5 [observation-journal.ts](../../src/observation-journal.ts) 实现 `createObservationStream`（强制先订阅、缓冲再提交基线水位，游标绑定代际、订阅号、文档代际与序号，重复去重、乱序短等、断档标记、洪峰限额且永不合并或丢弃控制变化、接管与失联事件）与 `createCheckpointRecord` / `reconcileCheckpoint`（默认会话内，跨日需显式 `userOptIn`，无可靠私有存储自动降级会话内，拒绝凭据、cookie、原始 DOM、草稿正文和旧选择器引用，重开仅只读核对）。
- R6 [complex-scene.ts](../../src/complex-scene.ts) 实现 `alignFourLayerObservation`（对齐 DOM、AX、布局与可选像素，显式报告遮罩、命中错位、采样代际失配、视口不符、浮层污染、跨域限制与名称冲突，高置信度像素本身永不授予写权限）与 `createVirtualListCollector`（带步数、行数、时长与无进展预算，按稳定键去重并保留同键冲突，检测窗口空洞与排序变化，人工滚动立即让位且不拉回）。

## 真实 Chrome 159 实测与修正

- 调试 `r456-verify.mjs` 时发现两处测试脚本细节并已修正。其一为 `raw_eval` 将文本 `"422"` 按 JSON 解析为数值 `422`，改为 `String(st) === '422'`。其二为 `MutationObserver` 回调在微任务阶段刷新，改为在异步 IIFE 中等待微任务后再读取计数。
- 单元测试（`evidence-ledger.test.mjs`、`observation-journal.test.mjs`、`complex-scene.test.mjs`）均通过，涵盖缺币种/缺地区拒绝猜测、无效日期、改名重关联、内容替换、零字节、路径越界拒绝、秘密字段拒绝、10,000 行重叠采集、空洞与同键冲突、排序变更、无限加载停滞与人工滚动让位。
- R7 解包制品上执行的 `smoke-extension.mjs --r456-only` 结果如下。
  - R4（T06/T07）读取真实 `rowspan="2"` 表格、脚注、中文日期与西语小数 `1.234,50`，篡改版本后 `recheckEvidenceSource` 报告 `changed`。完成真实 Chrome 正常回执下载与零字节下载、`setInputFiles` 选文件（此时 `siteReceipt` 保持 `unknown`）、`/upload` 返回 422 拒收，以及 `clearTaskRecords` 后确认磁盘用户文件完好（`deletedUserFiles=0`）。
  - R5（T08/T09）在真实 DOM 上触发 `MutationObserver` 25 条突变突发并注入控制接管与断连事件，验证 `lostIntermediateState=true`、`continuitySafe=false`、`controlEvents=2` 与跨日 `opt-in` 断点只读核销。因合并后的 `feed` 事件未超 `maxEvents=5`，`gapFlagged` 如实为 `false`。
  - R6（T10/T12）实测被透明遮罩覆盖且 `aria-label` 与正文冲突的按钮，即使 `pixel.confidence=0.99` 仍返回 `mayDispatch=false` 并同时列出 `TARGET_OCCLUDED` 与 `DOM_AX_NAME_MISMATCH`。在真实 Chrome DOM 上构建 **10,000 条记录仅复用 30 个 `.vrow` 节点**的虚拟列表，经过 `500` 个重叠滚动窗口在 `2754` ms 内返回 `775870` 字节，唯一键数 `10000`、空洞 `0`、冲突 `0`、`coverage="complete"`，DOM 节点数始终保持 `30`，人工滚动场景立即返回 `HUMAN_SCROLL_YIELD` 且 `restoreAllowed=false`。

## 残余限制

- R4–R6 的新契约已打包并随 `dist/` 分发，尚未将其包装为新的独立 MCP 工具名，也不自动修改已有旧 API 的默认语义。
- R4 下载实测在隔离目录完成正常与零字节下载及上传 422 拒收，并发同名无 GUID 场景与改名替换在单元测试覆盖。R5 观察流断档与跨日降级以纯逻辑驱动结合真实 DOM 突变验证，未接入浏览器后台常驻订阅。R6 的 `AX` 层读入来自受控元素属性，像素冲突在纯契约测试中覆盖。
- 仍限于 Linux x86-64 与 Chrome 159 合成站点，未覆盖 Windows、macOS、Edge 与真实业务账户。回退只需移除对应三个新模块及门禁条目。
