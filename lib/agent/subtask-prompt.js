// 子任务级 system prompt 构造（D02-59-R1 §4.1/§4.2）
//
// 与旧 `buildSystemPrompt` 的根本差别：**不注入整条流水线的技能正文与技能目录**。
// 每个子任务只拿到：
//   ① 身份与铁律（短，与任务无关，逐字不变以便前缀缓存）
//   ② 本任务职责与边界（来自 agent-subtasks 的 prompt/forbid）
//   ③ 本任务必须遵守的规则全文（由服务端真实读取并注入，记入 injectedRefs）
//   ④ 本任务的输入快照（user 消息，不放这里）
//
// 这样做的直接后果（也是验收点）：一个对话里不再叠加「写剧本+建资产+拆分镜+写提示词」四套规则。
import { SUBTASKS } from './agent-subtasks.js';

const IDENTITY = [
  '你是「无限创作」的执行子任务 Agent。你这一次只负责一个明确的小任务，完成后立即停止，不要顺手做别的阶段的事。',
  '铁律：只做本任务职责内的事；做不到就如实报「做不到 + 原因」，不要编造已完成；不改写用户剧本；不猜空间关系并写进业务数据。',
  '你只有本任务允许的工具；调用范围外的工具会被服务端直接拒绝。技能文档里出现的 shell/python/脚本步骤一律不要执行。',
];

/**
 * @param {{taskType:string, injected?:Array<{ref:string, text:string}>, meta?:object}} p
 * @returns {string}
 */
export function buildSubtaskSystemPrompt({ taskType, injected = [], meta = {} } = {}) {
  const def = SUBTASKS.find((s) => s.taskType === taskType);
  if (!def) throw new Error('未知子任务：' + taskType);
  const parts = [];
  parts.push(...IDENTITY);
  parts.push('【本次任务】' + def.label + '（' + def.taskType + '）\n' + def.prompt);
  parts.push('【允许写入】' + (def.writes.length ? def.writes.join('、') : '无（只读任务）'));
  if (def.forbid && def.forbid.length) parts.push('【本任务禁止】' + def.forbid.join('、'));
  if (meta.videoModel) parts.push('【项目视频模型】' + meta.videoModel + '（时长与提示词规范按该模型执行）');
  if (meta.chapter) parts.push('【本次章节】' + meta.chapter);

  // 服务端真实注入的规则全文。每份都带来源标记，便于日志与门禁核对。
  if (injected.length) {
    parts.push('【本任务必读规则（已由服务端全文注入，直接执行，不要再去读取同一份文件）】');
    for (const f of injected) {
      parts.push('\n===== ' + f.ref + ' =====\n' + f.text);
    }
  }
  return parts.join('\n\n');
}

/** 任务级 user 输入：只给当前任务需要的数据，不带历史对话 */
export function buildSubtaskUserInput({ taskType, snapshot = {}, injectedRefs = [] } = {}) {
  const lines = [];
  lines.push('执行子任务：' + taskType);
  if (injectedRefs.length) lines.push('已注入规则文件：' + injectedRefs.join('、') + '（无需再读）');
  lines.push('输入快照（JSON，只含本任务所需数据）：');
  lines.push(JSON.stringify(snapshot, null, 2));
  lines.push('完成后直接给出结论并停止；不要开始下一个阶段。');
  return lines.join('\n');
}
