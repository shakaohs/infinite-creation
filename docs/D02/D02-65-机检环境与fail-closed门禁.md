# D02-65 · 机检环境与 fail-closed 门禁（第一批：P0 环境 + P2 旁路修复）

> 编号说明：用户任务书标题沿用「D02-64」，但 `D02-64` 已被 2026-12-02 的《上下文账本（P0）》
> （commit `ee151f8`）占用。为免文档互相覆盖，本轮按 **D02-65** 归档；任务书内容作为本文件的上位要求。
>
> 施工基线：`ee151f8`（开工前已核对 HEAD、代码、schema 与真实调用链，未沿用它处描述的状态）。

## 零、本轮范围（第一批）

任务书第十三部分要求按依赖分批施工。本批只做**最底层的两件互相依赖的事**：

| 做 | 不做（挂账，见 §六） |
|---|---|
| P0 机检运行环境：检测、自动配置、脚本哈希、依赖、自检、并发单飞 | P1 分镜质量门禁（第二批） |
| P2 机检 fail-closed：环境/执行异常不再放行；旁路加护栏；退出码按脚本真实约定 | P3/P4 问题回传与防循环（第三批） |
| 生产调用链接入（3 处） | P5 框架适配文件 / 登记表（第五批） |
| 真实自检 + 12 条测试 | 分镜层 E2E（第四批） |

**为什么这两件必须同批**：只做环境检测、不修 fail-open，等于"知道环境坏了但还是放行"；
只修 fail-open、不建环境能力，等于"一律阻断，但用户没有任何恢复路径"。两者是同一个闭环的两端。

## 一、核对结论（先于施工）

| 检查项 | 实际状态 | 判定 |
|---|---|---|
| `lib/core/skill-check.js` | 存在，9181 字节 | 有实现，但 **fail-open** |
| `detectPython()` / `ensurePortablePython()` / `bundledPythonPath()` | `lib/core/subtitle.js` 已有，含 SHA256 校验、进度、signal 取消 | **直接复用，未重建** |
| H3 脚本 | `skills/forest-laoli-h3/scripts/{h3_lint.py,h3_finalcheck.py}` 存在 | 存在，退出码 0/1 |
| Seedance 脚本 | `skills/short-drama-director/scripts/validate_prompt.py` 存在 | 存在，退出码 0/1/2/3，支持 `--self-test`、`--by-segment` |
| 脚本第三方依赖 | 三份脚本只 import 标准库 + 同目录本地模块（`sd_core`/`audit_contract`） | 机检链路**不需要安装任何包** |
| 生产调用 | `lib/agent/tools.js` 三处（单镜 / 长段 / 批量） | 有调用，但失败即"跳过" |
| 写入前门禁 | `writeShotPrompt` 之前调机检 | 存在，但 `check.ok` 在环境异常时为 true |

### 1.1 施工前存在的四处 fail-open（逐条有代码位置）

| # | 位置 | 行为 | 后果 |
|---|---|---|---|
| 1 | `skill-check.js:29` | 无 Python → `{ran:false}`，`realFails` 不含它 | 机检跳过，稿子照样写库 |
| 2 | `skill-check.js:31` | 脚本缺失 → 同上 | 同上 |
| 3 | `skill-check.js:48` | spawn 失败 → `exitCode:-1`，而判定只看 `===1` | 启动失败被当成通过 |
| 4 | `skill-check.js:127` | 单个 `IC_EXPORT_BYPASS_CHECK=1` 即整体 `ok:true` | 生产环境一条环境变量就能关掉门禁 |

另外两处口径问题：`exit 2` 被注释为"视作跳过"，未知退出码同样落到"通过"；
`checkVideoPrompt` 会**回退到 `storyboard-director`/`h3-storyboard` 历史目录**的同名脚本（换线后跑错规则）。

## 二、P0：机检运行环境（新增 `lib/core/skill-check-runtime.js`）

### 2.1 对外能力

| 函数 | 作用 |
|---|---|
| `checkSkillCheckRuntime({videoModel,cfg,fresh})` | 只读检查：Python 可用性/版本/来源、脚本存在性、SHA256 与基线比对、本地模块完整性、第三方依赖扫描。60s 进程内缓存 |
| `ensureSkillCheckRuntime({...})` | 不可用且**仅缺 Python** 时自动配置便携运行时（复用 `ensurePortablePython`）；**并发单飞** |
| `runSkillCheckSelfTest({videoModel})` | 真实执行脚本自检：H3 跑最小样例要求"能执行 + 输出可解析结论"；Seedance 跑 `--self-test` |
| `getSkillCheckRuntimeStatus()` | 平台、便携运行时、基线文件、最近一次安装结果 |
| `runPython(py,script,args,{inputText,timeoutMs})` | 统一执行入口，跨平台处理 `.cmd` 包装，返回 `{ran,exitCode,timedOut,ms}` |

### 2.2 关键设计

1. **脚本基线**：`config/skill-check-manifest.json`（三份脚本的 sha256）。
   脚本被替换/篡改 → `SCRIPT_SHA_MISMATCH` 阻断；新脚本未登记 → `SCRIPT_NOT_IN_MANIFEST` 阻断。
   有意升级时跑 `npm run skill-check:manifest` 并**与新脚本一起提交**。
2. **本地模块 vs 第三方**：`import sd_core` 这类同目录 `.py` 识别为本地模块，不算第三方；
   但本地模块缺失 → `SCRIPT_LOCAL_MODULE_MISSING`（脚本一 import 就崩，不能等运行期才发现）。
3. **不装无关依赖**：只检查不安装；发现真第三方 import 直接阻断，避免把 Whisper/Torch 拖进机检链路。
4. **并发单飞**：`installInflight` 按平台合并，多个 Job 同时缺环境只下载一次，其余等待同一结果。
5. **不自愈的场景**：脚本缺失、哈希不符、依赖不齐、执行异常——装 Python 解决不了，不做假动作。

## 三、P2：机检 fail-closed（`lib/core/skill-check.js` 改造）

### 3.1 五态判定（唯一可用的状态集合）

```
passed / quality_failed / environment_error / execution_error / warning_review
```

退出码**逐脚本**解析，不假设统一：

| 脚本 | 0 | 1 | 2 | 3 | 其他/null |
|---|---|---|---|---|---|
| `h3_lint.py` | passed | quality_failed | exec | exec | exec |
| `h3_finalcheck.py` | passed | quality_failed | exec | exec | exec |
| `validate_prompt.py` | passed | quality_failed | **exec（用法错误）** | **exec（非投喂稿）** | exec |

### 3.2 四处 fail-open 的修复

- 无 Python / 脚本缺失 / 哈希不符 / 依赖不齐 → `environment_error`，`ok:false`。
- 启动失败 / 超时 / 退出码 2、3 / 未知退出码 / 无退出码 → `execution_error`，`ok:false`。
- 删除历史目录回退：脚本不在就是错误，不换一套规则顶上。
- 绕过开关改为**双重条件 + 非生产**：`IC_EXPORT_BYPASS_CHECK=1` **且** `IC_ALLOW_CHECK_BYPASS=1` **且**
  `NODE_ENV !== production`。被拒时写入日志并在返回值里带 `bypassRejected`，不静默忽略。

### 3.3 输出解析兼容两套格式（实测踩到）

H3 用 `[FAIL] H4 …` / `[WARN] H7 …`，Seedance 用 `[-] FAIL: C5 …` / `[!] WARN: …`。
只认 Seedance 格式会让 H3 的 FAIL 变成"无逐条明细"，模型收到 FAIL 却看不到该改什么。

### 3.4 Seedance 多段稿必须 `--by-segment`

脚本说明：一稿含 ≥2 段时整份送检会把三段时长累计成 90s 一段，误判 C21/C22 与 C10/C15。
现在检测到 ≥2 个「段 N/M」标记时自动追加该参数。

### 3.5 生产调用链（`tools.js` 三处）

三处（`writeShotVideoPrompt` / `writeSeedanceLongShot` / `writeVideoPromptsBatch`）改调
`checkVideoPromptWithEnv()`：

- `environment_error` 且**仅缺 Python** → 自动配置一次 → 重跑机检；
- 仍失败，或脚本/执行异常 → **直接抛出**（不进入"改写重试"循环，也不降级逐镜）；
- 只有 `quality_failed` 才带着机检反馈重写。

理由：机检没跑成时让模型改稿是无效功，而且会把"环境问题"伪装成"稿件问题"反复消耗额度。

## 四、真实验证

### 4.1 环境自检（本机，真实执行）

命令：`npm run skill-check:selftest`

```
===== H3 =====
环境可用：是
Python：C:\...\python3.cmd 3.13（system）
脚本 h3_lint.py：exists=true sha256匹配=true 本地模块=[] 第三方=[]
脚本 h3_finalcheck.py：exists=true sha256匹配=true 本地模块=[] 第三方=[]
自检：通过 — H3 机检脚本自检通过（h3_lint.py exit=1，h3_finalcheck.py exit=0）
===== Seedance =====
自检：通过 — Seedance 机检脚本自检通过（--self-test exit 0）
便携 Python：data/subtitle/python-runtime/python/python.exe（未安装）
基线文件：config/skill-check-manifest.json（存在）
```

### 4.2 判定链真实验证

| 输入 | 结果 | 说明 |
|---|---|---|
| H3 空稿 | `quality_failed`，detail 含 `[FAIL] H1 未识别到任何字段` | 真跑两个脚本；FAIL 行可见 |
| Seedance 送一段普通文字 | `execution_error`，`exit=3` | 非投喂稿不放行，也不当"稿件质量差" |
| 基线哈希人为改掉 | `SCRIPT_SHA_MISMATCH` → `environment_error` | 脚本被替换会被抓到 |
| 基线删掉一条登记 | `SCRIPT_NOT_IN_MANIFEST` | 新脚本必须先登记 |
| 基线文件删除 | `MANIFEST_MISSING` | 没有基线不许开机检 |
| 300ms 超时脚本 | `ran:true, exitCode:null, timedOut:true` | 超时≠通过 |
| 双并发缺环境 | 安装函数只被调用 1 次 | 单飞生效 |

## 五、测试

`tests/d02-65-skill-check-runtime.test.mjs` — **12 条，全绿**：

E1 真实环境可用 / E2 Seedance 本地模块不误判 / E3 哈希不符 / E4 未登记 / E5 基线缺失 /
E6 退出码映射 / E7 超时 / E8 绕过开关三重条件 / E9 H3 空稿 quality_failed 且 FAIL 可见 /
E10 Seedance 送错内容 execution_error / E11 两套格式解析 / E12 并发单飞。

回归：全量数据见提交信息（与基线同一批历史失败，新增全绿）。

## 六、挂账（后续批次，按任务书依赖顺序）

| 批次 | 内容 | 为什么还没做 |
|---|---|---|
| 第二批 P1 | `blocking`/`sub_shots` 真实落库 → 数据库复核 → 状态卡 → 独立审计 → 分镜门禁 | 是本轮之外最大的一块；且必须先补落库，否则状态卡没有事实来源 |
| 第三批 P3/P4 | 结构化 findings、回传路由、局部修复、修复计数持久化、无进展熔断 | 依赖 P1 的"能判定失败"；先有可靠判定，再谈自动修 |
| 第四批 P6 | 分镜层/提示词层/修复回环/E2E 测试 | 依赖前三批代码 |
| 第五批 P5 | `00-framework-adapter.md` 修订、`skill-adaptation-registry.js` 登记 | 登记表要求"7 项全满足才可 implemented"，现在登记会把 `partial` 谎报成 `implemented` |

### 6.1 本轮明确未做的（避免被误读为已完成）

- 没有把任何规则登记为 `implemented`（`skill-adaptation-registry.js` 未改动）。
- 没有改 `00-framework-adapter.md`。
- 没有动 `story_shots` 的冻结字段，也没有接 `shot_blockings`。
- 没有做自动修复回传与防循环（P3/P4）。
- Studio 未新增机检状态展示（当前机检结论只进 job 日志与错误信息）。

## 七、回退

| 项 | 回退方式 |
|---|---|
| 机检阻断过严导致全线停摆 | 先看 `npm run skill-check:selftest` 的 BLOCK 行定位；**不要**用 `IC_EXPORT_BYPASS_CHECK` 一把关掉（已加双重确认） |
| 脚本有意升级 | `npm run skill-check:manifest` 重生成基线并提交 |
| 环境检查缓存导致改动不生效 | 60s 后自动失效；或重启后端 |
| 需要临时 A/B 导出 | `IC_EXPORT_BYPASS_CHECK=1 IC_ALLOW_CHECK_BYPASS=1` + `NODE_ENV=development` |

---

## 八、收尾五项（`e725e6d`）

用户验收后指出五个口子，均已在原实现上收口，不重做 P0：

| # | 问题 | 修法 | 回归测试 |
|---|---|---|---|
| 1 | 用户自定义 Python 失效后，装好便携运行时仍被失效路径挡住 | `detectPython(配置)` 失败 → 记录原因 → 按 bundled→system 再探测；**不改配置**，返回 `warnings.PYTHON_CUSTOM_INVALID_FALLBACK` | E13 |
| 2 | `warning_review` 默认 `ok=true` | 新增 `decideWarnPolicy`：**默认阻断**；`skillCheck.warnAllowCodes` 逐码白名单，或 `warnPolicy:'allow'` 显式整体放行；无码 WARN 不得放行 | E15 |
| 3 | bypass 可在普通 development 绕过 | 四条件全满足才生效：双开关 + `NODE_ENV=test` + `IC_DATA_DIR` 非仓库 `data/`；被拒时回传 `bypassRejected` | E8 / E8b |
| 4 | 只校验主入口脚本 | 递归收集同目录本地模块（深度 3），`sd_core.py`/`audit_contract.py` 纳入基线；未登记→`LOCAL_MODULE_NOT_IN_MANIFEST`，不一致→`LOCAL_MODULE_SHA_MISMATCH` | E14 / E14b |
| 5 | `CT\d` 通配豁免未来规则 | 白名单 `C31/CT1/CT2/CT4/CT5/CT6`（已核对脚本实际编号，无 CT3）；`CT7` 之类不豁免 | E16 |

附带：并发单飞抽成可测的 `singleFlight()`——因为修复 1 之后"配置失效"不再必然进入安装分支，
原来的并发用例失去了触发条件，改为直接测单飞原语本身。

---

## 九、P1 第一批进展：站位真实落库 + 确定性状态卡

### 9.1 `blocking` 不再被丢弃

施工前的事实：`writeStructuredStoryboard` 只映射 6 个字段，`blocking` 与 `sub_shots` 被直接丢掉；
而提示词阶段（`tools.js` 的 feed 段）却按 `shot.blocking` 取"方位唯一权威"——
于是结构化项目的站位永远是空的，这是"人物漂移"的根因之一。

本批做的：

1. 新增 `lib/core/render/blocking-parse.js`：把「角色名（位置 · 依托物 · 身后背景物 · 朝向 · 姿态 · 手头事务）；…；轴线锁定：…；位移仅限：…」
   解析成 `shot_blockings` 行。按语义归类（姿态/手部/视线/朝向），位置三槽按原始顺序兜底。
2. `writeStructuredStoryboard` 在**同一事务内**调用 `writeShotBlockings(shotId, rows)`；
   角色名对不上资产的行**不猜 id**，进 `unparsed` 并在回执点名。
3. **写后复核**：事务内重新 `SELECT COUNT(*) FROM shot_blockings WHERE shot_id=?`，
   回执给出「写入 N 镜/M 条，复核 X 镜共 Y 条」；不一致时明确写「严重」。
4. 解析不出任何角色 ⇒ `BLOCKING_UNPARSEABLE` **抛错回滚**，不会留下"有镜无站位"的半成品。
5. `blocking` 为空 ⇒ 不阻断（局部更新不该失败），但回执点名"哪些镜没有站位声明"。

测试 `tests/d02-65-p1-blocking.test.mjs` 6 条：正常落库字段对齐 / 复核数字 / 空值点名 /
解析失败回滚 / 未知角色不猜 id / 重写整组替换。

### 9.2 确定性状态卡

新增 `lib/core/continuity/beat-state-card.js`：

- 事实来源：`story_shots` + `shot_blockings` + `scene_states` + `shot_assets`，只读；
- 每张卡带 `source`（哪张表出的哪类事实），缺失字段写 `null` 并进 `unknowns`；
- `compactStateCard()` 给提示词用紧凑形态；
- `chapter-pipeline` 的 `prevBeatEndState` 改为用它（原来只给最后一镜的 8 个画面字段，没有人物位置/朝向/手部）。

测试 `tests/d02-65-p1-state-card.test.mjs` 5 条：字段与来源 / 场次基线与固定物 /
缺失标 unknown / 无上一镜明确 unavailable / 随最后一镜变化。

### 9.3 本批未做（必须说清，避免误读为 P1 完成）

| 项 | 状态 | 原因 |
|---|---|---|
| `sub_shots` 落库 | **未做，且当前无落点** | `story_shots` 无该列；`time_slices` 是结构化切片（from/to/kind/what），与 `sub_shots` 的自由文本时间轴不是同一形态。**不擅自加列/加表**，见 §9.4 |
| 状态卡进 `storyboard_audit` 输入 | 未做 | 审计目前读 `shots` 全字段快照，尚未改读状态卡 |
| "blocking 缺失即阻断进入提示词" | 未做 | 存量项目普遍没有 blocking，先做"落库 + 点名"，收紧门禁需要与存量数据的兼容策略 |
| 独立审核的 findings 回传 | 未做 | 属第三批 P3 |

### 9.4 需要你定的一件事：`sub_shots` 的落点

三个候选，各自代价：

| 方案 | 做法 | 代价 |
|---|---|---|
| A | 解析成 `story_shots.time_slices`（from/to/kind/what） | 复用现有列与 hash 口径，但要写一个"文本时间轴→结构化切片"的解析器；解析失败率高时会误阻断 |
| B | 给 `story_shots` 加 `sub_shots` 列 | 最直接，但动冻结表（与 A-09 同批审批） |
| C | 新表 `story_shot_subshots` | 不动冻结表，但新增一表，且投影/QC 依赖要跟着扩 |

我的建议是 **A**：`time_slices` 本来就是"段内时间切片"，语义最接近，且不会再造第二套权威；
如果真实稿件的时间轴写法稳定，解析器可以做到高覆盖，失败时按"未解析"明确报出而不是静默丢。

**在你决定之前，`sub_shots` 维持"写入时明确报告未落库"，不静默丢弃、也不假装成功。**

---

## 十、P1 第二批：时间轴结构化与消费链贯通

基准 `ff274b2`。本批目标是"下一阶段真的消费了这些数据"，不是"数据写进了库"。

### 10.1 `sub_shots` → `time_slices`（方案 A）

新增 `lib/core/render/time-slices-parse.js`：

| 能力 | 说明 |
|---|---|
| `parseSubShots(text,{duration})` | 逐行解析时间区间 → `{from,to,kind,what,kindSource}`；支持 `0-2s` / `0.0-2.5s` / `0秒-1.5秒` / `00:00-00:02` / 行首镜号或列表编号 |
| `validateSlices` | 首尾覆盖、连续无断档、无重叠、不越界、`kind` 必须在 `ENUMS['time_slices.kind']`（action/hold/dialogue） |
| `parseSubShotsOrThrow` | 任何一行失败即抛错（**不允许只解析前几行就当成功**） |
| `formatSlices` / `parseFormattedSlices` | 可读文本 ↔ 切片，round-trip 一致 |
| `formatSegmentTimeline(rows)` | 段级时间轴：按镜序累加偏移，**保留镜号**与时间点 |

写入（`tools.js`）：提交了 `sub_shots` 且非空 ⇒ 必须整体解析成功；未提交或空串 ⇒ **不写** `time_slices`（局部更新不清空）。

### 10.2 投影：从结构化权威派生可读文本

`project-units.js` 原来 `blocking: ''`、`sub_shots` 直接拼 `JSON.stringify(time_slices)`。现在：

- `sub_shots` = `formatSegmentTimeline(rows)` → `镜1｜0.0-2.0s｜action｜…`（可读，保留镜号与时间点）；
- `blocking` = `formatBlockingStatement(首镜 shot_blockings, {axisLockText})` → 六要素声明 + 轴线锁定句；
- 只写进 legacy `shots`（投影产物），**不回写 stage3**。

### 10.3 blocking 完整性（不再"部分成功"）

- 存在未解析角色 ⇒ **整镜抛错回滚**（缺一个人的站位，下一段就会按错误空间关系续拍）；
- 轴线句与 `scene_states.axis_lock` 核对，同角色左右相反 ⇒ 阻断；无基线 ⇒ 记 `axisUnverified` 不阻断；
- 位移限制：现有表**没有**正式落点（`position_track` 是求解读物），因此不臆造字段，但逐条报出 `moveUnstored`；
- 写后**逐字段复读**（人物 id + 位置/依托物/背景/朝向/视线/姿态/手部/事务/在画内），不是 `COUNT(*)` 相等就算对。

### 10.4 状态卡补齐

- 增加 `shot_actions`（actor/type/primary/t_from/t_to/end_state/follow_through/recovery）；
- 紧凑卡保留 `fixtures / entries / coord_system / time_of_day`（影响后续调度的事实，不能压缩掉）；
- 增加 `inherit_rule` 数据字段：**仅当仍属同一 `scene_key` 才可继承人物站位，换场次必须按新基线重建**；
- 每个事实继续带 `source`，缺失继续进 `unknowns`。

### 10.5 审计输入

`snapshotFor('storyboard_audit')` 补齐：

- 每镜 `blockings`（含人物名与六要素）、`actions`、`time_slices`、资产引用；
- `beatBoundaries`：每个节拍结束时的场景/人物位置/朝向/手部（跨节拍继承审核依据）。

审计仍只读，不得修改分镜。

### 10.6 分镜门禁与存量兼容

`blockingGate()`：进入 `video_prompt` 之前检查

- 全章 0 站位 ⇒ **历史数据**：放行 + 明确 warning（不把老项目一刀切判死）；
- 部分镜有站位 ⇒ 缺的镜**阻断**，错误码 `BLOCKING_GATE_FAILED`，报文列出镜号。

### 10.7 测试（新增 14 条，全绿）

| 文件 | 条数 | 覆盖 |
|---|---|---|
| `tests/d02-65-p2-timeline-chain.test.mjs` | 9 | 写入结构、投影可读、局部更新不清空、断档/解析失败回滚、round-trip、段级拼接 |
| `tests/d02-65-p2-audit-input.test.mjs` | 2 | 审计读到 blockings/actions/time_slices；beatBoundaries 来自数据库 |
| `tests/d02-65-p2-blocking-gate.test.mjs` | 3 | 部分缺失阻断且不调模型、历史数据放行带 warning、全部有站位放行 |
| `tests/d02-65-p1-blocking.test.mjs` | +1（B5 改为整镜拒绝） | 未解析角色不再"部分成功" |

### 10.8 契约升级引起的既有样本适配（不是放宽断言）

`sub_shots` 以前是"原样存储的说明文本"，测试里用 `'一镜'` / `'one take'` 占位。
现在必须是时间轴，故把这些占位改成 `'0-4s 一镜'`（按各自 duration）；断言强度不变。

`D50-10` 的断言从 `changed_fields.includes('sub_shots')` 改为 `includes('visual')`：
`sub_shots` 不再承担"多镜拼接标记"，但"删镜必然改动 A 组内容"这条意图仍成立，
由 `visual` 拼接这一确定项证明。

### 10.9 本批未做

- `shot_actions` 的写入路径（分镜阶段没有产出动作表数据的工具）→ 状态卡里 actions 目前为空数组，不是缺失字段；
- findings 结构化回传 / 局部修复 / 修复计数 / 无进展熔断（第三批）；
- `storyboard_audit` 的提示词规则未随新输入调整（仍用原规则，只是输入更全）。

---

## 十一、P1 第二批 R1：六处定向收尾

基准 `2613233`。逐项说明"改了什么、证据在哪、哪些仍未闭合"。

### 11.1 门禁不再靠"全章 0 站位"猜历史（§二）

旧逻辑：全章没有 blocking 行 ⇒ 当历史数据放行。新项目全部漏写也会被放过。

新逻辑以**本轮生成起点**为依据：

- `roundStart` = `checkpoint.pipeline.subtasks.storyboard_beat.startedAt` → Job `startedAt` → `created_at`；
- 取不到起点 ⇒ **直接阻断**（不允许默认按历史放行）；
- 镜的 `created_at`/`updated_at` ≥ 起点 ⇒ 本轮新生成，必须有完整站位；
- 早于起点且未被本轮改过 ⇒ 历史数据，放行 + 明确 warning。

人物完整性同时收紧：

| 检查 | 失败码 |
|---|---|
| 本镜角色资产有、站位行没有 | `CHARACTER_MISSING` |
| 站位里出现了不属于本镜的角色 | `CHARACTER_UNEXPECTED` |
| 站位行的位置/朝向/姿态全空 | `BLOCKING_EMPTY_FIELDS` |
| 本轮生成但一条站位都没有 | `FRESH_NO_BLOCKING` |
| 无法判定来源 | `SOURCE_UNKNOWN` |

`in_frame=0`（画外）仍算"存在"，不按缺失处理。

### 11.2 场景继承真正由后端判断（§三）

`buildStateCardAt({ targetSceneKey })`：

- 给了目标场景且与上一镜相同 ⇒ `scene_verified:true`，正常继承；
- 给了但不同 ⇒ `available:false` + `scene_changed:true` + **不返回上一场景人物状态** + 附新场景基线；
- 没给 ⇒ 不猜，`scene_verified:false`，紧凑卡的 `inherit_rule` 明确写"继承未经验证，换场次必须忽略"。

节拍的场景身份来自锁档 `plan.beats[].scene_key`（可选字段，不影响既有校验）。

### 11.3 时间轴保真（§六）

- `fmtSec()`：去尾零但**不四舍五入** —— 1.25 保持 1.25、1.333 保持 1.333；
- `formatSlices` / `formatSegmentTimeline` 全部改用 `fmtSec`（累加偏移也不产生浮点尾巴）；
- `classifyKind` 扩充：旁白/画外音、说话人前缀（`阿宁：…`）、无引号中文对白 `说：`、静止、动作；
  栏位名（镜头/机位/画面…）不会被误判成说话人；
- 分类不可靠时给 `kindConfidence:'low'` + `KIND_UNCERTAIN`（**warning 级，不阻断**，
  否则模型写一句非典型描述就全被拒）；结构/时间问题才是阻断级。

### 11.4 段内多镜的站位变化（§五）

`formatBlockingStatementWithChanges()`：首镜给绝对基准，后续镜逐人逐字段比对，
输出 `镜N 变化：阿宁 位置 门内左侧→沙发左前侧（依据：本镜时间轴）`；
无时间轴依据时标 `⚠ 无时间轴/动作依据，待审核`。

**已核对的架构事实**：当前章级投影默认"一镜一段"，所以默认路径下不会触发；
该能力服务于显式多镜分段（导演工作台/合并段）。测试同时覆盖"默认一镜一段"这一事实，
避免以后误以为分段策略改了。

### 11.5 位移限制：无准确落点，列为未闭合阻断项（§四）

核对结论：`shot_actions.path_json` 是**动作路径**（求解读物的起止坐标），
语义不是"位移约束"；硬塞会造出第二个错误权威。

处理：不写任何表，把原文 + 原因 + `status:'unresolved_blocking'` 持久化到
`jobs.checkpoint.pendingDisplacements`，回执明确"已记为未闭合阻断项"。

### 11.6 审计规则按结构化字段更新（§七）

`agent-subtasks.js` 的 `storyboard_audit` prompt 增补：

- 明确 `blockings/actions/time_slices/beatBoundaries` 是**事实来源**，不得用 visual 覆盖；
- 九条必审项（位置突变/朝向视线/轴线/手部道具/跨节拍/场景切换/时间轴与动作/站位完整性/位移约束）；
- 输入缺失时不得判 PASS。

H3 与 Seedance 仍走各自 `requiredRefsFor` 的规则集，未混用。

### 11.7 仍未闭合

| 项 | 状态 | 原因 |
|---|---|---|
| `shot_actions` 的 Agent 写入入口（§八） | **未做** | 已核对 `writeShotActions()` 可直接用于 Stage 3（字段白名单 + 事务 + 审计齐备），但 `set_storyboard` 目前没有 `actions` 字段；接入属于新增工具契约，需单独一批（含 action_type 枚举校验与时间轴对齐） |
| 位移限制的权威落点 | 未闭合阻断项 | 需批准的 schema（新列/新表/复用 path_json 的明确决策） |
| findings 回传 / 修复计数 / 无进展熔断 | 第三批 | 不在本批范围 |
| 显式多镜分段的端到端投影测试 | 未做 | 生成段合并入口在导演工作台，本批只验证还原函数与默认分段事实 |

### 11.8 测试（新增 15 条，全绿）

| 文件 | 条数 | 覆盖 |
|---|---|---|
| `d02-65-p2-blocking-gate.test.mjs` | 7 | 部分缺失阻断、真正历史放行、新生成全章 0 站位阻断、缺角色/多角色、画外不算缺失、全部完整放行 |
| `d02-65-p1-state-card.test.mjs` | +3 | 同场景继承、跨场景不继承、目标场景未知不猜 |
| `d02-65-p2r1-segment-and-precision.test.mjs` | 8 | 段内变化（含依据标注）、默认一镜一段、1.25/1.333 精度、段级偏移、kind 五类分类、栏位名不误判 |

样本适配：编排器与 Gate 测试的 stub 现在也写 blocking（模拟真实生产），
否则测的就不是生产路径 —— 这是补真实度，不是放宽断言。

---

## 十二、R2：四项工程收口

基准 `69660d9`。本轮不再扩架构，只补四条"数据进去了但没用起来 / 用了但没兜住"的链路。

### 12.1 任务 A：`shot_actions` 写入入口

**施工前事实**：`writeShotActions()` 已存在（行级 upsert + 事务 + 审计），但 `set_storyboard` 的
字段白名单里没有 `actions` —— 分镜模型能写画面/台词/时间轴/站位，唯独写不了结构化动作，
于是审计第 ⑦ 项（动作与时间轴对齐）永远没有数据。

**做法**：

| 环节 | 实现 |
|---|---|
| 输入契约 | `SHOT_INPUT_KEYS` + 工具 schema 增加 `actions`（actor/action_type/is_primary/t_from/t_to/end_state/follow_through/recovery） |
| 校验 | 新增 `normalizeActionInputs()`：`action_type` 必须在 `ENUMS.action_type`；角色必须落在本镜 `shot_assets.role='character'`；`0 ≤ t_from < t_to ≤ story_duration` |
| 语义检查 | 动作区间没落进任何时间切线 / 只落在台词切片 / 同角色两条主动作重叠 ⇒ 记账为 warning（交审核，不硬拦） |
| 事务 | 与镜、资产、站位同一个 `txProject`；任何一条不合法整批回滚 |
| 写后复核 | 逐条读回比对 `actor_id / action_type / t_from / t_to / is_primary`，不是 `COUNT(*)` 相等就算对 |
| 三态 | 未提交 `actions` ⇒ 不动既有动作；显式 `[]` ⇒ 清空本镜动作；提交内容 ⇒ 全量覆盖本镜动作行 |
| 纯对白/静止 | 允许没有动作行；但有 `action` 时间片却没动作行时回执点名（不静默） |

### 12.2 任务 B：场景身份未知不再泄漏上一场状态

原实现两个漏洞：`targetSceneKey` 缺失时仍返回上一镜 `characters/actions`；上一镜 `scene_key`
为空时因为比较条件短路，也照样返回。

现在后端三档硬边界（`beat-state-card.js`）：

| 情况 | 返回 |
|---|---|
| 目标场景缺失 | `available:false`，**不含** `shot/characters/actions`，只给原因与 `previous_scene_key` |
| 上一镜 `scene_key` 为空 | `available:false`，不认定同场景，附新场景基线 |
| 场景不同 | `available:false` + `scene_changed` + 新场景基线 |
| 同场景且双方明确 | `available:true`、`scene_verified:true`，正常继承 |

测试断言"序列化后不得出现上一镜的 position/posture"，防止从别的字段变相泄漏。

### 12.3 任务 C：`pendingDisplacements` 变成真门禁

记录升级：每条带 `shot_id` / `chapter_id` / `status`，才能精确到镜。

门禁 `displacementGate()`：

- 只取**本章**且 `unresolved_blocking` 的记录；镜已删除 ⇒ 自动标 `resolved(shot-deleted)`；
- 提示词阶段：把被拦镜号写进任务输入的硬约束，**同时**持久化 `checkpoint.renderBlocked`；
- 事后核对：任务结束后比对该镜所属**生成段**的 `video_prompt` 哈希（`video_prompt` 在 legacy `shots` 上，
  经 `story_shots.segment_id` 反查），变了就抛 `DISPLACEMENT_GATE_VIOLATION` 并停止；
- 渲染入口 `generate_shot_video` 也读同一份记录，未闭合直接拒；
- 重写该镜且不再声明"位移仅限" ⇒ 自动 `resolved(blocking-rewritten-without-movement)`（有依据地解除）。

只拦受影响镜：其他镜照常生成提示词，不冻结整章。

### 12.4 任务 D：findings 结构化 + 有限局部修复

新增 `lib/agent/audit-repair.js`：

- **指纹**只由「章节 + code + 镜号集合 + severity」决定，**不含 description** ——
  否则模型换个说法就变成"新问题"，无进展检测永远失效；
- 登记进 `jobs.checkpoint.findings`：`status`（open/resolved/unresolved_stopped）+ `attemptCount`，重启不清零；
- `bumpAttempts` 在真正发起修复时累加；`markStopped` 写停止原因。

修复循环（`chapter-pipeline`，默认 2 轮，`project.repairMaxRounds` 可调）：

1. 只取 blocking findings 的镜号 ± 1 邻镜，构造 `storyboard_repair` 快照（专项子任务，`manual: true`，不进默认顺序）；
2. 独立 sessionId 调模型（H3/Seedance 各用自身分镜规则，`stageOfTask('storyboard_repair')='storyboard'`）；
3. **重新审计**（新会话）→ 重新解析 → 重新登记；
4. `blocking 数 < 上轮` 才算有进展；数量不变即判定无进展并立即停止（不跑第二轮）；
5. 仍不通过 ⇒ `needs_repair` Gate，detail 列出每条 finding 的镜号、期望修法与已修次数。

### 12.5 测试（新增 19 条）

| 文件 | 条数 | 覆盖 |
|---|---|---|
| `d02-65-r2-actions.test.mjs` | 7 | 落库+读回、枚举非法回滚、角色不属于本镜、超时长、台词切片告警、纯对白不强迫、局部更新不清空 |
| `d02-65-r2-displacement.test.mjs` | 6 | checkpoint 记录、只拦受影响镜、违反后停止、跨重跑仍在、重写自动解除、渲染入口拦截 |
| `d02-65-r2-audit-repair.test.mjs` | 6 | 指纹稳定+登记、修复只拿 ±1 邻镜且独立会话、修好解除、无进展出 Gate、次数不清零、解析失败不盲修 |
| `d02-65-p1-state-card.test.mjs` | +1（C9） | 上一镜 scene_key 为空不得继承；C8 改为硬边界断言 |

样本适配（非放宽断言）：`agent-subtask-registry` 期望 10 个定义 / 9 个可执行（`storyboard_repair` 为 manual），
`agent-skill-gate` 的 stage 期望表补 `storyboard_repair: storyboard`。

### 12.6 本批仍未闭合

| 项 | 状态 |
|---|---|
| 位移限制的**权威落点** | 仍需 schema 决策；本轮只把它变成"可执行阻断" |
| 多镜分段（合并段）的端到端投影 | 逻辑已有（`formatBlockingStatementWithChanges`），生成段合并入口在导演工作台，未做 E2E |
| `shot_actions` 的 `path_json` 由模型填写 | 目前可选字段，未强制；动作路径仍可由求解阶段补 |

---

## 十三、真实运行暴露的三个生产问题（本轮已修）

代码写完不等于能跑。本轮按任务书要求启动真实程序、建真实项目、跑真实模型，抓到三处**只在真实链路里才会出现**的问题：

### 13.1 Seedance 线分镜写不进去（必读清单两处不一致）

`tools.js` 的分镜硬门禁里**另抄了一份** Seedance 必读清单（含 `spatial-reference-system-V3.md`、
`camera-transitions-6types.md`），而 `agent-subtasks.SD_STORYBOARD_REFS` 注入的是
`model-adapters.md` + `prompt-feeding-checklist.md`。结果：编排器注入 A、门禁要求 B ⇒
Seedance 的 `storyboard_beat` 永远被拒（实测直接抛「分镜规则未加载」）。

**修法**：门禁改为从 `agent-subtasks` 取同一份清单（动态 import 规避 tools ↔ agent-subtasks 的静态循环），
一份来源，两处使用。H3 保持不变（本来就是同一份 8 个文件）。

### 13.2 审计模型一提 Gate，有限修复就永远不执行

审计提示词原来写着「发现 blocking 用 request_gate(kind=needs_repair) 上报」。真实模型照做 →
`GatePauseSignal` 直接中断 → `parseAuditFindings` 根本没跑 → **修复循环一次都没执行**
（实测 job `2e1bb47a`：模型给出了 3 条高质量阻断结论，但 `findings` 是空的）。

**修法**：审计只输出 findings JSON，是否修复/暂停由服务端判定；
`waiting_input` 才允许模型自己提。

### 13.3 暂停后 Job 仍显示「运行中」

`pauseWith()` 只返回结果、没改 Job 状态，界面把等待态当在跑：
用户看不到 Gate 面板、也等不到它结束（截图里两个「运行中」卡片就是这么来的）。

**修法**：暂停与「修复失败停在 Gate」两条路径都同步写 `jobs.status = gate.kind` + `phase='等待处理/等待修复'`。

### 13.4 真实调用结果（不是 stub）

job `2e1bb47a`，deepseek-ai/DeepSeek-V4.1-Flash，639 秒，读到 blockings/actions/time_slices/beatBoundaries 后给出：

- 镜1：`0-2s` 推门 + locomotion ⇒ 人物穿过门洞（H29），且动作起点「门外」与 `position_abs=门内左侧` 冲突；
- 镜2：`blocking.hand_state=扶手` 与 `actions.end_state.hand=报纸折起` 同镜冲突，报纸未出现在任何资产/props；
- 镜3→镜4：`2-4s 回头看客厅` 未登记进 actions，且与 `facing=面向外`、`gaze_target` 空冲突，跨镜朝向跳变。

三条都是**结构化字段之间**的矛盾，不是"画面不好看"这类主观意见 —— 正是「让审计读结构化事实」想要的效果。

### 13.5 环境与启动（本机实测）

| 项 | 结果 |
|---|---|
| Node / npm | v22.22.2 / 10.9.7（项目未声明 engines） |
| 依赖 | 根 `node_modules` 269 包；studio 由根依赖提供 vite |
| 后端 | `PORT=4610 NEXT_DIST_DIR=.next-r2dev node server.js` → `/api/health` ok |
| 前端 | Vite 4710，HTTP 200 |
| Python 机检 | H3 两脚本 sha 匹配；Seedance `--self-test exit 0` |
| 首次启动失败 | 旧 `.next-studio-dev` 被沙箱 trash 垫片拦下（0x80070002）⇒ 换全新构建目录即正常（环境问题，非代码） |

证据：`docs/D02/evidence/D02-65-r2/`
（`env-check.txt` / `runtime-and-ui.txt` / `real-audit.json` / `skill-check-selftest.txt` / 4 张截图）。
