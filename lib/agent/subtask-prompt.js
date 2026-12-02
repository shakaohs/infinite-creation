// 子任务级 system prompt 构造（D02-59 §4.1；D02-62 §3.5；本轮按"质量优先"重排顺序）
//
// 段落顺序的唯一原则：**稳定的在前，动态的在后**。
//   A 身份与铁律（全任务一致）
//   B 规则全量注入（总控正文 → 阶段正文 → 条件正文 → 框架适配 → 本阶段必读 reference）
//   C 本任务定义（label / 职责 / 允许写入 / 禁止）
//   D 本次动态信息（视频模型 / 章节 / 用户决定）
//
// 为什么这样排：`storyboard_plan` 与 `storyboard_beat` 同属 storyboard 阶段、注入的规则完全一致，
// 把规则块放在任务定义之前，两者就共享一段 ~8 万字符的**完全相同的**前缀，前缀缓存能直接命中；
// 而任务定义/章节名/模型名这些每次都变的东西被挤到最后，改它们不会把整段规则前缀打碎。
//
// **本轮不删任何规则**：B 段仍然是全文注入，一份不少。要精简必须先过阶段二的质量对照（见
// docs/D02/D02-63-质量优先的上下文优化规程.md），且保留完整版兜底。
import { SUBTASKS } from './agent-subtasks.js';

const IDENTITY = [
  '你是「无限创作」的执行子任务 Agent。你这一次只负责一个明确的小任务，完成后立即停止，不要顺手做别的阶段的事。',
  '铁律：只做本任务职责内的事；做不到就如实报「做不到 + 原因」，不要编造已完成；不改写用户剧本；不猜空间关系并写进业务数据。',
  '你只有本任务允许的工具；调用范围外的工具会被服务端直接拒绝。技能文档里出现的 shell/python/脚本步骤一律不要执行。',
  '规则已经由服务端全文注入本提示词，你**不要**再试图用工具去读取同一份技能文件（也没有这个工具）。',
  '遇到必须由用户决定或必须补充的项目信息：调用 request_gate 提交，不要自己在对话里提问，也不要猜一个值写进数据。',
  // 稳定的一句"任务在最后"，让规则块能保持前缀一致，同时不丢方向感
  '本次要做的具体任务、允许写入范围与输入快照都排在规则之后，先按下面注入的规则方法执行。',
];

function section(title, docs) {
  if (!docs.length) return null;
  const body = docs.map((d) => '\n===== ' + d.path + ' =====\n' + d.text).join('\n');
  return title + body;
}

// 稳定块缓存：key 里带齐影响正文的全部要素（taskType + 赛道 + 实际注入的文件清单与哈希）。
// 命中时返回**同一个字符串**，既是性能优化，也保证多次调用字节级一致（缓存前缀才可能命中）。
const stableCache = new Map();

function cacheKey(taskType, pkg) {
  return taskType + '|' + pkg.track + '|' + pkg.controllerSkill + '|' + pkg.stageSkill + '|'
    + pkg.conditionalSkills.join(',') + '|'
    + pkg.skillFiles.map((f) => f + '#' + (pkg.skillVersion[f] || '')).join(',');
}

/** A + B：身份 + 全量规则。同 taskType/赛道下恒定。 */
function buildStable({ taskType, pkg, injected }) {
  // 保持字节完全不变：原实现是 `[...IDENTITY, ...规则段].join('\n\n')`，
  // 这里等价拆成「身份块 + 一个规则块」再以两级分隔拼接（D02-64 只为能单独度量规则正文）。
  const rules = buildRuleText({ taskType, pkg, injected });
  const head = IDENTITY.join('\n\n');
  return rules ? head + '\n\n' + rules : head;
}

/**
 * 仅 B 段：规则全量正文（总控 → 阶段 → 条件 → 框架适配 → 必读 reference）。
 * 与 buildStable 共用同一段逻辑，只为让上下文账本能**单独**度量"规则占了多少"。
 * 若这里与 buildStable 不一致，D02-63 的前缀测试会直接红。
 */
export function buildRuleText({ taskType, pkg, injected }) {
  const parts = [];

  if (pkg) {
    const key = cacheKey(taskType, pkg);
    if (stableCache.has(key)) return stableCache.get(key);

    parts.push('【本任务使用的 Skill（服务端按赛道固定，不可更换）】'
      + '总控=' + pkg.controllerSkill + '；阶段=' + pkg.stageSkill
      + (pkg.conditionalSkills.length ? '；条件叠加=' + pkg.conditionalSkills.join('/') : '')
      + (pkg.stage ? '；阶段=' + pkg.stage : ''));

    const ctrl = pkg.skillDocuments.filter((d) => d.kind === 'controller');
    const stageDoc = pkg.skillDocuments.filter((d) => d.kind === 'stage');
    const cond = pkg.skillDocuments.filter((d) => d.kind === 'conditional');
    const s1 = section('【总控 Skill 正文（已全文注入，直接按其方法执行）】', ctrl);
    if (s1) parts.push(s1);
    const s2 = section('【阶段 Skill 正文（本阶段职责与方法）】', stageDoc);
    if (s2) parts.push(s2);
    const s3 = section('【条件叠加 Skill 正文（仅本任务确实需要的部分）】', cond);
    if (s3) parts.push(s3);

    if (pkg.frameworkAdapter && !pkg.frameworkAdapter.fromController && !pkg.frameworkAdapter.deduped) {
      parts.push('【框架适配规则（把原 Skill 的交互门 / 机检 / 脚本步骤落到本工程）】'
        + '\n===== ' + pkg.frameworkAdapter.path + ' =====\n' + pkg.frameworkAdapter.text);
    } else if (pkg.frameworkAdapter && (pkg.frameworkAdapter.fromController || pkg.frameworkAdapter.deduped)) {
      parts.push('【框架适配规则】' + (pkg.frameworkAdapter.note || '已随总控正文/本阶段必读注入（' + pkg.frameworkAdapter.path + '）'));
    }

    if (pkg.referenceDocuments.length) {
      parts.push(section('【本阶段必读规则（服务端全文注入，直接执行，不要再去读取同一份文件）】', pkg.referenceDocuments));
    }
    const out = parts.join('\n\n');
    stableCache.set(key, out);
    return out;
  }

  // 兼容老调用：只有扁平的 injected 列表
  if (injected.length) {
    parts.push('【本任务必读规则（已由服务端全文注入，直接执行，不要再去读取同一份文件）】');
    for (const f of injected) parts.push('\n===== ' + f.ref + ' =====\n' + f.text);
  }
  return parts.join('\n\n');
}

/**
 * @param {{taskType:string, pkg?:object, injected?:Array<{ref:string, text:string}>, meta?:object}} p
 * @returns {string}
 */
export function buildSubtaskSystemPrompt({ taskType, pkg = null, injected = [], meta = {} } = {}) {
  const def = SUBTASKS.find((s) => s.taskType === taskType);
  if (!def) throw new Error('未知子任务：' + taskType);

  const parts = [buildStable({ taskType, pkg, injected })];

  // C 任务定义（同 taskType 恒定，但排在规则之后，不打断规则前缀）
  parts.push('【本次任务】' + def.label + '（' + def.taskType + '）\n' + def.prompt);
  parts.push('【允许写入】' + (def.writes.length ? def.writes.join('、') : '无（只读任务）'));
  if (def.forbid && def.forbid.length) parts.push('【本任务禁止】' + def.forbid.join('、'));

  // D 动态信息（每次可能变的东西放最后）
  if (meta.videoModel) parts.push('【项目视频模型】' + meta.videoModel + '（时长与提示词规范按该模型执行）');
  if (meta.chapter) parts.push('【本次章节】' + meta.chapter);

  return parts.join('\n\n');
}

/**
 * 任务级 user 输入：只给当前任务需要的数据，不带历史对话。
 *
 * 注意：**不再重复列出注入的规则路径**。规则正文与 `===== path =====` 来源标记都在 system prompt 里，
 * user 消息里再抄一遍只是重复 token（且每次都要重算），对创作没有增量信息 —— 这属于"无意义重复上下文"，
 * 删掉它不减少任何规则覆盖。注入清单本身仍由 metrics / 日志记录，可追溯。
 */
export function buildSubtaskUserInput({ taskType, snapshot = {}, decisions = [], injectedCount = 0 } = {}) {
  const lines = [];
  lines.push('执行子任务：' + taskType);
  if (injectedCount > 0) lines.push('本任务所需的 ' + injectedCount + ' 份规则已随系统提示全文提供（见其中 ===== 路径 ===== 分段），无需再读取。');
  if (decisions.length) {
    lines.push('【用户已对你上一次提出的 Gate 作出决定，必须按此执行，不要重新提问】');
    for (const d of decisions) {
      lines.push('- gate=' + d.gateId + ' kind=' + d.kind + ' 决定=' + JSON.stringify(d.decision)
        + (d.reason ? '；原因：' + d.reason : ''));
    }
  }
  lines.push('输入快照（JSON，只含本任务所需数据）：');
  lines.push(JSON.stringify(snapshot, null, 2));
  lines.push('完成后直接给出结论并停止；不要开始下一个阶段。');
  return lines.join('\n');
}

/** 仅测试用：清稳定块缓存 */
export function clearSubtaskPromptCache() {
  stableCache.clear();
}
