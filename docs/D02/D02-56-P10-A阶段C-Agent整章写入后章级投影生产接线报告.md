# D02-56 · P10-A 阶段C · Agent 整章写入后章级投影生产接线报告

- 日期：2026-11-30
- 依据：D02-40（冻结实施任务书）/ D02-46（阶段B退出裁定）/ D02-47～50（投影与候选保护契约）/ D02-52（章级投影与跨库兼容）/ D02-53（A3 按 role 增量）/ D02-54 与 R1、R1-R2（H-07 导入与界面契约）/ D02-55、D55-R1（双库集成与遗留段序）
- 性质：**只补 D02-51 的 F5**（Agent 主创作链缺章级投影），不重做投影器、不重做 H-07、不启动 H-10
- 代码提交：`3ce9be1`（本报告单独提交，SHA 见 §十二）

---

## 一、F5 原始缺口与修改前真实调用链

### 1.1 调用链（修改前，实测）

```
Agent 工具 set_storyboard（structured_spec=1）
  → writeStructuredStoryboard()            tools.js（旧）
      → txProject(projectId) {             ← 事务唯一出口
            [clear?] deleteStoryShot(...)
            insertStoryShot / updateStoryShot     → story_shots
            writeShotAssets(...)                  → shot_assets
        }                                  ← 事务在这里就结束了
  → 返回文本："…本阶段只写故事镜表（story_shots）：未生成段、未写 legacy shots。
              结构化项目此时**不可出片**，等阶段 C 投影后再走渲染。"
```

**没有任何 `projectChapterUnits()` 调用**。`grep -n projectChapterUnits`（基线 `a692fd4`）无匹配。

### 1.2 真跑复现（同一探针、同一数据，只换代码版本）

取证文件：`docs/D02/evidence/D02-56-before-after.txt`（用 `git worktree` 检出基线到独立目录跑，不改工作区）

```
--- 修复前（worktree @ a692fd4）---
RETURN  : …本阶段只写故事镜表（story_shots）：未生成段、未写 legacy shots。
          …结构化项目此时**不可出片**，等阶段 C 投影后再走渲染。
SEG_IDS : [{"shot_no":1,"segment_id":""},{"shot_no":2,"segment_id":""}]
SEG_ROWS: 0

--- 修复后（HEAD 工作区）---
RETURN  : …章级投影已在同一事务内完成（1 章：第1章）：新建段 2、更新段 0、未变化段 0；
          生成段已建立，不再有"镜已写入但无段"的中间态。
SEG_IDS : [{"shot_no":1,"segment_id":"seg_ad0557…"},{"shot_no":2,"segment_id":"seg_f4a554…"}]
SEG_ROWS: 2
```

即：修复前**镜写了但没有段**，`segment_id` 全空，且返回值把"无段"当成正常终态报给 LLM。

### 1.3 为什么单镜路径补救不了

`update_shot` 的结构化分支确实会调 `projectSceneUnits()`（单场次），但：

- 它只在**改单镜**时触发，`set_storyboard` 整批写入不会经过它；
- 它是**场次级**入口，多场次章节里一次只投一个场次，且不会给章内 idx 跨场次连续编号（D55 已把这件事交给 `projectChapterUnits` 的 `idxOffset`）。

所以"Agent 写完整章后没有段"是一条独立缺口，只能由 `set_storyboard` 自己补。

---

## 二、修改后的完整生产调用链

```
Agent 工具 set_storyboard（structured_spec=1）                       tools.js:2202
  → writeStructuredStoryboard()                                      tools.js:2369
      → txProject(projectId) {                                       ← 唯一事务出口（原有）
            assertProjectLocked(projectId)
            targetChapters = 章节解析（前置校验，在 clear 之前）        tools.js:2395
            [clear?] assertNoRenderCandidates(逐章)                  tools.js:2402  ← D56-02
            [clear?] deleteStoryShot(...)
            insertStoryShot / updateStoryShot  → story_shots
            writeShotAssets(...)               → shot_assets（按 role 增量，D53 语义未动）
            for (ch of 去重后的本批章节)                              tools.js:2528  ← D56-01
                projectChapterUnits({ projectId, chapterId: ch.id,
                                      writer:'agent.set_storyboard' })
                  → txProject 嵌套复用（同项目锁已在手）
                  → [每个场次] projectSceneUnits({..., trace:false, idxOffset})
                        → 段身份裁决 / 候选守卫 / 跨段守卫
                        → INSERT|UPDATE shots（只写 A 组） + segment_id 回写
                        → 0 镜段清理（有候选则 blocked）
                  → 遗留段排到末尾（D55-R1，只写 shots.idx）
                  → afterCommit(章级运行追踪)
            afterCommit(本批投影摘要 → logger.info)                   tools.js:2545
        }                                                             ← 一次 COMMIT
  → 返回文本：新增/更新镜 + 资产绑定镜数 + 投影的章数/新建/更新/未变化段数 (+ 非零项)   tools.js:2548
```

要点（逐条对应任务书 §三 D56-01）：

| 要求 | 落点 |
|---|---|
| 本批涉及章节去重 | `touchedSeen` / `touchedChapters`（按首次出现顺序，`tools.js:2521-2527`） |
| 逐章调正式入口 `projectChapterUnits` | `tools.js:2528-2542`，不复制投影逻辑 |
| 在同一最外层 `txProject` 内 | 投影循环**写在原 `txProject` 回调体内**，没有另开事务 |
| 多章批次逐章投、失败整批回滚 | 同一事务 ⇒ 任一章抛错即整体 ROLLBACK（证据见 §四） |
| 不允许只投最后一章 | 循环遍历全部去重章节（D56-03 用两章验） |
| 不允许按镜调 `projectSceneUnits` 模拟整章 | 只调章级入口；`projectSceneUnits` 的调用发生在投影器内部 |
| 不允许提交后异步补投影 | 无任何 `setTimeout`/队列/第二次事务；`afterCommit` 只用于**日志** |
| 沿用章级入口既有锁/候选/段身份/idx/afterCommit | 全在 `project-units.js`，本次未改一行 |

---

## 三、事务边界图

```
            ┌──────────────────── txProject(projectId)  [项目 advisory lock / BEGIN IMMEDIATE] ────────────────────┐
            │                                                                                                     │
set_storyboard │  ① 章节解析与前置校验                                                                              │
            │  ② [clear] assertNoRenderCandidates(章)  ← 有候选 ⇒ 抛错，本事务内一行未改（零写入）               │
            │  ③ [clear] deleteStoryShot ×N（A2 delete 审计）                                                    │
            │  ④ insertStoryShot / updateStoryShot（A2 create/update 审计）                                       │
            │  ⑤ writeShotAssets（A3 差集审计，同事务）                                                          │
            │  ⑥ projectChapterUnits(ch1)  ← 嵌套 txProject 复用，不新开事务                                     │
            │       └ projectSceneUnits(scene) ×n（候选守卫先于任何段写入）                                       │
            │  ⑦ projectChapterUnits(ch2) …（同上，失败 ⇒ ①~⑦ 全部回滚）                                         │
            │  ⑧ afterCommit(日志)  ← 入队，等 COMMIT                                                             │
            └────────────────────────────────────── COMMIT ──────────────────────────────────────────────────────┘
                                                     ↓ 仅此处之后
                                            logger.info 输出投影摘要
```

三点必须说清：

1. **资产创建也在同一事务**：`writeShotAssets` 内部的 `resolveShotAssets` 会在事务内建资产（缺的资产按名创建），失败时连资产一起回滚（D54-02 已确立，本轮未改）。
2. **嵌套不是"两个事务"**：`txProject` 用 `_lockedProjects` 记账，外层已持锁时内层直接执行回调（`db.js` 既有分支），所以镜、绑定、投影、审计同属一个 COMMIT。
3. **日志在 COMMIT 之后**：`afterCommit` 队列由 `db.js` 按 `txDepth` 裁决，最外层提交后 flush、任一回滚清空（D53-02 机制，本轮复用）。

---

## 四、多章节行为与失败回滚证据

| 场景 | 用例 | 实测 |
|---|---|---|
| 两章同批，各 1 镜 | SQLite `D56-03` / PG `PGD56-02` | 两章各建 1 段，`shots.chapter` 各自正确，段 id 不同，各自 `idx=1` |
| 两章 3+2 镜 | SQLite `D56-15` | 第一章 `idx=[1,2,3]`、第二章 `idx=[1,2]`（不跨章累加） |
| **第二章投影失败 ⇒ 第一章也回滚** | SQLite `D56-07` / PG `PGD56-04` | 第二章预置一条 `scene_uid=''` 的镜 ⇒ `CHAPTER_HAS_UNSCOPED_SHOTS`；回滚后 `story_shots` 只剩预置那条、第一章段 0 行、审计条数不变 |
| 资产非法 ⇒ 镜/绑定/段/审计一起回滚 | SQLite `D56-06` / PG `PGD56-03` | `ASSET_NOT_FOUND`；`story_shots` 0 行、段 0 行、`shot_assets` 0 行、`story_shot` 审计 0 条 |
| 候选冲突（投影中途失败）| SQLite `D56-08` | `UNIT_SEGMENT_CANDIDATE_CONFLICT`；同批另一镜的"甲改"也不许留下；候选逐列不变 |

PG 侧关键输出（`docs/D02/evidence/D02-56-pg-d56.txt`）：

```
PASS  PGD56-04  第二章投影失败（未分场镜）⇒ 第一章镜/绑定/段/审计一并回滚
      err=CHAPTER_HAS_UNSCOPED_SHOTS ss=1/1 ch1seg=0 logs=10/10
PASS  PGD56-03  A3 与投影同事务：绑定成功时建段；资产非法时镜/绑定/段/审计一起回滚
      bind=character/prop err=ASSET_NOT_FOUND ss=1/1 seg=1/1
```

---

## 五、`clear` 候选保护证据（D56-02）

实现：`clear=true` 时，**删除任何 `story_shots` 之前**逐章调 `assertNoRenderCandidates(db, projectId, ch)`。

- 该函数原本是 `db.js` 里 `Chapters.remove` 用的私有函数（D53-01 建的），本轮**只是加 `export`**，
  没有复制第二份 SQL。理由：删章与 clear 都在问同一个问题——"本章生成段上还挂着 `shot_videos` 吗"，
  两处各写一遍迟早分叉（一处查 `shots.chapter`、一处查 `chapter_id`，或一处漏掉 `project_id`）。
- 命中即抛 `CHAPTER_HAS_RENDER_CANDIDATES`，`detail.segments` 列出受影响的段与候选数。
- 不自动删候选、不迁移候选、没有 `force` 豁免；legacy 项目此分支不改（`isStructuredSpec` 已在上游分流）。

实测（`D56-10` / `PGD56-05`）：

```
err=CHAPTER_HAS_RENDER_CANDIDATES ss=1 seg=1 logs=9/9      ← 镜行、段行、审计条数全不动
候选逐列比对 before/after：JSON 全等（shot_id / selected / input_hash 未动）
```

反向对照（`D56-11`）：无候选时 `clear=true` 正常执行——旧镜清空 2 条、旧段被 stale 清理、新段 1 条 `idx=1`。

---

## 六、段 ID / 候选字段 / A 组字段前后核对

| 项 | 判据 | 结果 |
|---|---|---|
| 段 id 派生规则 | 未改 `project-units.js` 一行（本次只动 `tools.js` + `db.js` 的一个 `export`） | 同一逻辑段更新时 id 稳定（`D56-02` 前后 id 相等；`D56-12` 重复提交 id 不变） |
| 候选字段 | `D56-08`（冲突时）/ `D56-10`（clear 拒绝时）/ PG `PGD56-05` 均做整行 JSON 全等比较 | `shot_id` / `selected` / `input_hash` / 其余列全部不变 |
| A 组投影字段 | `D56-01`：段 `visual`/`camera` 与镜一致；`D56-02`：改镜后段 `visual`/`camera` 跟着变 | 一致 |
| B/C/E 组 | 投影器既有行为，本次未触碰（`D56-01` 检查 `shot` 审计 0 条） | 生成参数 / 产物 / 快照未被写入 |
| `story_shots.segment_id` | `D56-14`：每条镜的 `segment_id` 都指向存在的段，且段序 === 镜序 | 无悬空指针 |

---

## 七、SQLite 执行证据

### 7.1 本轮新增专项（15 条）

```
命令：IC_DATA_DIR=<tmp> node --test --test-force-exit tests/d02-56-agent-projection.test.mjs
退出码：0（15/15）
```

| 用例 | 断言重点 |
|---|---|
| D56-01 | 单章两镜 → 2 镜 2 段、映射正确、`shot` 审计 0、返回含"新建段 2" |
| D56-02 | 更新已有镜 → 段内容同步、段 id 不变 |
| D56-03 | 两章同批 → 两章都建段、互不串 |
| D56-04 | 同批"改 1 + 加 3" → 3 段、保序、第 1 段身份稳定 |
| D56-05 | A3 增量：只提交角色 ⇒ 道具绑定保留 |
| D56-06 | 资产名不存在 ⇒ 整批拒绝，镜/段/绑定/审计全 0 |
| D56-07 | 第二章投影失败 ⇒ 第一章全部回滚 |
| D56-08 | 有候选段被改内容 ⇒ `UNIT_SEGMENT_CANDIDATE_CONFLICT`，整批回滚、候选不变 |
| D56-09 | 候选在别的段上 ⇒ 不误伤，本次照常成功 |
| D56-10 | clear 有候选 ⇒ `CHAPTER_HAS_RENDER_CANDIDATES` 且零写入 |
| D56-11 | clear 无候选 ⇒ 正常执行、旧段被清理、新段建立 |
| D56-12 | 重复提交 ⇒ 镜/段身份与审计条数不变（`未变化段 2`） |
| D56-13 | 某场次镜被删空后再写 ⇒ 遗留段让出 idx、章内唯一 |
| D56-14 | 返回成功即无悬空段指针、段序 === 镜序 |
| D56-15 | 两章 3/2 镜 ⇒ 每章 idx 独立 |

原始输出：`docs/D02/evidence/D02-56-sqlite-d56.txt`。

### 7.2 全量

```
命令：IC_DATA_DIR=<tmp> node scripts/test-runner.mjs
结果：# tests 1373 / # pass 1345 / # fail 17 / # skipped 11
退出码：1  ← 因 17 条历史失败，新增失败 0
对照：与基线 full-baseline17.log 按用例名 + 原因签名逐条比对 —— 共 17 条，原因一致 17，不一致 0
```

原始输出：`docs/D02/evidence/D02-56-sqlite-full.txt`（含 17 条失败名单）。
本轮测试数从 1358 增至 1373（+15，全是新增用例），通过数 1330 → 1345。

---

## 八、PostgreSQL 执行证据

```
命令：PGHOST=127.0.0.1 PGPORT=55433 PGUSER=postgres PGDATABASE=infinite_creation_test \
      node scripts/verify/tst-d56-pg.mjs
库名自检：脚本首行校验 DATABASE_URL 的库名必须是 infinite_creation_test，否则 exit 2
入口：真实 Agent 工具 runTool('set_storyboard')，不是只调 core 函数
退出码：0（8/8）
```

| 用例 | 核心证据 |
|---|---|
| PGD56-01 | 2 镜 2 段、`idx=1,2`、`shot` 审计 0 |
| PGD56-02 | 两章各 1 段、互不串 |
| PGD56-03 | 绑定成功建段；坏资产 `ASSET_NOT_FOUND` 后镜/段/审计不变 |
| PGD56-04 | 第二章 `CHAPTER_HAS_UNSCOPED_SHOTS` ⇒ 第一章段 0 行、审计 10/10 |
| PGD56-05 | clear 遇候选 ⇒ `CHAPTER_HAS_RENDER_CANDIDATES`，镜/段/候选/审计零变化 |
| **PGD56-06** | **同项目两进程并发 Agent 写入**：`shot_no=1,2,3,4` 不重号、段 4 条、`idx=1,2,3,4` 唯一（镜号由项目锁内 `MAX+1` 分配） |
| PGD56-07 | 重复请求幂等：`未变化段 2`、镜/段 id 不变、审计 11/11 |
| PGD56-08 | 多场次 `idx=1,2,3`、段序 === 镜序 |

原始输出：`docs/D02/evidence/D02-56-pg-d56.txt`；既有专项回归汇总：`docs/D02/evidence/D02-56-pg-regression.txt`。

---

## 九、既有回归（本轮改动只涉及 Agent 接线与一处导出，投影器/锁/候选语义未动）

| 批次 | 结果 | 退出码 |
|---|---|---|
| SQLite：D56 专项 | 15 / 15 | 0 |
| SQLite：全量 | 1373 / 1345 / 17 / 11 | 1（历史失败） |
| PG：D56 专项 | 8 / 8 | 0 |
| PG：D55-R1 遗留段序 | 10 / 10 | 0 |
| PG：D55 集成 | 8 / 8 | 0 |
| PG：D54-R1 导入顺序/活任务 | 5 / 5 | 0 |
| PG：D54 H-07 | 9 / 9 | 0 |
| PG：D53 数据安全 + A3 | 全通过 | 0 |
| PG：投影/候选/跨段 | 13 / 13 | 0 |
| PG：项目锁 P2 | 19 / 19 | 0 |

SQLite 侧 D53 A3 增量、D54 导入、D54-R1、D54-R1-R2、D55、D55-R1、D49/D50 候选保护、D52 章级投影、D53 删章事务均在上述全量里执行并通过（详见 `D02-56-sqlite-full.txt` 的 `# pass 1345`）。

---

## 十、17 条历史失败签名对照

- 基线文件：`%TEMP%\full-baseline17.log`（D54-R1 时固化，D55 / D55-R1 / 本轮均未被动过）
- 本轮日志：`%TEMP%\full-d56.log`
- 对照脚本口径：**用例名 + 失败原因签名**双向 diff
- 结果：`共 17 条；原因一致 17，不一致 0` —— **无新增失败，无历史失败被改绿，无删除/跳过**

---

## 十一、生产库指纹（前后一致）

| 项 | 值 |
|---|---|
| 路径 | `data/ic.db` |
| SHA-256 | `b2ebdb5435fcf573a95a48fc444e0733d0fd7af41333b39c8a7ea34f7336d757` |
| 大小 | 8,089,600 B |
| mtime | 2026-11-26 14:31:33 |

本轮全程未连接、未写入生产库；SQLite 测试一律 `IC_DATA_DIR=<mktemp -d>`，PG 只连 `infinite_creation_test`（脚本前置库名自检）。

---

## 十二、修改文件清单与 commit SHA

| 文件 | 工作项 | 改动 |
|---|---|---|
| `lib/agent/tools.js` | D56-01/02/03 | 4578 行（+88/−4）：导入 `projectChapterUnits`/`assertNoRenderCandidates`/`afterCommit`；`writeStructuredStoryboard` 加章节前置校验、clear 候选保护、逐章投影与投影摘要、返回文案重写 |
| `lib/core/db.js` | D56-02 | `assertNoRenderCandidates` 加 `export`（**唯一**改动，规则本体未动） |
| `tests/d02-56-agent-projection.test.mjs` | 新增 | 435 行 / 15 条 |
| `scripts/verify/tst-d56-pg.mjs` | 新增 | 359 行 / 8 项（含两进程并发） |
| `tests/set-storyboard-structured.test.mjs` | 契约更正 | 3 处断言按 D56-01 更正（见 §十三 第 1 条） |
| `tests/d02-53-agent-a3.test.mjs` | 契约更正 | 1 处断言（同上） |
| `docs/D02/evidence/D02-56-*.txt` | 新增 | 5 份取证（before-after / sqlite-d56 / sqlite-full / pg-d56 / pg-regression） |

- **代码提交：`3ce9be1`**（11 文件，+1,070 / −13；其中 `tools.js` +88/−4、`db.js` +11/−1）
- 本报告单独提交，SHA 见消息尾部
- 零 DDL、零 schema manifest、零 `VOLATILE`、零 D02-40 / D01 / 19 项架构决策改动

---

## 十三、必须披露的三件事

1. **改了 3 处旧断言**（`B06-01` / `B06-08` / `D53-AG-01`）。它们原本断言"结构化项目不产生 `shots` 行 / `segment_id` 恒空 / 不可出片"——那是 B-06 落地时**投影还没接线**的现状，不是需求，而且正好就是 F5 本身。改成更强判据：段必须存在、`segment_id` 必须指向真实段、且 `shot` 实体**零审计增量**（走 legacy 写入口必然有日志）。位次没降：原来是"没写"，现在是"由投影写出且没走旧入口"。
2. **返回值语义变了**：不再有"未生成段 / 等阶段 C 投影 / 不可出片"。如果有下游提示词或 skill 文案引用了旧措辞，需要同步更新（本仓库内已无引用，`grep` 已核）。
3. **`clear=true` 现在可能被拒**：本章任一段挂 `shot_videos` 时会拿到 `CHAPTER_HAS_RENDER_CANDIDATES`。这是有意的行为收紧（D56-02），用户需先处置候选再重写本章。

---

## 十四、尚存风险与未执行事项

**风险**

1. **clear 的候选检查按 `shots.chapter = chapter.title` 匹配**（沿用删章同一份规则）。若某章改过标题而旧段仍挂旧标题，这些旧段不在检查范围内 ⇒ 理论上可能漏判。属既有数据一致性问题（D55-R1 已把"章改名后的 0 镜段"登记为未处理），本轮不扩大范围。
2. **`blocked` 只报告不阻断**：投影保留带候选的旧段时，本次仍返回成功（文本里明确提示"N 个旧段仍挂生成候选"）。这是 D49/D50 既定语义（保留 ≠ 阻断），不是本轮新增。
3. **clear + 重写会产生新段身份**：旧段（0 归属、无候选）被 stale 清理后，新镜拿到的是 `alt` 身份而非旧 base id（`decideSegmentId` 的 fail-closed）。语义正确，但"段 id 长期稳定"这一诉求在"整章重写"场景下不成立——若下游有按段 id 长期引用的需求，需要架构确认。
4. **多章批次的投影是串行的**：N 章 = N 次章级投影，同事务内顺序执行。章数很多时事务会偏长（当前导入/创作实际是单章或少量章，未做批量优化）。

**未执行**

1. **H-10 整章重生成接管**：任务书禁止启动，未做。
2. **真实业务项目端到端**：生产库 14 个项目 `structured_spec` 全 0，本轮仍是隔离测试项目；不得据此声称"真实业务项目已跑通"。
3. **阶段 D/E/F**：未启动。
4. **A4/A5 写入器的创作入口接线**：仍归阶段 E（D02-46 裁定），本轮未碰。
5. **章级投影的并发压测（多章同批 + 多进程）**：只做了"两进程并发 `set_storyboard`（单章）"，没有做"两进程各自跨两章"的压测。

---

## 十五、退出条件逐项判定

| 退出条件 | 判定 | 依据 |
|---|---|---|
| Agent `set_storyboard` 已有真实章级投影调用方 | **满足** | `tools.js:2528`；`D56-01` / `PGD56-01` 实际执行 |
| 多章节批次全部投影 | **满足** | `D56-03`（2 章）、`D56-15`（2 章 3/2 镜）、`PGD56-02` |
| 镜头、资产绑定、投影在同一项目事务 | **满足** | 投影循环写在原 `txProject` 回调体内；`D56-07` / `PGD56-04` 证明失败整批回滚 |
| 投影失败整批回滚 | **满足** | 同上 + `D56-06` / `D56-08` / `PGD56-03` |
| clear 不会破坏候选宿主 | **满足** | `D56-10` / `PGD56-05`：`CHAPTER_HAS_RENDER_CANDIDATES` 且镜/段/候选/审计零变化 |
| 段 ID、候选、A3 语义及 D55-R1 段序契约未被破坏 | **满足** | 投影器零改动；`D56-02`/`D56-12` 段 id 稳定；`D56-13` 遗留段序唯一；D53/D55-R1 回归全通过 |
| SQLite 与 PostgreSQL 专项全部通过 | **满足** | 15/15、8/8，均 exit 0 |
| 既有回归通过 | **满足** | PG 七组专项全 exit 0；SQLite 全量 1345 pass |
| 17 条历史失败签名不变，新增失败为零 | **满足** | 17/17 原因一致；1373−1358=15 且全部新增用例通过 |
| 冻结文件、DDL、Manifest、VOLATILE、真实生产库未被修改 | **满足** | `git show --stat 3ce9be1`；生产库 SHA/mtime 未变 |

**结论：建议 D02-56 通过**（仅代表 F5 接线完成）。
阶段 C 仍未整体验收：H-10 与真实业务项目端到端未做，A4/A5 创作入口仍在阶段 E。

---

## 十六、未修改的冻结物与数据边界（明确声明）

- 未修改：`docs/D02/D02-40-P10-A正式实施任务书冻结版.md`、`docs/D01/*`、19 项已批准架构决策、
  `lib/core/schema/*`（DDL / manifest）、`lib/core/changelog.js` 的 `VOLATILE` 配置。
- 未修改：`lib/core/render/project-units.js`（段身份、候选保护、段序、锁语义全部原样）、
  `lib/core/render/shot-assets.js`（A3 role 增量语义原样）、`lib/core/storyboard-import.js`（H-07 主链原样）。
- 数据边界：SQLite 测试全部用 `IC_DATA_DIR=<mktemp -d>` 隔离库；PostgreSQL 只连 `infinite_creation_test`（脚本前置库名自检）；生产库 `data/ic.db` 全程零连接，SHA-256 前后一致。
