# D02-56-R2 · P10-A 阶段C · Agent 清空与删章「孤儿候选段归属」收口报告

- 日期：2026-11-30
- 依据：D02-40（冻结任务书）/ D02-50（候选跨段归属）/ D02-53（数据安全收口）/ D02-55-R1（遗留段序）/ D02-56（章级投影接线）/ D02-56-R1（章改名边界）
- 性质：**先调查、后决策**。结论：**A2 审计无法完整、可靠地还原段的历史章节归属 ⇒ 本轮不实施代码修复**，交付完整边界调查报告 + 证据工具链 + 双库实测 + 独立架构变更建议
- 代码提交：`ce87b34`（**生产代码 0 行改动**，仅新增测试/快照工具/证据）；本报告单独提交

---

## 一、调查范围（实际读取的文件）

| 类别 | 文件 |
|---|---|
| 文档 | `docs/D02/D02-40…冻结版.md`、`D02-50`、`D02-53`、`D02-55-R1`、`D02-56`、`D02-56-R1` 报告 |
| 源码 | `lib/core/db.js`、`lib/core/render/global-no.js`、`lib/core/changelog.js`、`lib/core/render/project-units.js`、`lib/agent/tools.js`、`app/api/projects/[id]/chapters/[cid]/route.js`、`lib/core/utils.js` |
| 测试 | `tests/d02-56-r1-clear-rename.test.mjs`、`scripts/verify/tst-d56-r1-pg.mjs`（并新增 R2 两份） |
| 表结构 | `change_logs`（db.js:336）、`shots`/`story_shots`/`shot_videos`/`shot_assets`/`shot_blockings`/`shot_actions`/`shot_states`/`scene_states`（schema/tables.js） |

---

## 二、当前候选保护机制（已核实事实）

```
chapterSegmentIds(db, pid, chapter)            db.js:1462
  ① 稳定关联：story_shots WHERE project_id=? AND chapter_id=?  → segment_id（非空）
  ② 标题关联：shots WHERE project_id=? AND chapter=?            ← 投影写下的标题快照
  → 取并集，仅保留本项目真实存在的段行（shots.project_id=?），每段带 matched_by

renderCandidatesOf(db, pid, chapter)           db.js:1491
  → 对上面这批段查 shot_videos（按 200 分批）→ [{segment_id, candidates, matched_by}]

assertNoRenderCandidates(db, pid, chapter)     db.js:1516
  → 命中即 throw code=CHAPTER_HAS_RENDER_CANDIDATES，detail={chapter_id, chapter_title, segments[]}
```

两处调用：

| 入口 | 位置 | 事务 |
|---|---|---|
| 结构化删章 | `Chapters.remove` → `txProject` → 锁内重读章节 → guard | 与级联删除同一事务（D53-01） |
| Agent `clear` | `writeStructuredStoryboard` → 逐章 guard（`tools.js:2417`），在删除任何 `story_shots` 之前 | 与写镜/绑定/投影同一 `txProject`（D56-01） |

**这两条当前归属通道都已实测有效**（R1 报告 + 本轮 `R2-09`/`PGR2-07`）。本轮要回答的是第三条：**已经没有当前关联的段**。

---

## 三、`story_shots` 完整事件链（源码事实）

```
① insertStoryShot(fields)                       global-no.js:217
     └ txProject → 取 global_no → INSERT → recordChange(create, after=落库后整行)
       after 里含 chapter_id / scene_uid / segment_id（写入时通常是 ''）

② 投影分配 segment_id                           project-units.js:217
     └ db.prepare('UPDATE story_shots SET segment_id = ?, updated_at = ? WHERE id = ?')
       **裸 SQL，不调用 recordChange**

③ updateStoryShot(id, fields)                   global-no.js:272
     └ 锁内重读 before → UPDATE → recordChange(update, before, after)
       但 recordChange 在 `contentChanged(entity,b,a)` 为假时**直接 return null**（changelog.js:326）
       而 VOLATILE.story_shot 含 segment_id（changelog.js:152）⇒ **只改指针 = 不产日志**

④ deleteStoryShot(id)                           global-no.js:320
     └ txProject → 锁内重读 before → DELETE(changes 必须=1) → recordChange(delete, before=整行)
       before 含 chapter_id / segment_id

⑤ Chapters.remove 级联（结构化）                db.js:1406+
     └ 锁内重读章节 → guard → 逐条 recordChange(delete) 后物理删除
       story_shot 的 meta 额外带 `segment_id`（db.js:1565）
```

`segment_id` 的**生成**：

| 生成方式 | 公式 | 是否可由 live 数据反推 |
|---|---|---|
| 基础身份 | `seg_` + sha256(`projectId:chapterId:sceneUid:idx`)[:32]（project-units.js:730） | **可以**（需知道 sceneUid 与 idx 范围） |
| 备选身份（冲突时） | `seg_` + sha256(baseId、alt 标记与排序后的镜 id 全集，用竖线连接)[:32]（project-units.js:743） | **不可以**（镜已被删时镜 id 无从得知） |
| 显式指定 | `projectSceneUnits({ units:[{segment_id}] })` 允许调用方自带 id | **不可以**（任意字符串） |

⇒ 段 id **并不总是**可由项目数据确定性反推。这条本身就足以否定"仅凭 id 反推归属"的完整性。

---

## 四、A2 `before`/`after` 的真实含义与限制

**能证明的**：

- `delete` 的 `before` 是**锁内重读的整行**（`deleteStoryShot` ②），实测逐列等于删除前真实行（`R2-01` / `PGR2-01`）；
- 因此"**在删除那一刻**，属于章节 C 的镜 X 指向段 S"是**可证明事实**（`R2-02` / `PGR2-02` 复现）；
- `update` 只有在**同时改了非 VOLATILE 内容**时才落日志，而 before/after 是整行 ⇒ 顺带记录了当时的指针（`R2-03`）。

**不能证明的**（本轮实测）：

| 缺口 | 证据 |
|---|---|
| 投影改指针**完全不留痕** | `R2-04` / `PGR2-03` / `D02-56-r2-evidence.txt`：合并两段后第 2 镜 `segment_id` 从 `seg_1730…` 变成 `seg_abfa…`，`change_logs` **+0** |
| 走 `updateStoryShot` 只改指针同样不留痕 | 探针：`segment_id: '' → seg_synthetic_pointer`，`story_shot` 日志 1 → 1（只有 create） |
| 一条日志无法区分"专属"还是"共享" | `R2-05` / `PGR2-04`：两章镜同时指向同一段时，delete 日志只说明"该章的镜曾指向它" |
| 日志可被删除/改写后仍"看起来一致" | `R2-07`（抹掉 `segment_id` 字段）、`R2-08`（删掉整条 delete 日志） |

**结论**：`before.segment_id` 只能回答"删除瞬间指向谁"，**不能**回答"这个段历史上的归属集合"，更不能回答"它现在属于谁"。

---

## 五、事务提交与回滚（源码 + 实测）

| 问题 | 结论 | 依据 |
|---|---|---|
| 业务写入与 A2 记录是否同事务 | **是** | `insertStoryShot`/`updateStoryShot`/`deleteStoryShot` 都在 `txProject(...)` 回调内调用 `recordChange`；`recordChange` 只做 `INSERT INTO change_logs`，不自开事务 |
| 失败/回滚时审计是否一起回滚 | **是**（实测） | `R2-01` 后半段：让 `DELETE FROM story_shots` 抛错 ⇒ 镜仍在、`story_shot` 日志条数不变 |
| 是否存在"业务提交、审计没提交" | **源码内不存在** | 两者同一连接、同一事务；无异步补写路径 |
| 是否存在"审计提交、业务没提交" | **源码内不存在** | 同上（`afterCommit` 只用于运行日志，不写 change_logs） |
| 事务外的审计写入 | 仅 `rollbackLogs` 的 `action='rollback'`（结构化项目已禁，D52-DEC-02） | `changelog.js:519` |

---

## 六、日志生命周期与完整性

| 项 | 事实 | 证据 |
|---|---|---|
| 唯一自动清理点 | `Projects.remove` 级联删除本项目日志 | `db.js:928`（含注释"变更日志随项目删除一并清除"） |
| 是否存在日志清理/归档脚本 | **仓库内无** | `grep -rn "DELETE FROM change_logs" lib app scripts` 仅命中 `db.js:928`；`scripts/` 内无清理逻辑 |
| 是否有"删除指定日志"的 API | **没有** | `changelog.js` 只有 `recordChange` / `listChanges` / `countChanges` / `rollbackLogs`（写新日志，不删旧） |
| 回滚是否改写旧日志 | 不改写，只新增 `revert_of`/`reverted_by` | `applyInverse` 走 `recordChange` |
| 外部直接改库 | **无法由源码证明** | 任何有 DB 权限的运维/脚本都能 `DELETE`/`UPDATE`；本轮用 `R2-07`/`R2-08` 演示"改完之后从源码侧看不出来" |

**必须说清**：`grep 不到删除接口` ≠ `日志不可篡改`。本轮只证明"**应用自身**不会删/改日志"，不能证明部署环境、备份恢复、人工 SQL 不会。

---

## 七、排序与"事件先后"的可证明范围

| 字段 | 事实 | 含义 |
|---|---|---|
| `ts` | `now()` = `Date.now()`，**毫秒整数**（utils.js:6） | 同毫秒内多事件不可分 |
| `id` | `uid()` = `crypto.randomUUID()`（utils.js:5） | **随机**，不含时间序 |
| 排序 | `ORDER BY ts ASC/DESC, id ASC/DESC`（changelog.js:374、519） | **稳定**（可重复、可分页），但**不是因果序** |
| 实测 | `R2-04` 的两次投影在**同一毫秒**内完成（`ts` 相差 1ms 的日志见于 `D02-56-r2-evidence.txt`：`…099` 与 `…100`） | 同毫秒场景真实存在 |

⇒ 任务书 §3.3 的要求成立：**稳定排序不等于真实因果顺序**。当"谁先谁后"会影响归属判断时（例如同一段先后被两章持有），必须判定为**无法证明**，不得靠 `ts`/`id` 选边。

---

## 八、历史归属证据分类（每类附实测样例）

| 证据情况 | 本轮实测 | 能否据此建立历史关联 |
|---|---|---|
| 唯一、完整、可验证的章节归属 | **没有任何场景达到这个标准**——"完整"要求指针变化也留痕，而它根本不留 | 不能 |
| 多条证据指向同一章节 | `R2-03`：create/update/delete 三条都带 `chapter_id=C` | 只能证明"曾指向"，不能证明"专属且一直属于" |
| 不同时期合法归属变化 | `R2-04`：指针从 S1 换到 S2，**无日志** | 不能（变化不可见） |
| 同一时期相互矛盾 | `R2-05`：C1 与 C2 的镜同指 S；delete 日志只留 C2 的痕迹 | 不能（会误判） |
| 没有历史记录 | `R2-06`：直插孤儿段，零日志 | 不能（不得推断） |
| 审计缺字段 | `R2-07`：抹掉 `before.segment_id` | 不能（视为无法证明） |
| 审计被删/被改 | `R2-08`：删掉 delete 日志后"剩余日志看起来一致" | 不能（视为无法证明） |

---

## 九、能否安全实施历史归属保护：逐条判定

任务书 §4.1 的八个前置条件：

| # | 条件 | 判定 | 理由（证据） |
|---|---|---|---|
| 1 | 能准确筛选目标段的历史记录 | **不满足** | 段 id 可能是 `alt` 或显式指定，无法由数据反推；日志里也没有"段创建"事件（投影建段不审计） |
| 2 | 能可靠确定相关 A2 事件顺序 | **不满足** | `ts` 毫秒 + `id` 随机 ⇒ 同毫秒无因果序（§七） |
| 3 | 能识别真实提交的业务事件 | **满足** | 同事务 + 回滚实测（§五） |
| 4 | 能识别 `segment_id` 历史变化 | **不满足** | 投影裸 SQL + VOLATILE ⇒ 变化不留痕（`R2-04`、`PGR2-03`） |
| 5 | 能区分合法归属变化与同期冲突 | **不满足** | 缺 1/2/4 的前提，二者在日志上不可区分（`R2-05`） |
| 6 | 能证明日志覆盖完整 | **不满足** | 应用自身不删不改（已证），但外部改库不可证；且**本质缺口**是"事件从未被记录"，不是"被删掉" |
| 7 | 能避免把其他章节候选错误归入当前章节 | **不满足** | 若用 delete 日志通道，`R2-05` 的共享段会把同一段同时算给两章 |
| 8 | 能避免把"曾经属于别的章节"的段误认定为当前章节永久资产 | **不满足** | 同上 |

**判定：方案 B（不实施修复）。** 四条硬伤里，第 4 条是**可由源码直接证明**的（`project-units.js:217` 裸 SQL + `changelog.js:152` VOLATILE），不是"没查到所以怀疑"。

> 顺带说明一个**看起来可行、实际不完整**的备选：按 `newSegmentId(projectId, chapterId, sceneUid, idx)` 反推（段 id 里编码了 chapterId）。它能覆盖"基础身份"的段，但对 `alt` 身份（冲突换名）与显式指定 id **完全失效**，而这恰恰是"有候选的历史段"最容易出现的情形（D48 起冲突就换 alt）。用一半覆盖率去做安全阻断，会造成"有些段挡住了、有些没挡住"的错觉——比不做更危险。

---

## 十、不可证明范围与实际风险（现状行为）

**规范场景**（任务书 §4.2）：C1 已改名、孤儿段 S1 无当前镜关联、仍挂旧标题、有候选、A2 也无法证明归属。

**现状实测**（`R2-02` / `PGR2-02`）：

```
evidence=true           ← delete 日志确实记录了"本章的镜曾指向 S1"
liveOwners=0            ← 没有任何存活镜指向它
clear 放行              ← 因为两条当前归属通道都看不到它
kept=true candHost=true ← 但 S1 与它的候选**没有被删、也没有被迁移**
投影返回含"仍挂生成候选" ← 投影把它当 blocked 报出来
```

**风险的准确表述**（不要夸大也不要缩小）：

- 不会丢数据：候选不会被删除、迁移或改写（本轮 3 个场景逐一验证）。
- 会发生的是：**用户以为"这章清空了"，但库里仍留着一段带候选的历史段**，它不再对应任何镜、也不再属于本章内容，只能人工处置（导出/删候选/删段）。这是**一致性与可预期性**问题，不是数据破坏。
- **不得**把"clear 放行了"当作"安全边界已闭合"。按任务书要求明确记录：**历史孤儿段候选保护缺口尚未完全修复。**

---

## 十一、SQLite 测试结果

```
命令：IC_DATA_DIR=<tmp> node --test --test-force-exit tests/d02-56-r2-orphan-evidence.test.mjs
退出码：0（12/12）
```

12 条全部按数据来源标注（【正常】/【历史】/【探针】），原始输出见 `docs/D02/evidence/D02-56-r2-sqlite.txt`。

补充：`R2-11` 的拒绝前后比较使用本轮新增的 `tests/helpers/project-snapshot.mjs`，覆盖 **9 张表 + 完整 change_logs**。

---

## 十二、PostgreSQL 测试结果

```
命令：PGHOST=127.0.0.1 PGPORT=55433 PGUSER=postgres PGDATABASE=infinite_creation_test \
      node scripts/verify/tst-d56-r2-pg.mjs
库名自检：不符 exit 2；退出码 0（8/8）
```

```
PASS  PGR2-01  delete before 逐列等于删除前真实行（含 chapter_id / segment_id）
PASS  PGR2-02  改名 + 孤儿候选段：A2 只能证明"曾指向"，现状放行但段/候选不被破坏
PASS  PGR2-03  投影合并两段改指针，但 A2 日志零增量（logs=2->2）
PASS  PGR2-04  共享段：delete 日志显示第二章"曾指向"，但段实际派生自第一章
PASS  PGR2-05  无日志孤儿段：不推断归属、clear 放行，且段/候选不被破坏
PASS  PGR2-06  候选保护拒绝前后：全表与完整 change_logs 逐行无差异（logs=11->11）
PASS  PGR2-07  两章候选隔离
PASS  PGR2-08  结构化删章遇候选：拒绝且全表零变化
D56-R2-PG-RESULT {"total":8,"pass":8,"fail":0,"ok":true}
```

原始输出：`docs/D02/evidence/D02-56-r2-pg.txt`。

---

## 十三、数据分类与结果对照

| 编号 | 场景 | 数据来源 | 结果 |
|---|---|---|---|
| R2-01 | 删镜保留 A2 delete before；失败回滚 | 【正常】 | 通过（before 逐列相等；注入失败后镜与日志都回滚） |
| R2-02 | 改名后孤儿段 + 候选 | 【历史】 | 通过（记录"证据只到删除瞬间 + 现状放行 + 数据未破坏"） |
| R2-03 | 同段多日志 | 【正常】 | 通过（create/update/delete 均带 chapter_id；update 顺带带指针） |
| R2-04 | 投影改指针 | 【正常】 | 通过（指针变了、日志 +0 —— 决定性证据） |
| R2-05 | 同期冲突归属 | 【探针】 | 通过（C1 被挡、C2 不被挡；说明日志通道会误判） |
| R2-06 | 无任何日志的孤儿段 | 【探针】 | 通过（不推断、放行、不破坏） |
| R2-07 | 日志缺字段 | 【探针】 | 通过（视为无法证明，系统不误判） |
| R2-08 | 日志被删 | 【探针】 | 通过（证据消失后"看起来一致"也不得推定归属） |
| R2-09 | 两章候选隔离 | 【正常】 | 通过 |
| R2-10 | 孤儿段交给投影 blocked | 【历史】 | 通过（保留 + 章内 idx 唯一） |
| R2-11 | 拒绝前后完整比较 | 【正常】 | 通过（9 表 + 完整日志零差异） |
| R2-12 | legacy / 结构化删章回归 | 【正常】 | 通过 |

---

## 十四、操作前后完整持久化快照比较（R2-11 / PGR2-06）

比较对象（**直接读库，不看 API 返回**）：

| 表 | 范围 | 键 |
|---|---|---|
| `chapters` | `project_id` | `id` |
| `story_shots` | `project_id` | `id` |
| `shots` | `project_id` | `id` |
| `shot_videos` | `project_id` | `id` |
| `scene_states` | `project_id` | `id` |
| `shot_assets` | `shot_id IN (本章镜 id 并集)` | `(shot_id, role, asset_id)` |
| `shot_blockings` | 同上 | `(shot_id, character_id)` |
| `shot_actions` | 同上 | `id` |
| `shot_states` | 同上 | `shot_id` |
| `change_logs` | `project_id` | `id` |

结果（两库一致）：

```
SQLite  R2-11：equal=true，9 表 added/removed/changed 全 0；logs 逐行无差异
PG      PGR2-06：equal=true，logs=11->11，diff=(无)
```

`shotIds` 传入的是**操作前后镜 id 的并集**——否则"操作把镜删了"这类场景会让 before 侧的孤立子行落在 scope 之外，比较会假通过。

---

## 十五、`change_logs` 完整读取与比较

| 要求 | 实现 |
|---|---|
| 不受 `listChanges` 500 上限影响 | 直读 `SELECT * FROM change_logs WHERE project_id=? ORDER BY ts ASC, id ASC` |
| 完整性校验 | 直读条数必须等于 `SELECT COUNT(*)`；不等即 `complete=false` 并让用例失败 |
| 分页读取再证一遍 | `pageAllLogs(listChanges, pid, 200)` 逐页翻到底，断言 `rows === total`（页数/条数记入快照） |
| 稳定排序 | `(ts, id)`；同 `ts` 组数一并记录（`sameTsGroups`） |
| 字段完整 | `before`/`after`/`meta` 全部 parse 后递归稳定序列化（对象键排序、数组保序） |
| 不做的事 | 不比条数、不比哈希、不比 API 摘要 |

实测（`D02-56-r2-evidence.txt`）：

```
LOGS_BEFORE : total=7 read=7 complete=true sameTsGroups=0
LOGS_AFTER  : total=7 read=7 complete=true sameTsGroups=0
PAGED_READ  : pages=1 rows=7 matchesDirect=true
STORY_SHOT_LOGS: 仅 2 条 create（ts …099 / …100）
```

> 说明：本用例数据量小（7 条），所以分页只翻了 1 页。分页逻辑本身在 `pageAllLogs` 里做了 `>500 页` 的死循环保护与去重校验；若将来数据量增大，同一实现可覆盖。

---

## 十六、全量回归与 17 条历史失败对照

```
命令：IC_DATA_DIR=<tmp> node scripts/test-runner.mjs
结果：# tests 1392 / # pass 1364 / # fail 17 / # skipped 11
退出码：1（因 17 条历史失败；新增失败 0）
对照：与基线 full-baseline17.log 按用例名 + 原因签名逐条比对 —— 共 17 条，原因一致 17，不一致 0
```

测试数 1380 → 1392（+12，全部为新增用例）。

PostgreSQL 既有专项（同一轮实跑，`docs/D02/evidence/D02-56-r2-pg-regression.txt`）：

| 批次 | 结果 | 退出码 |
|---|---|---|
| D56 | 8 / 8 | 0 |
| D56-R1 | 5 / 5 | 0 |
| D55-R1 | 10 / 10 | 0 |
| D55 | 8 / 8 | 0 |
| D54-R1 | 5 / 5 | 0 |
| D54 | 9 / 9 | 0 |
| D53 | 通过 | 0 |
| 投影 / 候选 / 跨段 | 13 / 13 | 0 |
| 项目锁 | 19 / 19 | 0 |

---

## 十七、修改文件与提交

| 文件 | 类型 | 说明 |
|---|---|---|
| `tests/helpers/project-snapshot.mjs` | 新增 | 全表快照 + 完整日志读取 + 递归稳定比较（SQLite/PG 共用） |
| `tests/d02-56-r2-orphan-evidence.test.mjs` | 新增 | 12 条证据调查用例（标注数据来源） |
| `scripts/verify/tst-d56-r2-pg.mjs` | 新增 | 8 项 PG 对应验证 |
| `docs/D02/evidence/D02-56-r2-*.txt` | 新增 | 5 份取证（sqlite / sqlite-full / pg / pg-regression / evidence） |
| 本报告 | 新增 | — |

- **生产代码：本轮 0 行改动**（`lib/**`、`app/**` 均未动；`git show --stat` 可核）
- 零 DDL / 零 manifest / 零 `VOLATILE` / 零冻结文件改动；生产库 `data/ic.db` SHA `b2ebdb54…d757` 未变（未连接）
- 代码提交：`ce87b34`（8 文件，+997/−0；全部为测试、快照工具与证据）；本报告单独提交

---

## 十八、遗留问题与独立架构建议

### 18.1 遗留（必须挂在账上）

1. **历史孤儿段的候选保护缺口未闭合**：0 归属 + 旧标题 + 有候选的段，无法被当前两通道识别，也无法被审计证明归属；clear 会放行（数据不被破坏，但会留下需人工处置的历史段）。
2. **审计不覆盖"段归属指针变化"**：这是设计选择（D52-DEC-01 方案 A 的代价），不是 bug；但它同时意味着"用审计做归属证明"这条路在原理上走不通。
3. **共享段（脏数据）会让任何"日志归属"方案误伤**：一条段被两章镜引用时，日志层面无法区分。

### 18.2 建议（需独立架构决策，本轮不实施）

| 方案 | 内容 | 代价 |
|---|---|---|
| **建议 A（首选）** | 给 `shots` 增加稳定的 `chapter_id`（投影时写入，随段行一起维护），候选保护直接按 `shots.chapter_id = ?` 取段 | DDL 变更 + 回填历史数据（生产 0 结构化项目，回填成本≈0）+ manifest/19 项决策需走审批 |
| 建议 B | 段 id 不再允许 `alt`/显式指定，改为"每次投影按 (chapter, scene, idx) 唯一" | 会让 D48 的冲突隔离手段失效（候选可能被覆盖），风险更高 |
| 建议 C | 把 `shots` 的段归属变化写成独立审计事件（`render_unit_ownership`），再基于它做归属 | 需要新的审计实体 + 明确的 A6 零增量豁免口径；且历史数据仍缺 |

**共同点**：都需要改冻结契约或 DDL，**不属于本轮可自行实施的范围**。按任务书要求，本轮在此停止，等待独立批准。

### 18.3 明确声明

> **历史孤儿段候选保护缺口尚未完全修复。不得据此判定相关安全边界已闭合，也不得据此自动进入 H-10。**

本轮交付的是：可复现的证据链（源码 + 双库实测）、可复用的快照比较工具、以及"为什么不能修"的逐条判定。
