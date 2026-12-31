# Raw《在场》R7 本地候选全链路复核

2026 年 12 月 31 日 · Linux x86-64 · Chrome 159.0.8154.112 · Node 22.23.4 · 分支 `codex/raw-reliability`

**决定**　本地候选制品（`raw-browser-0.9.2.tgz` 共 61 文件与重新构建的 linux-x64 自包含 `raw-edge-bridge`）在 Linux 隔离全链路验收通过。**未切换日常安装，未执行公开远端推送或公开发布，未以真实账户做高影响验收。** Windows、macOS、Edge、真实操作系统输入法、物理触摸屏与真人感知实验仍待后续独立授权和验证。

## 最终验证矩阵

证据保存在本机忽略目录 `research/living-raw/.local/r7-run.wNxarvWv`。全部浏览器测试均加载 `r7-run.wNxarvWv/checked/package` 精确解包制品与 `r7-run.wNxarvWv/native/raw-edge-bridge` 宿主。

| 检查项 | 结果 |
|---|---|
| `npm run check:versions` | 通过（`0.9.2` 一致） |
| `npm run typecheck`、`npm run build` | 通过（`10 compiled, 2 copied`） |
| `verifyPackageArchive` 发布归档门禁 | 通过（61 文件，无源码与研究资料泄漏） |
| `npm test` 全量 Node 测试 | 562 项中 558 通过、0 失败、4 项 Windows 跳过 |
| `smoke-browser.mjs` | 通过 |
| 解包 `smoke-page-contracts.mjs` | 16/16 通过 |
| 解包完整 `smoke-extension.mjs` | 通过（27/27 受管草稿、188 被动回放、6 工作流、15 基础设施、2 profile、4 MCP、worker 重启、临时安装升级与回滚） |
| 解包 `smoke-extension.mjs --r2-only` | 18/18 通过（`pointer` 拦住 `10/10`，`element` 拦住 `9/10` 且 `1/10` 如实保留 `HUMAN_INTERVENTION` 与 `confirmed_applied`） |
| 解包 `smoke-extension.mjs --r3-only` | 通过（T04 50 页含 15 休眠不变、T05 三层滚动脱敏与差异、T11 双读者 100 次交错） |
| 解包 `smoke-extension.mjs --r456-only` | 通过（T06/T07、T08/T09、T10/T12 10,000 行复用 30 节点耗时 `2754` ms） |
| 新旧混合版本 `--compat-only` × 3 组 × 4 路 | 12/12 正确降级为只读（`CAPABILITY_UNSUPPORTED` / `PAGE_METHOD_UNSUPPORTED`） |

## 制品与日志 SHA-256

| 文件 | SHA-256 |
|---|---|
| `raw-browser-0.9.2.tgz` (61 文件) | `26910fb3e05dae228554f8b1f14d282b6f33860bcd781e05fb7f07a883dd4a6a` |
| `native/raw-edge-bridge` | `ce2f97dfdd7b7fcd4810cbbda98d7e39bf7f2d8744d72778b7b239cd3be1f14b` |
| `dist/managed-draft.js` | `fbaf9445ff3993da9586b9e23c00e6466c823272d02f49a29ec3414d424ae1ff` |
| `dist/scene-state.js` | `b1a28e964af5906a820d4619e5536e7c48568f3412c366271c3af829b891ba6a` |
| `dist/evidence-ledger.js` | `8cf3bc4bdf17692d5bfeb4b5ce68bf3cae64aeb398eb393005e2ef7db42c7246` |
| `dist/observation-journal.js` | `925fcedaf6fe8df8f4b03be4a7d0e324d26f746fe9f5b0e35ec627ea8a654b37` |
| `dist/complex-scene.js` | `e5c5fc30d2d6a0b662d5aae5b4c180bcaa8842b3a72d873cfbd77ccbb16025e5` |
| `edge-bridge/extension/bridge-core.js` | `dee93f3e93a1849fd5af4e3026699f8f86e9cd791111c724d2aad1fb72accaa2` |
| `edge-bridge/extension/draft-page.js` | `81859d0b75b693750a88cb37eee29dbefdf2966aad3a89b0aab6bfca21667e84` |
| `r7-node.log` | `dfdce302a33210974c9433c5b8eefedbb505b10dfd56933d95cd73c9e86d9bf4` |
| `r7-browser.log` | `098fdd5e7e6a78f12b6570999370d67841b28ae8daa31d25a49dfe70d34f5012` |
| `r7-page-unpacked.log` | `ed826127eacddc6469aa14c852f1c1ec986537429a48b00bbc10540d75930bfd` |
| `r7-unpacked-full.log` | `f3b35d5fef5b918a1a0eb90c9d57c51a5e23d89fddc257c58c85a639cbcec361` |
| `r7-r2-unpacked.log` | `12a8b60f209ad8744f60baeba6d41e069daaef6d2aefd19c066a800e5864fb46` |
| `r7-r3-unpacked.log` | `1188762e1fb7135728476b454ff17a2ce6f1d81b0c2b51e460b2980f64fc856e` |
| `r7-r456-unpacked.log` | `f0c5e1a47dba20ff6a507523ff96083065ff043736ad57f1358da46a6a68fd15` |
| `r7-compat-oldhost-oldext.log` | `f5c5b6c043b7af3b26aec4607dbef8de49205270b19b56522ae6b47c6629a9ad` |
| `r7-compat-oldhost-newext.log` | `5b7e151bcea32c0642c0b439caff93205624feed4c3e4c6f05d444461b83e3d5` |
| `r7-compat-new-old.log` | `df56ede74ad021a72bbfbcdfd39a340a546016320ccfe34bf26ce4ab1a9848ec` |

## 只读日常服务检查与差异披露

- `raw_status` 返回 `RawChromeBridge/0.10.0`、扩展 `0.9.2`、协议 `1.3`，`owner`、`group` 与 `owned tabs` 均为空。当前有 1 个 `/home/liutingqiu/.raw/edge-bridge/current/raw-chrome-bridge` 进程与 6 个指向 `/home/liutingqiu/mine/raw/mcp/raw-browser-mcp.mjs` 的 MCP 进程，无残留 `Xvfb`、测试浏览器或 `draft-site` 进程。仅凭状态无法证明常驻进程已加载本轮修改。
- `edge-bridge/extension/{manifest.json,popup.html,popup.js,icons}` 相对 `d36af94` 无改动。
- 用当前工作区运行历史脚本 `audit-candidate.mjs` 复核 R0/R1 的 57 文件旧归档 `run.djCm907h` 时，因 HEAD 的 `scripts/verify-release-assets.mjs` 已要求新增 `dist/scene-state.js` 等四个模块而被门禁拒绝，属预期行为。复核旧 57 文件归档需在 `fd71ab1` 检出下执行。
- 后续若需真正对外发布或接入日常安装，仍需先完成 Windows、macOS、Edge 实测，补充真实输入法、物理触摸与完整浏览器重启留存证据，并开展真人感知实验（H1–H4 与 V2–V6）及独立发布审批。

## Linux 收口补强（批次 `r7-close.YGIVPb7A`）

针对此前列出的 Linux 隔离范围内可自主修复与深化的缺口，已在本批完成修正并通过全链路重验。

- **`raw_tabs()` 无筛选超 20 KB 截断修复**　在 [raw-browser-mcp.mjs](../../mcp/raw-browser-mcp.mjs) 中，超过 20 KB 时先切换紧凑序列化，仍超限则优先保留 `owned` 与 `active` 标签页并返回合法 JSON 摘要对象（`truncated: true`、`totalTabs`、`returnedTabs`、`omittedTabs`、`tabs`）。`raw_tabs` 筛选分支同样做安全裁剪，避免返回损坏 JSON。
- **`page.pause(reason, "client")` 通道归属 bug 修复**　真实 Chrome 验证暴露 `browserCdpSend` 与页面命令使用不同 WebSocket `clientId`，导致旧实现走 `browser` 通道暂停后页面通道仍可继续写入。已在 [Program.cs](../../edge-bridge/host/Program.cs) 的 `PumpPageSocket` 中按当前页面连接 `clientId` 路由 `Raw.pause`、`Raw.controlState` 与 `Raw.resume`，并在 [browser.ts](../../src/browser.ts) 中让 `scope === "client"` 经 `this.cdp.send` 发出。重新以 `dotnet publish` 构建宿主并验证客户端 0 在 `tab0` 被 `CONTROL_PAUSED` 拦截，同时客户端 0 在 `ownSecond` 与客户端 1 在 `peerTab` 均正常运行。
- **只读入口 `PageHandle.describeScene()`**　已在 [browser.ts](../../src/browser.ts) 实现并在 [page-operations.js](../../src/page-operations.js) 注册为 `read`，实时采集 URL、标题、三层滚动容器与脏字段计数，严格不读取密码、草稿正文与上传控件值。
- **真实 Chrome 159 深度实测**　R2 增加真实 X11 右键 `contextmenu`（`trusted: true`、`captureFenceMs: 4.3`、零保存按下/释放/变更），`pointer` 与 `element` 各 `10/10` 拦截。R3 验证 52 页无筛选 `raw_tabs()` 返回合法 JSON（<= 20 KB）及 `page.describeScene()` 脱敏。R4 实测同名下载 `same.txt` 碰撞被 `DOWNLOAD_PATH_AMBIGUOUS` 拦截、磁盘改名重关联与覆盖判疑。R5 实测非合并突变超 `maxEvents=5` 触发 `gapFlagged: true` 与 `MAX_EVENTS_REACHED` 并验证 `reconnect()` 禁止离线补全。R6 实测接入真机 `page.axSnapshot()`（`Accessibility.getFullAXTree`）完成真实 AX 按钮对齐，10,000 行复用 30 个 DOM 节点耗时 `2409` ms 返回 `775870` 字节。
- **防篡改审计脚本**　新增 [audit-r7.mjs](audit-r7.mjs)，核验 61 文件 tarball、逐字节解包目录、新宿主与 10 份日志摘要。完整副本通过，篡改日志、tarball、宿主、新增文件与删减文件 5 项异常副本全部被拒绝。

### 收口批次关键 SHA-256

| 文件 | SHA-256 |
|---|---|
| `raw-browser-0.9.2.tgz` (61 文件) | `46da742685b40ae731484500cc003510edf1bbee5f29851b5103e54e78229998` |
| `native/raw-edge-bridge` | `e42a8cb7078845b127762ae09a76ba12b6f90b7a485c7f8b8077a416486f48c7` |
| `dist/browser.js` | `5480fc72349726143268567019124fd9a715384d280c91c59c23c4c2c64e332c` |
| `dist/page-operations.js` | `8c6fff6b036a2929cff61071d3ecb4ef51e3c6f4c23d3209e848252d2fe7eb63` |
| `node.log`（565 项中 561 通过、0 失败、4 项 Windows 跳过） | `d7e58edbb405b48603e3f02d877c5d4da6faf91023e5a75e597672591872bc23` |
| `browser.log` | `14d268394ffc87fd5860fa1db4c4d7ec6f9f174a96f9c26da2b7f9f5f60f705a` |
| `page-unpacked.log`（16/16） | `2df009770b8186783bf8b6c1d26137f9e4c84bdfc681d5a8f3df54f4dd97730e` |
| `unpacked-full.log`（27/27 草稿、188 回放、15 基础设施） | `61447905593618731a75197ba935c3599ab402d0e485d4c660951e663837cea1` |
| `r2-unpacked.log`（18/18） | `297e5a887d45e7ea59160330b247430930f428733a19533710750bc50bb7a97d` |
| `r3-unpacked.log` | `13d8817c8268f69916c2d8a98ae1dae00a77632a6169714a6ffea374013188d0` |
| `r456-unpacked.log` | `6b5a8298a57340c95b059a008ba86a1a62d3318fe7a9a6f8b82072c4b571e8b8` |
| `compat-old-old.log` / `compat-old-new.log` / `compat-new-old.log` | `f5c5b6c0...` / `5b7e151b...` / `21d3dcd6...` |

注：`npm test` 期间 `test/perf-optimizations.test.mjs:352` 曾出现一次瞬时 `WS_CLOSED`，单跑 14/14 及重跑全量 565 项均通过（0 失败），记录备查。仍未覆盖的范围包括 Windows、macOS、Edge、真实操作系统输入法候选窗、物理触摸屏、完整浏览器重启后的存储留存、合成 `paste`、真机像素 OCR 冲突、真实账户与真人感知实验、日常安装切换与公开远端发布。
