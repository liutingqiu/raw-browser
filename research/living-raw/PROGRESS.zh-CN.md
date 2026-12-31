# Raw 在场 · Linux 实施记录

## 2026-12-31　接替与基线

- 唯一 Git 工作目录，分支 codex/raw-reliability，HEAD d36af94。接手时 research/living-raw 和 research/human-lab 未跟踪。保持原始产品文件不变，原始档案另存本地历史。会话索引、续档与构建日志在各自 .local 下，不进包和 Git。
- 已读产品 33 节。采用[技术计划](TECHNICAL.zh-CN.md)、[自审表](REVIEW.zh-CN.md)和[研究协议](../human-lab/PROTOCOL.zh-CN.md)。首次决策点是 R0/R1 完成后的对账。此前版本通过不计入新增能力验收。
- Node 22.23.4、Chrome 159.0.8154.112、.NET SDK 10.0.116 生成 linux-x64 net9.0 独立 host。npm run check:versions、npm run typecheck、npm test 均成功，443 项中 439 通过、4 项 Windows 专属跳过。node scripts/smoke-browser.mjs 通过。
- RAW_TEST_HOST 指向本次单文件构建，node scripts/smoke-extension.mjs 通过。2 个临时 profile、4 个独立 MCP，含后台点击、下载、暂停恢复、安装事务升级与回滚。真实使用的桥接器 0.10.0、扩展 0.9.2 只读状态响应，未切换日常安装。
- 19 份初始档案、150 条情景记忆、19 份封存后记，均为版本 0。初始检查只能证明日期和字段结构。U04 自传比当前现场多了女儿出门的片段，同日顺序和并发写入需要独立测试。

阶段记录保留命令、失败向量、修正、对照真值、限制与回退点。提交号按 git log 的落地顺序在下一条中补记。公开远端保持不动。

原验收文件、十九人自述、初始记忆、当下状态、封存后记和原校验器已封存在本地提交 aecf2e0。产品原文摘要与自审一致，33 节、12 对 C/T、8 个 R 阶段和 8 个 A 工作单编号以及相对链接均已核对。真实 Chrome 的 smoke-page-contracts 也通过。

## 人物连续性 · 起点 b8c8cbe

- 已建立活动目标。原调度树不在本线程可恢复的子会话内。按各自单人 brief 和空白上下文重建，模型逐个核对。人物可拒绝或跳过任何工具。研究协议记载了两处现场校对与三处格式归一。
- 原校验只比较日期，初稿可把同日从 17:55 写回 17:54。新校验比到分钟，记忆限定在上一现场至新现场之间。续档前整段预检，已存同日不可改写，竞争失败不改变内存中已接受版本。
- node --test research/human-lab/lab.test.mjs 通过 4/4，含日期前进、未来记忆、两个独立写进程、缺档、重定向、断点重放。首批六人已完成首周，node research/human-lab/lab.mjs check 恢复 19 人、192 条记忆。故事语义仍需逐段抽检。回退可从 aecf2e0 取原始档案，保留本机追加文件。
