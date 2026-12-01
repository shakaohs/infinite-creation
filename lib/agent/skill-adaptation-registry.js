// Skill 规则 → 后端执行的适配注册表（D02-62-R1 §6）
//
// 存在的意义：老李 Skill 里大量规则是「停下来问人」「跑个 python 脚本」「机检不过就重写」。
// 自动流水线必须逐条说明**这条规则在本工程里到底由谁执行**，否则就会变成
// 「文档说已覆盖、代码里没人做」——那比不写更糟。
//
// status 只允许三个值，且必须是真的：
//   implemented  有函数、有测试、生产路径会走到
//   partial      有部分实现（写明缺哪一半）
//   unsupported  本轮明确没做（写明替代做法或为什么不适用）
export const ADAPTATION_STATUS = Object.freeze({
  IMPLEMENTED: 'implemented',
  PARTIAL: 'partial',
  UNSUPPORTED: 'unsupported',
});

export const EXECUTION_TYPES = Object.freeze([
  'prompt', 'gate', 'validator', 'database_mapping', 'warning', 'unsupported',
]);

export const SKILL_ADAPTATIONS = Object.freeze([
  // ── H3：框架适配与交互门 ────────────────────────────────────────────────
  {
    skillPath: 'skills/forest-laoli-h3/references/00-framework-adapter.md',
    ruleId: 'H3-G0-LOCK',
    ruleHeading: 'G0 六项锁必须来自项目锁卡，不再向用户重复询问已确定项',
    stage: 'storyboard',
    executionType: 'gate',
    implementation: 'skill-package 注入 00-framework-adapter.md；chapter-pipeline.snapshotFor 把 locks 放进节拍快照；缺锁时模型只能 request_gate(waiting_input)',
    status: 'implemented',
    failureMode: 'waiting_input 暂停，Job 落等待态、释放槽位，用户补齐后 resumePausedJob 从断点继续',
  },
  {
    skillPath: 'skills/forest-laoli-h3/references/00-framework-adapter.md',
    ruleId: 'H3-NO-EXTERNAL-PY',
    ruleHeading: '不执行 Skill 文档里的外部 python / shell 脚本',
    stage: 'all',
    executionType: 'unsupported',
    implementation: 'identity 铁律禁止执行脚本；工具白名单里没有任何 shell/python 工具；DISALLOWED_TOOLS 拦截运行时工具',
    status: 'partial',
    failureMode: '等价的后端验证器只实现了一部分（语速、锁档覆盖、连续性审计），其余脚本步骤标记 unsupported，不改用 shell 顶替',
  },
  {
    skillPath: 'skills/forest-laoli-h3/references/dialogue-density.md',
    ruleId: 'H3-DIALOGUE-KEEP',
    ruleHeading: '台词不允许擅自删除，需要精简必须经用户批准',
    stage: 'storyboard',
    executionType: 'gate',
    implementation: 'storyboard_beat 允许 awaiting_confirmation；未获批准前工具层拒绝改写台词（set_storyboard 的台词语速/长度校验 + 模型只被允许提交建议）',
    status: 'partial',
    failureMode: 'awaiting_confirmation 暂停，options 里必须含"保留全部台词"；用户拒绝即按保留处理',
  },
  {
    skillPath: 'skills/forest-laoli-h3/references/h3-constraints-qc.md',
    ruleId: 'H3-SPEECH-RATE',
    ruleHeading: '台词/旁白与镜头时长必须匹配（中文≤3.5字/秒，英文≤3.8词/秒）',
    stage: 'storyboard',
    executionType: 'validator',
    implementation: 'lib/agent/tools.js hSetStoryboard / hUpdateShot 对 dialogue 与 narration 分别校验；chapter-pipeline.verifyChapter.speechRateIntegrity 全章复核',
    status: 'implemented',
    failureMode: '超速直接拒绝写入并回传 idx/field/字数/上限；全章校验把它单列一维，不与镜号检查混算',
  },
  {
    skillPath: 'skills/forest-laoli-h3/references/pipeline.md',
    ruleId: 'H3-REQUIRED-REFS',
    ruleHeading: '分镜阶段必须完整读取八份必读规则',
    stage: 'storyboard',
    executionType: 'validator',
    implementation: 'skill-package.loadSkillPackage 真实读文件并记录 sha256/chars；tools.js set_storyboard 门禁认 ctx.injectedRefs；缺文件抛 SUBTASK_REFS_MISSING/SKILL_ROUTE_REF_MISSING',
    status: 'implemented',
    failureMode: '缺任何一份 → 该子任务不启动模型（fail-closed），不会用摘要或文件名顶替',
  },
  {
    skillPath: 'skills/forest-laoli-h3/references/spatial-anchor-and-hold.md',
    ruleId: 'H3-CONTINUITY-AUDIT',
    ruleHeading: '跨镜空间/动作连续性必须单独复核，写库成功不等于合格',
    stage: 'audit',
    executionType: 'gate',
    implementation: 'storyboard_audit 子任务（独立 session，只读工具）+ chapter-pipeline.parseAuditFindings 结构化解析；blocking 直接阻断 video_prompt',
    status: 'implemented',
    failureMode: '解析不出 findings 按未通过处理（不认自然语言 PASS），返回 needs_repair',
  },
  // ── Seedance：总控框架与分层 Skill ──────────────────────────────────────
  {
    skillPath: 'skills/short-drama-director/SKILL.md',
    ruleId: 'SD-PROJECT-LOCK',
    ruleHeading: '模型/画幅/段缝等由项目锁决定，不重复询问用户',
    stage: 'all',
    executionType: 'prompt',
    implementation: 'skill-package 把总控 SKILL.md 正文注入每个 Seedance 子任务；项目锁字段随快照下发；缺口走 waiting_input',
    status: 'implemented',
    failureMode: 'waiting_input 暂停并列缺哪个字段、谁要求的、可接受格式',
  },
  {
    skillPath: 'skills/short-drama-director/references/model-adapters.md',
    ruleId: 'SD-MODEL-ADAPTER-SPLIT',
    ruleHeading: 'Seedance 七段式与 H3 六段式/三字段不得混用',
    stage: 'feed',
    executionType: 'validator',
    implementation: 'skill-router.STAGE_SKILLS 按赛道分表；skill-package 按 track 选 reference；agent-subtasks.requiredRefsFor 分档',
    status: 'implemented',
    failureMode: '未知/空 video_model 抛 SKILL_ROUTE_MODEL_REQUIRED/UNKNOWN_MODEL，不默认成任何一方',
  },
  {
    skillPath: 'skills/sd-feed-engine/SKILL.md',
    ruleId: 'SD-FEED-GATE',
    ruleHeading: '投喂前必须过投喂检查清单',
    stage: 'feed',
    executionType: 'validator',
    implementation: 'video_prompt 子任务注入 sd-feed-engine 正文 + model-adapters.md + prompt-feeding-checklist.md；机检不合格走 needs_repair',
    status: 'partial',
    failureMode: 'needs_repair 超过 2 次升级为 awaiting_confirmation，不会无限自转',
  },
  {
    skillPath: 'skills/sd-storyboard-engine/SKILL.md',
    ruleId: 'SD-STORYBOARD-LAYER',
    ruleHeading: '分镜层用 sd-storyboard-engine，不得混入其他分镜 Skill',
    stage: 'storyboard',
    executionType: 'validator',
    implementation: 'skill-router.STAGE_SKILLS.seedance.storyboard 固定；requiredRefsFor 用 short-drama-director 的六份必读（按技能全路径判定，同名文件不跨技能互认）',
    status: 'implemented',
    failureMode: 'reference 缺失抛 SKILL_ROUTE_REF_MISSING（不再自动找替代技能）',
  },
  {
    skillPath: 'skills/sd-combat-engine/SKILL.md',
    ruleId: 'SD-COMBAT-CONDITIONAL',
    ruleHeading: '打戏 Skill 只在剧情确属该类型时叠加',
    stage: 'storyboard',
    executionType: 'validator',
    implementation: 'skill-router.COMBAT_ENGINES + resolveSkillBundle(combatKind)；未知类型抛 SKILL_ROUTE_UNKNOWN_COMBAT',
    status: 'partial',
    failureMode: '本轮 combatKind 由调用方显式传入；尚未自动从剧本判定戏种（不猜）',
  },
  // ── 通用：Skill 权限与交互 ──────────────────────────────────────────────
  {
    skillPath: 'skills/*/SKILL.md',
    ruleId: 'GEN-NO-FREE-SKILL',
    ruleHeading: '模型不得自行加载任意 Skill（禁止全局/外部/其他项目技能）',
    stage: 'all',
    executionType: 'validator',
    implementation: 'agent-subtasks.BASE_TOOLS 去掉 skill/skill_reference；skill-router 只从仓库 skills/ 读；越界抛 SKILL_ROUTE_OUTSIDE_REPO',
    status: 'implemented',
    failureMode: '调用不在白名单的工具被注册层直接拒绝',
  },
  {
    skillPath: 'skills/*/SKILL.md',
    ruleId: 'GEN-USER-CONFIRM',
    ruleHeading: '需要用户授权的修改必须等明确批准',
    stage: 'all',
    executionType: 'gate',
    implementation: 'request_gate(awaiting_confirmation) + production-gate.decideGate（只有 Gate API 能把状态改成 resolved）',
    status: 'implemented',
    failureMode: '未批准前流水线暂停；用户 rejected 不会被当成批准',
  },
  {
    skillPath: 'skills/*/SKILL.md',
    ruleId: 'GEN-UNKNOWN-NOT-GUESSED',
    ruleHeading: '站位/动作/空间未知就标未知，不许自动补造',
    stage: 'storyboard',
    executionType: 'prompt',
    implementation: 'subtask-prompt identity 铁律 + 各任务 forbid 清单；chapter-pipeline.snapshotFor 只下发库里已有数据',
    status: 'implemented',
    failureMode: '模型若编造，连续性审计与场景基线校验会以 blocking 拦下',
  },
  {
    skillPath: 'skills/*/SKILL.md',
    ruleId: 'GEN-AESTHETIC-SUGGESTION',
    ruleHeading: '审美优化建议不阻塞交付',
    stage: 'all',
    executionType: 'warning',
    implementation: 'request_gate(warning) 落库后立即继续；Gate 列表单独展示，不当成等待',
    status: 'implemented',
    failureMode: 'warning 不出现在 pendingGates，不会卡住流水线',
  },
]);

/** 只按真实状态汇总，不把 unsupported 算成已覆盖 */
export function adaptationSummary() {
  const by = { implemented: 0, partial: 0, unsupported: 0 };
  for (const r of SKILL_ADAPTATIONS) by[r.status] = (by[r.status] || 0) + 1;
  return { total: SKILL_ADAPTATIONS.length, ...by };
}

/** 启动即校验：executionType / status 只能是枚举值，防止写错口径 */
const BAD = SKILL_ADAPTATIONS.filter(
  (r) => !EXECUTION_TYPES.includes(r.executionType) || !Object.values(ADAPTATION_STATUS).includes(r.status),
);
if (BAD.length) {
  throw new Error('skill-adaptation-registry：非法 executionType/status：' + BAD.map((r) => r.ruleId).join(', '));
}
