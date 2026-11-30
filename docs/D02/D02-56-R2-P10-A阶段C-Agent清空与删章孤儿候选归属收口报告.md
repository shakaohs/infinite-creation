# D02-56-R2 · P10-A 阶段C · Agent 清空与删章「孤儿候选段归属」收口报告

- 日期：2026-11-30（**B1 补证修订版**，原版 2026-11-30 上午）
- 依据：D02-40（冻结任务书）/ D02-50（候选跨段归属）/ D02-53（数据安全收口）/ D02-55-R1（遗留段序）/ D02-56（章级投影接线）/ D02-56-R1（章改名边界）/ **D02-56-R2-B1（本轮补证任务书）**
- 性质：**先调查、后决策**。结论不变：**A2 审计无法完整、可靠地还原段的历史章节归属 ⇒ 本轮不实施代码修复**。交付边界调查报告 + 证据工具链 + 双库实测 + 可复核快照 + 独立架构变更建议
- 代码提交：`ce87b34`（原始 R2，生产代码 0 行改动）；本版为**补证提交**（仅测试 / 证据 / 报告，生产代码仍 0 行改动，见 §十七）

> **本版改了什么**：按 B1-01~B1-08 逐项补证 —— 事务回滚改成真正的「审计 INSERT 失败」注入、补 `updateStoryShot` 纯指针正式测试、补 8 份原始快照、分页改成逐字段比对并加 >500 条用例、同毫秒措辞更正、历史基线纳入仓库并逐条对照、数据来源逐项标注、生产库状态与回填成本措辞收回到证据范围内。原有调查结论、方案 B、以及"历史孤儿段候选保护缺口仍未闭合"这一判断**一字未改**。

---

## 一、调查范围（实际读取的文件）

| 类别 | 文件 |
|---|---|
| 文档 | `docs/D02/D02-40…冻结版.md`、`D02-50`、`D02-53`、`D02-55-R1`、`D02-56`、`D02-56-R1` 报告 |
| 源码 | `lib/core/db.js`、`lib/core/render/global-no.js`、`lib/core/changelog.js`、`lib/core/render/project-units.js`、`lib/agent/tools.js`、`app/api/projects/[id]/chapters/[cid]/route.js`、`lib/core/utils.js`、`lib/core/db-driver.js` |
| 测试 | `tests/d02-56-r1-clear-rename.test.mjs`、`scripts/verify/tst-d56-r1-pg.mjs`（并新增/修订 R2 两份 + 两个辅助模块） |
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
| 投影改指针**完全不留痕** | `R2-04` / `PGR2-03` / `D02-56-r2-evidence.txt`：合并两段后第 2 镜 `segment_id` 从 `seg_75fe44a1…` 变成 `seg_a902294e…`（变为与第 1 镜同段），`change_logs` **+0**（7→7） |
| 走 `updateStoryShot` 只改指针同样不留痕 | **`R2-13` / `PGR2-09`（本轮新增的正式测试，不再是探针口述）**：`segment_id → seg_synthetic_pointer_*`，该镜 `story_shot` 日志 1→1、项目内 update 日志 0→0；对照组改 `visual_content` 立刻 +1 条 update |
| 一条日志无法区分"专属"还是"共享" | `R2-05` / `PGR2-04`：两章镜同时指向同一段时，delete 日志只说明"该章的镜曾指向它" |
| 日志可被删除/改写后仍"看起来一致" | `R2-07`（抹掉 `segment_id` 字段）、`R2-08`（删掉整条 delete 日志） |

**结论**：`before.segment_id` 只能回答"删除瞬间指向谁"，**不能**回答"这个段历史上的归属集合"，更不能回答"它现在属于谁"。

---

## 五、事务提交与回滚（源码 + 实测）

| 问题 | 结论 | 依据 |
|---|---|---|
| 业务写入与 A2 记录是否同事务 | **是** | `insertStoryShot`/`updateStoryShot`/`deleteStoryShot` 都在 `txProject(...)` 回调内调用 `recordChange`；`recordChange` 只做 `INSERT INTO change_logs`，不自开事务 |
| 失败/回滚时审计是否一起回滚 | **是**（本轮改为真实场景实测） | `R2-01` / `PGR2-01` 第二段：让 **`DELETE` 成功执行（changes=1）之后**、A2 `delete` 审计 `INSERT` 抛错 ⇒ 镜整行恢复、`change_logs` 逐行无差异、候选宿主不变 |
| 是否存在"业务提交、审计没提交" | **源码内不存在** | 两者同一连接、同一事务；无异步补写路径 |
| 是否存在"审计提交、业务没提交" | **源码内不存在** | 同上（`afterCommit` 只用于运行日志，不写 change_logs） |
| 事务外的审计写入 | 仅 `rollbackLogs` 的 `action='rollback'`（结构化项目已禁，D52-DEC-02） | `changelog.js:519` |

> **B1-01 修正说明**：原 R2-01 第二段是在 `DELETE FROM story_shots` **执行前**抛错（拦截 prepare），只能证明"语句没跑就出错了"，不能证明"删除成功后被审计失败拉回滚"。本轮已替换为**审计 INSERT 阶段注入**（`tests/helpers/fault-inject.mjs`：按 `recordChange` 传入的 `entity`/`action`/`entity_id` 精确命中，其它审计写入不受影响），并额外断言 `deleteApplied === 1`，即"删成功之后才失败"。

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

## 七、排序与"事件先后"的可证明范围（B1-05 更正）

| 字段 | 事实 | 含义 |
|---|---|---|
| `ts` | `now()` = `Date.now()`，**毫秒整数**（utils.js:6） | 机制上：同毫秒内多事件不可分 |
| `id` | `uid()` = `crypto.randomUUID()`（utils.js:5） | **随机**，不含时间序 |
| 排序 | `ORDER BY ts ASC/DESC, id ASC/DESC`（changelog.js:374、519） | **稳定**（可重复、可分页），但**不是因果序** |

**本轮实测（更正后）**（数据来自 §十四 的原始快照，可直接复核）：

- **SQLite R2-11** before/after 快照：`sameTsGroups=1`，同一 `ts=1796014973425` 下有 **4 条**记录
  （`story_shot` create ×2、`shot_asset` create ×2）；
- **SQLite R2-12** before/after 快照：`sameTsGroups=1`，同一 `ts=1796014973478` 下有 **2 条**记录
  （`story_shot` create ×1、`shot_asset` create ×1）；
- **PostgreSQL R2-11 / R2-12** before/after 快照：`sameTsGroups=0`，本轮没有出现同毫秒记录
  （PG 写入更慢；"同毫秒"是概率事件，不能拿某次没出现当不存在）。

这证明同毫秒事件在当前系统中**实际可能出现**，但不能通过随机 UUID 排序推断业务因果顺序。

- 原报告引用 `D02-56-r2-evidence.txt` 的 `…352` / `…353` 作同毫秒证据是**错的**：这两条相差 1 毫秒，不构成同毫秒事件。

> **更正**：原报告 §七 写"`R2-04` 的两次投影在同一毫秒内完成（ts 相差 1ms 的日志…）"，把"相差 1ms"误读成"同毫秒"。
> 正确的表述是：**源码机制（`ts` 只有毫秒精度）决定了同毫秒内可能有任意多条审计记录，本轮在 SQLite R2-11（同 ts 4 条）
> 与 R2-12（同 ts 2 条）实测到了**；稳定排序只能保证**读取顺序可重复**（`ts,id` 两库一致），不能证明真实业务因果顺序。

⇒ 任务书 §3.3 的要求仍然成立：当"谁先谁后"会影响归属判断时（例如同一段先后被两章持有），必须判定为**无法证明**，不得靠 `ts`/`id` 选边。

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
| 3 | 能识别真实提交的业务事件 | **满足** | 同事务 + 「删除成功后审计失败」整笔回滚实测（§五） |
| 4 | 能识别 `segment_id` 历史变化 | **不满足** | 投影裸 SQL + VOLATILE ⇒ 变化不留痕（`R2-04`、`PGR2-03`、`R2-13`、`PGR2-09`） |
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
命令：IC_DATA_DIR=<tmp> IC_D56R2_SNAPSHOT_DIR=docs/D02/evidence/D02-56-r2-snapshots \
      node --test --test-force-exit tests/d02-56-r2-orphan-evidence.test.mjs
退出码：0（14/14）
```

```
ok 1  - R2-01【正常】deleteStoryShot 的 before 快照逐列等于删除前的真实行；审计写入失败则删除与日志一起回滚
ok 2  - R2-02【历史】改名 + 删镜留下的孤儿候选段：A2 只能证明"曾指向"，当前 clear 放行且不破坏数据
ok 3  - R2-03【正常】同段多日志都会带 chapter_id/segment_id，但"只改指针"的更新不产日志
ok 4  - R2-04【正常】投影把两镜合并成一段会改 story_shots.segment_id，但 change_logs 一条不增
ok 5  - R2-05【探针】同一段被两章镜共享时，delete 日志不足以判定唯一归属
ok 6  - R2-06【探针】库里直插的孤儿段（无 create 日志）无法证明归属，clear 放行且不破坏它
ok 7  - R2-07【探针】delete 日志被抹掉 segment_id 后，无法再证明归属，且系统行为不因此改变
ok 8  - R2-08【探针】删掉 A2 delete 日志后，孤儿段失去唯一证据；不得据此认定归属完整
ok 9  - R2-09【正常】两章候选隔离：有候选的章被拒，另一章 clear 照常
ok 10 - R2-10【历史】孤儿段在投影里以 blocked 保留，章内 idx 仍唯一（既有语义不变）
ok 11 - R2-11【正常】候选保护拒绝前后，全部持久化表与完整 change_logs 逐行无差异
ok 12 - R2-12【正常】legacy 删章照旧级联删候选；结构化删章遇候选仍拒绝
ok 13 - R2-13【机制探针】updateStoryShot 只改 segment_id 不产生 A2 内容日志（对照组改内容会产日志）
ok 14 - R2-14【构造】520 条审计记录：分页（200/页）读全、无重复遗漏、内容与直读逐字段一致
```

原始输出见 `docs/D02/evidence/D02-56-r2-sqlite.txt`（含 4 份 SQLite 快照的字节数与 sha256）。

- **R2-01 注入结果**：`injected=true / injectedAction=delete / injectedEntity=story_shot / deleteCalls=1 / deleteApplied=1`，
  回滚后 `story_shots` 整行逐列等于事务前、该镜 `story_shot` 日志条数不变、`diffSnapshots().equal=true`、候选宿主不变。
- **R2-13 结果**：指针真的变了（`segment_id=seg_synthetic_pointer_*`）、`updated_at` 前进，该镜日志 `1→1`、项目内
  `story_shot` update 日志 `0→0`；对照组改 `visual_content` 立刻 `1→2` 且该条 update 的 `after.segment_id` 就是新指针。
- **R2-14 结果**：本项目日志 `6（建项目基线）+520=526`，`pages=3`、`count=526`、`duplicates=0`、
  `missing=0 / extra=0 / fieldDiffs=0`。

---

## 十二、PostgreSQL 测试结果

```
命令：PGHOST=127.0.0.1 PGPORT=55433 PGUSER=postgres PGDATABASE=infinite_creation_test \
      IC_D56R2_SNAPSHOT_DIR=docs/D02/evidence/D02-56-r2-snapshots node scripts/verify/tst-d56-r2-pg.mjs
库名自检：不符 exit 2；退出码 0（10/10）
```

```
PASS  PGR2-01  delete before 逐列保真 + 审计 INSERT 失败后整笔回滚（镜恢复/日志零变化）
      fidelity=true injected=true delChanges=1 sameRow=true logs=1->1 diffEqual=true cand=true err=INJECTED_AUDIT_INSERT_FAILURE
PASS  PGR2-02  改名 + 孤儿候选段：A2 只能证明"曾指向"，现状放行但段/候选不被破坏
PASS  PGR2-03  投影合并两段改指针，但 A2 日志零增量（logs=2->2）
PASS  PGR2-04  共享段：delete 日志显示第二章"曾指向"，但段实际派生自第一章
PASS  PGR2-05  无日志孤儿段：不推断归属、clear 放行，且段/候选不被破坏
PASS  PGR2-06  候选保护拒绝前后：全表与完整 change_logs 逐行无差异（logs=11->11，分页 1 页 11 条逐字段一致）
PASS  PGR2-07  两章候选隔离
PASS  PGR2-08  结构化删章遇候选：拒绝且全表零变化
PASS  PGR2-09  纯指针 update 不产 A2 日志（对照组改内容产 1 条）ptr=true logs=1->1 upd=0->0 control=2
PASS  PGR2-10  change_logs 超过 500 条：分页读全、无重复遗漏、逐字段与直读一致（total=526 pages=3）
D56-R2-PG-RESULT {"total":10,"pass":10,"fail":0,"ok":true}
```

原始输出：`docs/D02/evidence/D02-56-r2-pg.txt`。

既有专项回归（同一轮实跑，`docs/D02/evidence/D02-56-r2-pg-regression.txt`）：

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

## 十三、数据来源分类与结果对照（B1-07）

**先把两条路径分开说清楚**（这是原报告不够准确的地方）：

- **孤儿段/0 归属状态**：多数用例确实由**真实业务路径**形成（`set_storyboard` 写镜 → `deleteStoryShot` 删镜 → `Chapters.update` 改名 → 章级投影重排）。
- **候选记录（`shot_videos`）**：**全部由测试辅助 `addCandidate()` 直接 INSERT**，**不是**视频生成流程产出。
  因此本轮证明的是"候选保护规则对**已存在**的候选如何工作"，**不是**"视频生成 → 候选落库 → 清空/删章"的完整产线端到端。
- **人为构造的损坏/冲突数据**：R2-05/06/07/08 与 PGR2-04/05 里的跨章共享段、无日志孤儿段、被抹字段的日志、被删的日志，都是**探针**（刻意的脏数据），只能证明"系统面对异常输入的行为"。

| 编号 | 孤儿段/0 归属如何形成 | 候选如何产生 | 真实业务函数 | 测试辅助插入 | 人为构造损坏 |
|---|---|---|---|---|---|
| R2-01 / PGR2-01 | 不适用（只删一镜） | 无 | `set_storyboard`、`deleteStoryShot` | 无 | 无（故障注入 = 审计 INSERT 抛错，非数据库故障） |
| R2-02 / PGR2-02 | **真实**：删掉唯一指向该段的镜 + 改章名 | `addCandidate` 直插 | `set_storyboard`、`deleteStoryShot`、`Chapters.update`、`clear` | 候选行 | 无 |
| R2-03 | 不适用 | 无 | `set_storyboard`、`deleteStoryShot` | 无 | 无 |
| R2-04 / PGR2-03 | 投影合并两镜为一段（另一段成为无主段） | 无 | `insertStoryShot`、`projectSceneUnits` | 无 | 无 |
| R2-05 / PGR2-04 | **人为**：UPDATE 让第二章的镜指向第一章的段 | `addCandidate` 直插 | `set_storyboard`、`deleteStoryShot`、`assertNoRenderCandidates` | 候选行 + 跨章指针 | **跨章共享段（脏数据）** |
| R2-06 / PGR2-05 | **人为**：直插 `shots` 行（从未被引用、标题也不匹配） | `addCandidate` 直插 | `set_storyboard(clear)` | 孤儿段行 + 候选行 | **无日志孤儿段** |
| R2-07 | **真实**：删镜 + 改名 | `addCandidate` 直插 | `set_storyboard`、`deleteStoryShot`、`Chapters.update` | 候选行 + `UPDATE change_logs` | **审计 before 被抹字段** |
| R2-08 | **真实**：删镜 + 改名 | `addCandidate` 直插 | `set_storyboard`、`deleteStoryShot`、`Chapters.update` | 候选行 + `DELETE change_logs` | **审计 delete 日志被整条删除** |
| R2-09 / PGR2-07 | 不适用（两章各有段） | `addCandidate` 直插 | `set_storyboard`、`clear` | 候选行 | 无 |
| R2-10 | **真实**：删镜 → 段 0 归属 → 投影重排遗留段序 | `addCandidate` 直插 | `set_storyboard`、`deleteStoryShot`、章级投影 | 候选行 | 无 |
| R2-11 / PGR2-06 | **真实**：改名，但候选仍在"章 id"通道内 | `addCandidate` 直插 | `set_storyboard`、`Chapters.update`、`clear` | 候选行 | 无 |
| R2-12 / PGR2-08 | 不适用 | `addCandidate` 直插 | `Shots.create`、`Chapters.remove` | 候选行 | 无 |
| R2-13 / PGR2-09 | 不适用 | 无 | `updateStoryShot`（真实函数） | 无 | **合成段 id**（只测 VOLATILE 过滤，不代表生产会写这种 id） |
| R2-14 / PGR2-10 | 不适用 | 无 | 无（只测读取链路） | 520 条 `change_logs` | 无（内容合法，键顺序刻意不同以验证稳定序列化） |

---

## 十四、操作前后原始快照（B1-03，共 8 份）

目录：`docs/D02/evidence/D02-56-r2-snapshots/`。**保存的是数据库原始记录**（表行是 `SELECT *` 原样，`change_logs` 的
`before`/`after`/`meta` 仍是原始字符串），不是条数/摘要/哈希。

| 文件 | 字节 | sha256 |
|---|---|---|
| `sqlite-r2-11-before.json` | 23915 | `dbb6a79eaa61dfa977aafe115096887d7f741eb35eba3298e553b3263fcdbf92` |
| `sqlite-r2-11-after.json` | 25272 | `62b2b9e85cdf836cbd0ba27c99605ee43bd770dc87d6ba3fa86b15a7b33a55f9` |
| `sqlite-r2-12-before.json` | 16942 | `4cc85055ed7be88f369e357cc15ad688e18800fa8501337325608a3c67e1df7a` |
| `sqlite-r2-12-after.json` | 17283 | `63a0b1e1dee6f35bed55ade1ceb49c2d57a9641963811516d764a8de48e304c8` |
| `pg-r2-11-before.json` | 23705 | `14f50ea38e65b74d9231279fd927875067897159c3ddfba8fa91eca585fd33d2` |
| `pg-r2-11-after.json` | 24954 | `35ba4ea22db7249346bb4e3cc6e447a3c309ea51abc0d9ff76e851eba6eff2be` |
| `pg-r2-12-before.json` | 16830 | `f28c41fa4ce3ec98108c7fd8cd3acb017c438110decb1032573f628c3030f4b6` |
| `pg-r2-12-after.json` | 17107 | `00320f74f5ed06c59b4ad36db4123116a19d20a63da9bd8e2f81e5fa149950d9` |

每份文件含：`projectId`、`takenAt`/`takenAtIso`、`readScope`（逐表筛选口径与行数）、`tables`（表名 → 排序/筛选/行数/
**全部字段原始行**）、`logs`（`orderBy`、`total`、`read`、`complete`、`sameTsGroups`、**完整 change_logs 原始行**）、
`integrity`（digest、表数、总行数、日志完整性）、`comparison`（after 侧附带 before↔after 的差异计数与日志差异数）。

**比较范围必须准确说明**（不是"整个数据库的全部表"）：

| 表 | 本轮读取范围 | 键 |
|---|---|---|
| `chapters` | `project_id = ?` | `id` |
| `story_shots` | `project_id = ?` | `id` |
| `shots` | `project_id = ?` | `id` |
| `shot_videos` | `project_id = ?` | `id` |
| `scene_states` | `project_id = ?` | `id` |
| `shot_assets` | `shot_id IN (本章镜 id 并集)` | `(shot_id, role, asset_id)` |
| `shot_blockings` | 同上 | `(shot_id, character_id)` |
| `shot_actions` | 同上 | `id` |
| `shot_states` | 同上 | `shot_id` |
| `change_logs` | `project_id = ?`（**直读全量**） | `id` |

- 子表**通过镜 id 关联**：`shotIds` = 操作前后 `story_shots.id` 的**并集**（否则"操作把镜删了"会让 before 侧孤立子行落在
  scope 外，比较假通过）。
- 未被点到的表（如 `jobs`、`queue_items`、`assets`、`projects`）本轮**不读取**；拒绝操作不写这些表，但本报告不据此宣称
  "全库无变化"。
- 数据安全：快照一律来自**本轮新建的隔离测试项目**（项目名 `D56R2-*` / `d56r2-pg-*`），不含生产数据、真实用户内容或
  生产项目标识；写入由 `IC_D56R2_SNAPSHOT_DIR` 显式开关控制，常规 `npm test` 不会写仓库。

结论：4 份 after 快照（SQLite / PG × R2-11 / R2-12）与各自的 before 逐表、逐字段、逐条日志完全一致
（`comparison.equal=true`，各表 added/removed/changed 全 0，日志 added/removed/changed 全 0）。

---

## 十五、`change_logs` 完整读取与逐字段比较（B1-04）

| 要求 | 实现 |
|---|---|
| 不受 `listChanges` 500 上限影响 | 直读 `SELECT * FROM change_logs WHERE project_id=? ORDER BY ts ASC, id ASC` |
| 完整性校验 | 直读条数必须等于 `SELECT COUNT(*)`；不等即 `complete=false` 并让用例失败 |
| 分页读取**保留完整记录** | `pageAllLogs()` 返回 `{pages, pageSize, count, ids, idSet, duplicates, rows（完整记录）, complete}` |
| 逐条内容比对 | `compareLogCovers(paged, directRows)`：ID 集合差（missing/extra）、重复数、**每条记录的字段级差异** |
| JSON 规范化 | `before`/`after`/`meta` 递归稳定序列化（对象键排序、**数组保序**）；`meta` 由 `toLog` 解析后同样参与比较 |
| 不做的事 | 不拿条数当"内容一致"的证据；不拿哈希替代逐条比较 |
| >500 条专项 | `R2-14` / `PGR2-10`：520 条构造记录，`pages=3`、`count=526`（含建项目基线 6 条）、`duplicates=0`、`missing/extra/fieldDiffs` 全 0 |

实测：

```
R2-11  : total=11→11  complete=true  sameTsGroups=1（ts=1796014973425 下 4 条）  分页 1 页 11 条，逐字段一致
R2-12  : total=8→8    complete=true  sameTsGroups=1（ts=1796014973478 下 2 条）  分页 1 页 8 条，逐字段一致
R2-14  : total=526  pages=3  count=526  duplicates=0  missing=0 extra=0 fieldDiffs=0
PGR2-06: logs=11→11  分页 1 页 11 条，逐字段一致（PostgreSQL R2-11/R2-12 均 sameTsGroups=0）
PGR2-10: total=526  pages=3  count=526  duplicates=0  missing=0 extra=0 fieldDiffs=0
```

> 说明：R2-11/PGR2-06 数据量小（11 条），所以只翻 1 页；"分页能读全"这条能力由 R2-14/PGR2-10 的 520 条用例单独证明，
> 不是用"小数据翻 1 页"冒充。R2-12 两组快照为 8 条日志、6 张表的行，同样逐字段一致。

---

## 十六、全量回归与 17 条历史失败基线对照（B1-06）

```
命令：IC_DATA_DIR=<tmp> node scripts/test-runner.mjs
结果：# tests 1394 / # pass 1366 / # fail 17 / # skipped 11
退出码：1（因 17 条历史失败；新增失败 0）
```

**基线核实过程**（原报告只写"已比对"，仓库里却没有基线文件，无法复核）：

1. 在仓库、Git 历史、`scripts/` 内均**没有**基线文件；在本机临时目录找到原始运行产物
   `%TEMP%\full-baseline17.log`（388,395 字节，mtime 2026-11-30 10:42，TAP 全量输出，1315 用例 / 17 失败）。
2. 把该文件**原样**纳入仓库：`docs/D02/evidence/D02-56-r2-baseline/full-baseline17.log`，
   **blob** sha256 = `341205c3ce3ff199110bb65e4b667692ff19fe200ee0f187759fab8369bd5026`（未编辑、未重建；
   复核用 `git cat-file blob HEAD:<path> | sha256sum`。Windows 检出若启用 `core.autocrlf`，工作区文件会是 CRLF 版本、
   文件哈希不同，但**内容与 blob 一致**，对照脚本不受影响）。
3. 保存当前运行结果：`docs/D02/evidence/D02-56-r2-full-current.log`（1394 用例全量 TAP）。
4. 用 `scripts/verify/cmp-d56-r2-baseline.mjs` 按**用例名**对齐、按**原因签名**（error 块规范化后比对）逐条比较，
   输出 `docs/D02/evidence/D02-56-r2-baseline-compare.txt`，退出码 **0**。

| 项 | 基线 | 当前 |
|---|---|---|
| 失败条数 | 17 | 17 |
| 名字+原因一致 | — | **17 / 17** |
| 仅基线有 | — | 0 |
| 仅当前有（新增失败） | — | 0 |
| 原因不一致 | — | 0 |

17 条完整对照表见 `D02-56-r2-baseline-compare.txt`（含每条的签名短码、一致/不一致判定）。

**结论的准确边界**（不夸大）：

- 已证明：这 17 条**用例名**与**失败原因**在当前运行与基线运行中**完全相同**，本轮没有把它们变成新的失败、也没有引入新失败。
- **不能**证明：基线是"某个确切 commit 下的同一次运行"——TAP 输出不含版本信息，基线 1315 用例、当前 1394 用例，
  差额来自此后新增的用例。因此对照成立的范围是"同一批用例名 + 同一原因签名"，不是"同一次运行的逐字节复现"。

---

## 十七、修改文件与提交

| 文件 | 类型 | 说明 |
|---|---|---|
| `tests/helpers/project-snapshot.mjs` | 修订 | 快照加 `readScope`/`sameTsSamples`；`pageAllLogs` 返回**完整记录**；新增 `compareLogCovers` 逐字段比对、`buildSnapshotDocument`/`writeSnapshotDocument` 原始快照落盘 |
| `tests/helpers/fault-inject.mjs` | 新增 | **仅供测试**：按 `recordChange` 的列清单精确拦截 `story_shot` delete 的审计 INSERT 并在其抛出；同时记录 DELETE 的实际 `changes` |
| `tests/d02-56-r2-orphan-evidence.test.mjs` | 修订 | R2-01 换成审计 INSERT 失败注入；新增 R2-13（纯指针）/R2-14（520 条分页）；R2-11/R2-12 落 4 份原始快照；逐条标注数据来源 |
| `scripts/verify/tst-d56-r2-pg.mjs` | 修订 | PGR2-01 加审计失败回滚；新增 PGR2-09/PGR2-10；PGR2-06/PGR2-08 落 4 份原始快照；分页改逐字段比对 |
| `scripts/verify/probe-d56-r2-evidence.mjs` | 新增 | 决定性证据探针（可重跑，替代原来"不入库的临时脚本"） |
| `scripts/verify/cmp-d56-r2-baseline.mjs` | 新增 | 历史失败基线对照工具（只解析 TAP，不参与测试） |
| `docs/D02/evidence/D02-56-r2-snapshots/*.json` | 新增 | 8 份原始快照（SQLite 4 + PG 4） |
| `docs/D02/evidence/D02-56-r2-baseline/full-baseline17.log` | 新增 | 基线原件（未编辑） |
| `docs/D02/evidence/D02-56-r2-baseline-compare.txt` | 新增 | 17 项逐条对照 |
| `docs/D02/evidence/D02-56-r2-full-current.log` | 新增 | 当前全量 TAP 原始输出（1394 用例） |
| `docs/D02/evidence/D02-56-r2-*.txt` | 修订 | sqlite（14 条）/ pg（10 项）/ pg-regression（九组）/ sqlite-full（摘要）/ evidence（重跑） |
| 本报告 | 修订 | 保留原结论，新增 §十九 补证说明 |

- **生产代码：本轮仍 0 行改动**（`lib/**`、`app/**` 均未动；`git show --stat` 可核）。
- 零 DDL / 零 `schema-manifest.json` / 零 `VOLATILE` / 零 D02-40 冻结文件 / 零字段权限矩阵 / 零错误码改动。
- **生产数据库状态（措辞已按 B1-08 收口）**：**本轮没有连接任何生产环境**。报告里记录的 SHA
  `b2ebdb54…d757`（8,089,600 B，mtime 2026-11-26 14:31:33）**只对应本地工作区文件 `data/ic.db`**，
  **不能用于证明生产数据库状态**。本轮所有测试都用 `IC_DATA_DIR` 指向的一次性临时目录 + PG 测试库
  `infinite_creation_test`。

---

## 十八、遗留问题与独立架构建议

### 18.1 遗留（必须挂在账上）

1. **历史孤儿段的候选保护缺口未闭合**：0 归属 + 旧标题 + 有候选的段，无法被当前两通道识别，也无法被审计证明归属；clear 会放行（数据不被破坏，但会留下需人工处置的历史段）。
2. **审计不覆盖"段归属指针变化"**：这是设计选择（D52-DEC-01 方案 A 的代价），不是 bug；但它同时意味着"用审计做归属证明"这条路在原理上走不通。
3. **共享段（脏数据）会让任何"日志归属"方案误伤**：一条段被两章镜引用时，日志层面无法区分。

### 18.2 建议（需独立架构决策，本轮不实施）

| 方案 | 内容 | 代价 |
|---|---|---|
| **建议 A（首选）** | 给 `shots` 增加稳定的 `chapter_id`（投影时写入，随段行一起维护），候选保护直接按 `shots.chapter_id = ?` 取段 | DDL 变更 + 历史数据回填 + manifest/19 项决策需走审批 |
| 建议 B | 段 id 不再允许 `alt`/显式指定，改为"每次投影按 (chapter, scene, idx) 唯一" | 会让 D48 的冲突隔离手段失效（候选可能被覆盖），风险更高 |
| 建议 C | 把 `shots` 的段归属变化写成独立审计事件（`render_unit_ownership`），再基于它做归属 | 需要新的审计实体 + 明确的 A6 零增量豁免口径；且历史数据仍缺 |

**回填成本的准确表述（B1-08 更正）**：建议 A 的回填成本**取决于正式环境的结构化项目数量，以及历史段归属的可证明程度**；
**当前未取得生产环境数据，尚不能确认回填成本**。此前报告中"生产结构化项目为 0、回填成本≈0"的说法，依据只是**本地工作区
文件** `data/ic.db` 里 14 个项目 `structured_spec` 全为 0 —— 那说明的是这一份文件的情况，**不能等同于生产环境**，已撤回该结论。

**共同点**：三个方案都需要改冻结契约或 DDL，**不属于本轮可自行实施的范围**。按任务书要求，本轮在此停止，等待独立批准。

### 18.3 明确声明

> **历史孤儿段候选保护缺口尚未完全修复。不得据此判定相关安全边界已闭合，也不得据此自动进入 H-10。**

本轮交付的是：可复现的证据链（源码 + 双库实测 + 可重跑探针）、可复核的原始快照、可复用的分页完整性工具、
可独立验证的历史失败基线对照，以及"为什么不能修"的逐条判定。

---

## 十九、补证修订逐项说明（B1-01 ~ B1-08）

| 编号 | 要求 | 处理结果 | 具体证据 |
|---|---|---|---|
| B1-01 | 事务回滚改成真正的「审计 INSERT 失败」注入 | **已补正** | 原 `DELETE` 前置抛错已被替换（原逻辑已删除）。新测试顺序 = DELETE 成功（`deleteApplied=1`）→ `INSERT INTO change_logs`（entity=story_shot/action=delete/entity_id=本镜）抛 `INJECTED_AUDIT_INSERT_FAILURE` → 回滚。断言：整行逐列恢复、`change_logs` 0 增 0 删 0 改、候选宿主不变、`diffSnapshots().equal=true`。SQLite `R2-01`（14/14）与 PG `PGR2-01`（10/10）分别实跑通过 |
| B1-02 | 补 `updateStoryShot` 纯指针变化的正式测试 | **已补正** | 新增 `R2-13`（SQLite）/`PGR2-09`（PG），**真实导入并调用 `updateStoryShot()`**：断言指针真的变、`updated_at` 前进、该镜 A2 日志条数不变、项目内 update 日志不变；并加**对照组**（改 `visual_content` 立刻 +1 条 update，且该条 `after.segment_id` 为新指针）以排除"审计链路坏了"的可能。已在代码注释与本表标注**【机制探针】**：合成段 id 只用于测 VOLATILE 过滤，不代表生产会写这种 id；与 `R2-04`/`PGR2-03`（投影裸 SQL 路径）**分开保留，未合并** |
| B1-03 | 留存操作前后原始快照 | **已补正** | 8 份快照落 `docs/D02/evidence/D02-56-r2-snapshots/`，含项目 id、时间、逐表全字段原始行、完整 `change_logs` 原始行、条数、排序、完整性结果；sha256 见 §十四。快照保存的是**原始记录**，不是条数/摘要/哈希。比较范围按 §十四 表逐项写明（并明确"不是整库全表"） |
| B1-04 | `change_logs` 分页完整性逐条验证 | **已补正** | `pageAllLogs()` 改为返回完整记录 + 页数 + id 集合 + 重复数 + 完整性；新增 `compareLogCovers()` 做 ID 集合差 + 逐条字段级比对（递归稳定序列化，`before`/`after`/`meta` 全比）。新增 `R2-14`/`PGR2-10`（520 条，`pages=3`、`duplicates=0`、`missing/extra/fieldDiffs` 全 0）专门证明 >500 条也能读全 |
| B1-05 | 同毫秒事件措辞修正 | **已补正（并换了正确样例）** | §七 已改：原引用的 `…352`/`…353` 相差 1ms、**不是**同毫秒证据，该表述已删除。新证据（原始快照，逐文件可复核）：**SQLite R2-11** `sameTsGroups=1`，同一 `ts=1796014973425` 下 4 条（`story_shot` create ×2、`shot_asset` create ×2）；**SQLite R2-12** `sameTsGroups=1`，同一 `ts=1796014973478` 下 2 条（`story_shot` create ×1、`shot_asset` create ×1）；**PostgreSQL R2-11 / R2-12** `sameTsGroups=0`。结论不变："源码机制决定同毫秒可能多条，SQLite 实测到，稳定排序只保证读取顺序可重复、不证明因果" |
| B1-06 | 核实并补充 17 条历史失败基线对照 | **已补正（并标明边界）** | 找到原始基线（`%TEMP%\full-baseline17.log`，未编辑）→ 原样纳入仓库（sha256 `341205c3…`）→ 保存当前全量输出 → 用 `cmp-d56-r2-baseline.mjs` 按名字对齐、按原因签名逐条比较 → 17/17 一致、新增失败 0、退出码 0。**边界**：基线不含 commit 信息（1315 vs 当前 1394 用例），故结论只到"同一批用例名在同一原因签名下失败"，不是"同一次运行的复现" |
| B1-07 | 纠正候选测试数据来源描述 | **已补正** | §十三 逐条列出"孤儿段形成路径 / 候选如何产生 / 真实业务函数 / 测试辅助插入 / 人为构造损坏"。明确：**候选一律由 `addCandidate()` 直插 `shot_videos`，不是视频生成流程产出**；本轮不宣称完整生成流水线已端到端验证。测试文件里每条用例也补了同样的来源注释 |
| B1-08 | 生产库状态与回填成本措辞收口 | **已补正** | §十七 改为"本轮没有连接生产环境；记录的 SHA 只对应本地工作区文件 `data/ic.db`，不能用于证明生产数据库状态"；§18.2 撤回"生产结构化项目为 0、回填成本≈0"，改为"取决于正式环境项目数量与历史归属可证明程度，当前未取得生产数据，尚不能确认回填成本" |

**仍需挂在账上的证据缺口**（不掩饰）：

1. 基线文件的**运行版本**无法从文件本身确定（TAP 无版本信息），只能证明用例名 + 原因签名一致。
2. 候选记录仍由测试辅助直插；**真实视频生成 → 候选落库 → 清空/删章** 的完整链路本轮仍未端到端验证（这属于 H-10/真实业务项目范畴）。
3. 历史孤儿段的候选保护本身**仍未修复**（本就不是本轮范围）。

---

## 二十、最终声明

1. 本轮只补证，**没有修改任何生产代码、DDL、manifest、VOLATILE、D02-40 冻结契约、字段权限矩阵、错误码**。
2. 没有为了让验收通过而修改既有断言或既有安全规则；原 `R2-01` 的"前置抛错"是**加强**而非放宽。
3. **历史孤儿段候选保护缺口尚未完全修复**；本轮补证完成**不等于**该问题已解决，**也不构成进入 H-10 的许可**。
4. 结论仍为**方案 B：不实施生产代码修复**；架构建议（§18.2）需独立批准，且其回填成本**尚无生产数据支撑**。
