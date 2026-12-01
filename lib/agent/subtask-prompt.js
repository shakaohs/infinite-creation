// 子任务级 system prompt 构造（D02-59-R1 §4.1/§4.2，D02-62-R1 §3.5）
//
// 与旧 `buildSystemPrompt` 的根本差别：**不注入整条流水线的技能正文与技能目录**。
// 每个子任务只拿到：
//   ① 身份与铁律（短，与任务无关，逐字不变以便前缀缓存）
//   ② 本任务职责与边界（来自 agent-subtasks 的 prompt/forbid）
//   ③ 总控 Skill 正文（服务端按赛道定死，模型无权更换）
//   ④ 阶段 Skill 正文（H3 时与总控同一份，自动去重）
//   ⑤ 框架适配规则（H3=00-framework-adapter.md；Seedance 内嵌在总控正文）
//   ⑥ 本阶段必读 reference 全文（服务端读取，缺一份就拒绝开始）
//   ⑦ 本任务的输入快照（user 消息，不放这里）
//
// 三层的正文各带 `===== 仓库相对路径 =====` 来源标记，任何一句规则都能追到文件。
import { SUBTASKS } from './agent-subtasks.js';

const IDENTITY = [
  '你是「无限创作」的执行子任务 Agent。你这一次只负责一个明确的小任务，完成后立即停止，不要顺手做别的阶段的事。',
  '铁律：只做本任务职责内的事；做不到就如实报「做不到 + 原因」，不要编造已完成；不改写用户剧本；不猜空间关系并写进业务数据。',
  '你只有本任务允许的工具；调用范围外的工具会被服务端直接拒绝。技能文档里出现的 shell/python/脚本步骤一律不要执行。',
  '规则已经由服务端全文注入本提示词，你**不要**再试图用工具去读取同一份技能文件（也没有这个工具）。',
  '遇到必须由用户决定或必须补充的项目信息：调用 request_gate 提交，不要自己在对话里提问，也不要猜一个值写进数据。',
];

function section(title, docs) {
  if (!docs.length) return null;
  const body = docs.map((d) => '\n===== ' + d.path + ' =====\n' + d.text).join('\n');
  return title + body;
}

/**
 * @param {{taskType:string, pkg?:object, injected?:Array<{ref:string, text:string}>, meta?:object}} p
 * @returns {string}
 */
export function buildSubtaskSystemPrompt({ taskType, pkg = null, injected = [], meta = {} } = {}) {
  const def = SUBTASKS.find((s) => s.taskType === taskType);
  if (!def) throw new Error('未知子任务：' + taskType);
  const parts = [];
  parts.push(...IDENTITY);
  parts.push('【本次任务】' + def.label + '（' + def.taskType + '）\n' + def.prompt);
  parts.push('【允许写入】' + (def.writes.length ? def.writes.join('、') : '无（只读任务）'));
  if (def.forbid && def.forbid.length) parts.push('【本任务禁止】' + def.forbid.join('、'));
  if (meta.videoModel) parts.push('【项目视频模型】' + meta.videoModel + '（时长与提示词规范按该模型执行）');
  if (meta.chapter) parts.push('【本次章节】' + meta.chapter);

  if (pkg) {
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
    return parts.join('\n\n');
  }

  // 兼容老调用：只有扁平的 injected 列表（ref 文本）
  if (injected.length) {
    parts.push('【本任务必读规则（已由服务端全文注入，直接执行，不要再去读取同一份文件）】');
    for (const f of injected) parts.push('\n===== ' + f.ref + ' =====\n' + f.text);
  }
  return parts.join('\n\n');
}

/** 任务级 user 输入：只给当前任务需要的数据，不带历史对话 */
export function buildSubtaskUserInput({ taskType, snapshot = {}, injectedRefs = [], decisions = [] } = {}) {
  const lines = [];
  lines.push('执行子任务：' + taskType);
  if (injectedRefs.length) lines.push('已注入规则文件：' + injectedRefs.join('、') + '（无需再读）');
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
