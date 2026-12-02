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
