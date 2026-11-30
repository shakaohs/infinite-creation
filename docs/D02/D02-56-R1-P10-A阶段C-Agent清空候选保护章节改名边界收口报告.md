# D02-56-R1 · P10-A 阶段C · Agent 清空候选保护「章节改名」边界收口报告

- 日期：2026-11-30
- 依据：D02-40（冻结任务书）/ D02-51（阶段C缺口审查）/ D02-53（候选保护与删章事务收口）/ D02-56（Agent 章级投影接线）
- 性质：**D02-56 的定向修复**。只修「章改名后 clear 可能漏判候选」+ 清理过期注释，不重做 D56、不扩大阶段范围
- 代码提交：`b698e15`（本报告单独提交，SHA 见消息尾部）

---

## 一、缺陷成因（原始 SQL 与调用链）

### 1.1 原始 SQL（基线 `d61c321`，`lib/core/db.js`）

```js
function renderCandidatesOf(db, pid, chapter) {
  const segs = db.prepare('SELECT id FROM shots WHERE project_id = ? AND chapter = ?')
    .all(pid, chapter.title);          // ← 唯一的归属依据是**标题字符串**
  if (!segs.length) return [];
  ...
}
```

调用链（两处，共用这一份规则）：

```
① 删章：Chapters.remove(id) → [结构化] txProject → assertNoRenderCandidates(db, pid, cur)
                                              → [legacy] 直接删（不做候选保护，D53-01 既定）
② 清空：set_storyboard(clear=true) → writeStructuredStoryboard → 逐章 assertNoRenderCandidates
```

### 1.2 为什么标题不可靠

`shots.chapter` 是**投影写入时写下的标题快照**（`project-units.js:707` 的 `chapter: chapterTitle`）。
章节标题变了，只有「下一次投影刷新到的段」会更新这个字段：

| 情况 | `shots.chapter` |
|---|---|
| 章改名后重新投影过的**有效段** | 新标题（D52-04 的章节 PATCH 接线会触发重投影） |
| 章改名后**没有**重投影（core 直调 `Chapters.update`、路由重投影失败、历史数据） | **旧标题** |
| 已被删光镜的**遗留段** | 旧标题（D55-R1 只重排 `shots.idx`，不动 `chapter`） |

于是 `WHERE chapter = 新标题` 一条也查不到 ⇒ clear 认为"本章没有候选"，把镜删了。

### 1.3 真跑复现（同一探针，只换代码版本）

取证：`docs/D02/evidence/D02-56-r1-before-after.txt`（`git worktree` 检出基线，不改工作区）

```
场景：写 2 镜（2 段）→ 给第 1 段挂 shot_videos 候选 → 改章标题（章 id 不变）→ set_storyboard(clear=true)

--- 修复前（worktree @ d61c321）---
THREW   : (未抛错 —— 放行了)
SS_AFTER: [{"shot_no":1,"visual_content":"重写","segment_id":"seg_f3253bb9…"}]
CAND_HOST_OWNERS: 0        ← 候选宿主失去了全部镜归属
SEG_COUNT: 2

--- 修复后（HEAD）---
THREW   : CHAPTER_HAS_RENDER_CANDIDATES
SS_AFTER: [{"shot_no":1,"visual_content":"镜一",…},{"shot_no":2,"visual_content":"镜二",…}]
CAND_HOST_OWNERS: 1        ← 宿主仍归属 1 镜
SEG_COUNT: 2
```

---

## 二、修复前后的代码差异

### 2.1 新增：`chapterSegmentIds()`（`lib/core/db.js:1462`）

```js
function chapterSegmentIds(db, pid, chapter) {
  const found = new Map();
  // ① 稳定关联：本章的镜当前指向的段（章节 id 不变、标题可变）
  if (cid) {
    for (const r of db.prepare(
      "SELECT DISTINCT segment_id FROM story_shots WHERE project_id = ? AND chapter_id = ?"
      + " AND segment_id IS NOT NULL AND segment_id <> ''").all(pid, cid)) {
      found.set(String(r.segment_id), 'chapter_id');
    }
  }
  // ② 标题关联：遗留段（0 归属）与 legacy 项目（根本没有 story_shots）
  for (const r of db.prepare('SELECT id FROM shots WHERE project_id = ? AND chapter = ?').all(pid, chapter.title)) {
    if (!found.has(String(r.id))) found.set(String(r.id), 'title');
  }
  // 只保留本项目真实存在的段行；IN 按 200 分批（绑定变量上限）
  ...
  return [{ id, matched_by: 'chapter_id'|'title' }, ...];
}
```

**为什么是并集而不是二选一**：

- 只用标题 ⇒ 改名后漏判（本次缺陷）。
- 只用章 id ⇒ 遗留段（镜已被删光，没有任何 `story_shots` 指过来）和 legacy 段（根本没有 `story_shots`）**永远看不到**，等于把 D53 建立的保护拆掉。

### 2.2 `renderCandidatesOf()` 改用该集合（`db.js:1491`）

```js
const segs = chapterSegmentIds(db, pid, chapter);
const viaOf = new Map(segs.map((x) => [x.id, x.matched_by]));
// 逐批统计 shot_videos，返回 [{ segment_id, candidates, matched_by }]
```

### 2.3 错误详情与文案（`db.js:1516`）

- 错误码不变：`CHAPTER_HAS_RENDER_CANDIDATES`
- `detail` 保持 `{ chapter_id, chapter_title, segments[] }`，`segments[]` 每项**新增** `matched_by`
- 文案从"拒绝删除章节"改为"拒绝删除或清空本章"（同一函数同时服务删章与 clear；原文案在 clear 场景下语义不准）

### 2.4 注释清理（`lib/agent/tools.js:2334`，仅注释）

删除的过期表述 → 替换为：

| 过期表述 | 现在的口径 |
|---|---|
| "本阶段不接投影（`projectRenderUnits`）" | 写完镜与资产绑定后，**同一最外层 `txProject` 内**按章调 `projectChapterUnits()` |
| "不建生成段" | 段由正式投影入口产出；`Shots.create/update/remove` 一次都不调 |
| "`segment_id` 一律留空，由 C 阶段投影时按目标序分配" | 本函数写镜时先落空串，投影随后按既有规则分配并回写 |
| （无） | 投影失败 ⇒ 镜、资产绑定、段、审计整体回滚 |
| （无） | `clear` 前先判候选宿主，命中即整批拒绝 |

该文件本轮 **+10/−6，全部在注释块内**，无逻辑改动（`node --check` 通过；D56 专项 15/15 仍全绿）。

---

## 三、章节改名前后的真实数据关联图

```
改名之前
  chapters(id=C1, title="第1章")
        │  业务键=标题（写在 shots.chapter 里的就是它）
        ├── story_shots(chapter_id=C1, segment_id=S1)  ──┐
        ├── story_shots(chapter_id=C1, segment_id=S2)  ──┤
        │                                                ├─→ shots(id=S1, chapter="第1章")
        │                                                └─→ shots(id=S2, chapter="第1章")
        └── shot_videos(shot_id=S1)   ← 候选，宿主是 S1

改名之后（只改 chapters.title，段未重投影）
  chapters(id=C1, title="改名后的第1章")
        ├── story_shots(chapter_id=C1, segment_id=S1)  ──┐   ① 章 id 仍然有效
        ├── story_shots(chapter_id=C1, segment_id=S2)  ──┤
        │                                                ├─→ shots(id=S1, chapter="第1章")  ← 旧标题快照
        │                                                └─→ shots(id=S2, chapter="第1章")
        └── shot_videos(shot_id=S1)

  旧实现：WHERE chapter='改名后的第1章' → 0 行 → 判定"无候选" → 放行（BUG）
  新实现：① 由 chapter_id=C1 拿到 S1/S2（命中，matched_by='chapter_id'）
          ② 再按标题补一次（此处 0 行）
          ⇒ S1 有候选 ⇒ 拒绝
```

**遗留段的边界**（0 归属 + 旧标题，`R1-05` / `PGR1-05` 实测）：

```
story_shots（无任何一行指向 S1）      shots(id=S1, chapter="第1章")   shot_videos(shot_id=S1)
   ⇒ ① 追不到（没有镜指过来）、② 也追不到（标题是旧的）⇒ **无法安全归属**
```

但这类段**不会被 clear 破坏**：clear 只删 `story_shots`，它本来就没有镜指向；随后投影把它当 0 归属段，
stale 清理时因"有候选"而 `blocked`（不删、不迁移），返回值里明说"仍挂生成候选"。实测见 §六。

---

## 四、SQLite 测试结果（本轮新增 7 条）

```
命令：IC_DATA_DIR=<tmp> node --test --test-force-exit tests/d02-56-r1-clear-rename.test.mjs
退出码：0（7/7）
```

| 用例 | 断言 |
|---|---|
| R1-01 | 改名后 clear 遇候选 ⇒ `CHAPTER_HAS_RENDER_CANDIDATES`；`detail.segments[0].matched_by='chapter_id'`；`story_shots`/`shots`/`shot_videos`/`shot_assets`/审计**全量 JSON 相等**；并先断言"段行确实还写着旧标题"（缺陷前提成立） |
| R1-02 | 未改名 clear 遇候选 ⇒ 仍拒绝（原有行为） |
| R1-03 | 改名后**无**候选 ⇒ clear 正常：旧镜清 2 条、旧段清理、新段 `chapter=新标题`、`idx=1`、`segment_id` 指向新段 |
| R1-04 | 两章：第一章 clear 成功且第二章段/候选一字不动；第二章 clear 仍被拒 |
| R1-05 | 0 归属遗留段（改名后标题也对不上）：clear 放行但**不删它**、内容不被覆盖、候选宿主不迁移、返回值提示 `仍挂生成候选` |
| R1-06 | legacy：标题通道仍能命中（`matched_by='title'`）；legacy 删章**照旧级联删候选**（历史语义未改） |
| R1-07 | 段被两章镜共享（脏数据）：清其中一章仍被候选挡住 |

原始输出：`docs/D02/evidence/D02-56-r1-sqlite.txt`。

---

## 五、PostgreSQL 测试结果（本轮新增 5 项）

```
命令：PGHOST=127.0.0.1 PGPORT=55433 PGUSER=postgres PGDATABASE=infinite_creation_test \
      node scripts/verify/tst-d56-r1-pg.mjs
库名自检：DATABASE_URL 库名必须为 infinite_creation_test，否则 exit 2
入口：真实 Agent 工具 runTool('set_storyboard')
退出码：0（5/5）
```

```
PASS  PGR1-01  改名后 clear 遇候选 ⇒ 拒绝，镜/段/候选/资产/审计全不变
      staleTitles=["第1章","第1章"] err=CHAPTER_HAS_RENDER_CANDIDATES matched=chapter_id ss=2 segs=2 logs=11/11 cand=1
PASS  PGR1-02  改名后无候选 ⇒ clear 正常执行、投影建段、新段写新标题  segs=1 chapter=改名后的第1章 idx=1
PASS  PGR1-03  两章对照：有候选的章不牵连另一章，自身 clear 仍被拒  ch1ok=true ch2intact=true
PASS  PGR1-04  未改名 clear 遇候选仍拒绝（D56 原有行为回归）
PASS  PGR1-05  0 归属遗留段（改名后）：clear 不删它、候选原样、投影报 blocked  owners=0 kept=true candHost=true
D56-R1-PG-RESULT {"total":5,"pass":5,"fail":0,"ok":true}
```

原始输出：`docs/D02/evidence/D02-56-r1-pg.txt`。

---

## 六、候选字段 / 镜 / 段 / 审计 前后对照

- **SQLite**（`R1-01`）：`snapshot(p.id)` 对 `story_shots`（全列）、`shots`（全列）、`shot_videos`（全列，
  含 `shot_id` / `selected` / `input_hash`）、`shot_assets`（全列）、`change_logs` 条数做 `deepEqual` —— **全部相等**。
- **PostgreSQL**（`PGR1-01`）：同一快照做 `JSON.stringify` 全等比较 —— `logs=11/11`，五类数据一律不变。
- **候选宿主**：拒绝后 `SELECT shot_id FROM shot_videos WHERE id=?` 仍等于原段 id；`selected=1` 未被改。
- **0 归属遗留段**（`R1-05`/`PGR1-05`）：段行仍在、`visual` 未被新镜覆盖、候选 `shot_id` 未迁移。

---

## 七、无候选场景的正常 clear（回归）

`R1-03` / `PGR1-02`：改名后没有候选时

```
返回：清空本章旧镜 2 条；…章级投影已在同一事务内完成（1 章：改名后的第1章）：新建段 1、更新段 0、未变化段 0、清理 0 镜段 2
结果：story_shots=1（新一）、shots=1（visual=新一, chapter=改名后的第1章, idx=1）、segment_id 指向该段
```

即：**保护收紧没有误伤正常路径**。

---

## 八、legacy 行为未变的证据

- `renderCandidatesOf` 的标题通道保留 ⇒「按标题识别」对 legacy 仍有效（`R1-06(a)`：直接调
  `assertNoRenderCandidates` 命中，`matched_by='title'`）。
- legacy **生产路径**根本没走这个函数：`Chapters.remove` 的 legacy 分支是
  `tx(() => removeChapterRows(...))`，不做候选保护（D53-01 明确保留的分叉）。
  `R1-06(b)` 实测：legacy 删章成功、段被删、候选随之级联删除 —— **与 D56 之前完全一致**。
- D53 的 legacy 相关用例在全量里通过（见 §九）。

---

## 九、全量回归与 17 条历史失败签名对照

```
命令：IC_DATA_DIR=<tmp> node scripts/test-runner.mjs
结果：# tests 1380 / # pass 1352 / # fail 17 / # skipped 11
退出码：1（因 17 条历史失败；新增失败 0）
对照：与基线 full-baseline17.log 按用例名 + 原因签名逐条比对 —— 共 17 条，原因一致 17，不一致 0
```

测试数从 1373 → 1380（+7，全部是新增用例），通过数 1345 → 1352。

PostgreSQL 既有专项（同一轮实跑，`docs/D02/evidence/D02-56-r1-pg-regression.txt`）：

| 批次 | 结果 | 退出码 |
|---|---|---|
| D56-R1 专项 | 5 / 5 | 0 |
| D56 专项 | 8 / 8 | 0 |
| D55-R1 遗留段序 | 10 / 10 | 0 |
| D55 集成 | 8 / 8 | 0 |
| D54-R1 导入顺序/活任务 | 5 / 5 | 0 |
| D54 H-07 | 9 / 9 | 0 |
| D53 数据安全 + A3 | 全通过 | 0 |
| 投影 / 候选 / 跨段 | 13 / 13 | 0 |
| 项目锁 P2 | 19 / 19 | 0 |

---

## 十、修改文件清单与 commit SHA

| 文件 | 工作项 | 改动 |
|---|---|---|
| `lib/core/db.js` | R1-01 | 1891 行（+61/−6）：新增 `chapterSegmentIds()`、改写 `renderCandidatesOf()`、`assertNoRenderCandidates` 文案与 `matched_by` |
| `lib/agent/tools.js` | R1-04 | 4582 行（+10/−6，**仅注释**）：清理 D56 之前的过期表述 |
| `tests/d02-56-r1-clear-rename.test.mjs` | R1-02 | 新增 284 行 / 7 条 |
| `scripts/verify/tst-d56-r1-pg.mjs` | R1-03 | 新增 223 行 / 5 项 |
| `docs/D02/evidence/D02-56-r1-*.txt` | 取证 | 新增 5 份（before-after / sqlite / sqlite-full / pg / pg-regression） |

- **代码提交：`b698e15`**（9 文件，+708 / −12）
- 本报告单独提交，SHA 见消息尾部
- 零 DDL、零 schema manifest、零 `VOLATILE`、零 D02-40 / D01 / 19 项架构决策改动；
  `project-units.js`（段身份 / 索引 / 遗留段排序）、`shot-assets.js`（A3 语义）、H-07 主链、
  导入状态机一行未动。

---

## 十一、生产库指纹与隔离说明

| 项 | 值 |
|---|---|
| 路径 | `data/ic.db` |
| SHA-256 | `b2ebdb5435fcf573a95a48fc444e0733d0fd7af41333b39c8a7ea34f7336d757` |
| 大小 / mtime | 8,089,600 B / 2026-11-26 14:31:33 |

- 本轮全程**未连接、未写入**生产库（SHA 与 mtime 前后一致）。
- SQLite 测试一律 `IC_DATA_DIR=<mktemp -d>` 隔离目录；PostgreSQL 只连 `infinite_creation_test`
  且脚本首行校验库名（不符 exit 2）。

---

## 十二、尚存风险与未执行事项

**风险 / 边界（必须让复核方看见）**

1. **0 归属 + 旧标题的遗留段无法安全归属**：它既没有镜指过来（章 id 通道看不到），标题也对不上
   （标题通道看不到）。本轮的处理是**证明它不会被破坏**（clear 不删它、投影 `blocked` 保留、候选原样），
   而不是把它硬归到某一章。若将来要求"这类段也必须参与候选阻断"，需要给 `shots` 增加稳定章节归属
   （DDL 决策），本轮不自行发明。
2. **删章的删除范围仍按标题**：`removeChapterRows` 用 `shots.chapter = chapter.title` 找要删的段。
   章改名且未重投影时，删章可能留下旧标题的段行（它是 0 归属、无害但占位）。
   属 D53-01 的删章语义，本轮未动（改它等于扩大删除范围，需要单独裁定）。**候选保护已不受此影响**（本轮已修）。
3. **`matched_by` 是新增字段**：若外部调用方对 `detail.segments` 做严格结构校验，会看到多一个键。
   现有仓库内 **无** 这类校验（已 grep 全部测试与路由）。
4. **`chapterSegmentIds` 的 IS NULL / '' 过滤**：`segment_id` 为空串的镜不贡献段 id（正常未投影状态），
   这类镜不会把任何段拖进候选集。

**未执行**

1. H-10 整章重生成接管 —— 未启动（任务书禁止）。
2. 真实业务项目端到端 —— 真库 14 项目 `structured_spec` 全 0，本轮仍是隔离测试项目。
3. 阶段 D/E/F —— 未启动。
4. 章节 PATCH **路由**（D52-04 的重投影接线）在改名场景下的运行时验证 —— 本轮用 core 直调
   `Chapters.update` 模拟"标题变了但段没重投影"，正是缺陷路径；路由链路本身由 D53 HTTP 入口用例覆盖。

---

## 十三、退出条件逐项判定

| 退出条件 | 判定 | 依据 |
|---|---|---|
| 章节改名后 clear 不再漏判关联候选 | **满足** | 修复前放行 / 修复后 `CHAPTER_HAS_RENDER_CANDIDATES`（§一.3，worktree 真跑对照） |
| 候选宿主及候选字段不被破坏 | **满足** | `R1-01` / `PGR1-01` 五类数据全量相等；`shot_id`/`selected`/`input_hash` 未动 |
| 不同章节之间不误判 | **满足** | `R1-04` / `PGR1-03`；另有 `R1-07` 反向（共享段仍被挡） |
| 无候选时 clear 正常工作 | **满足** | `R1-03` / `PGR1-02` |
| SQLite 与 PostgreSQL 专项全部通过 | **满足** | 7/7、5/5，均 exit 0 |
| 原有 D56 / D55 / D54 / D53 / P2 回归无新增失败 | **满足** | PG 八组全 exit 0；SQLite 全量新增失败 0 |
| 17 条历史失败签名保持一致 | **满足** | 17/17 原因一致 |
| 过期注释已清理 | **满足** | 四处表述替换；全仓 `grep` 无残留 |
| 无冻结架构、DDL、Manifest、VOLATILE 或生产库改动 | **满足** | `git show --stat b698e15`；生产库 SHA/mtime 未变 |

**结论：建议 D02-56-R1 通过**——仅代表「clear 候选保护的章节改名边界」已收口。
H-10 未做，P10-A 阶段 C 整体仍未验收。
