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
