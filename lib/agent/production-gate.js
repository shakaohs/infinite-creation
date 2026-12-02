// 生产 Gate 状态机（D02-62-R1 §4）
//
// 老李 Skill 里有大量「停下来问用户」的规则（G0 锁缺失、台词不许擅自删、机检不合格要改）。
// 自动流水线不能照原文停在自然语言提问上，也不能把这些规则删掉。做法：
//   · 模型只能通过 `request_gate` 工具提出 **结构化** 请求；
//   · 服务端校验类型与字段，写进 `jobs.checkpoint.gates`（复用现有 Job，不新增表）；
//   · 抛 `GatePauseSignal` 真正中断当前 Agent query，释放槽位，Job 进入 waiting_* 状态；
//   · 用户通过 Gate API 提交决定后才恢复，恢复时**新起 session**，只重跑被暂停的那个子任务。
//
// 状态语义（不要混）：
//   waiting_input         缺必须的数据 → 暂停等用户补
//   awaiting_confirmation 需要用户决定 → 暂停等批准/拒绝
//   needs_repair          机检不合格 → 先有限自动修复，超次数才交用户
//   warning               不阻塞 → 记录后继续
//   resolved / rejected   用户已处理
import crypto from 'node:crypto';
import { Jobs, logger } from '../core/index.js';

export const GATE_STATUS = Object.freeze({
  WAITING_INPUT: 'waiting_input',
  AWAITING_CONFIRMATION: 'awaiting_confirmation',
  NEEDS_REPAIR: 'needs_repair',
  WARNING: 'warning',
  RESOLVED: 'resolved',
  REJECTED: 'rejected',
});

/** 会真正中断流水线的状态（warning 不算） */
export const BLOCKING_STATUSES = Object.freeze([
  GATE_STATUS.WAITING_INPUT,
  GATE_STATUS.AWAITING_CONFIRMATION,
  GATE_STATUS.NEEDS_REPAIR,
]);

export const GATE_KINDS = Object.freeze([
  GATE_STATUS.WAITING_INPUT,
  GATE_STATUS.AWAITING_CONFIRMATION,
  GATE_STATUS.NEEDS_REPAIR,
  GATE_STATUS.WARNING,
]);

/** 每个子任务允许提出的 Gate 类型（服务端限制，模型不能自己发明） */
export const ALLOWED_KINDS_BY_TASK = Object.freeze({
  chapter_analysis: ['waiting_input', 'warning'],
  story_context: ['waiting_input', 'awaiting_confirmation', 'warning'],
  asset_design: ['waiting_input', 'awaiting_confirmation', 'warning'],
  scene_state: ['waiting_input', 'warning'],
  storyboard_plan: ['waiting_input', 'awaiting_confirmation', 'warning'],
  storyboard_beat: ['waiting_input', 'awaiting_confirmation', 'needs_repair', 'warning'],
  storyboard_audit: ['needs_repair', 'warning'],
  storyboard_repair: ['waiting_input', 'awaiting_confirmation', 'needs_repair', 'warning'],
  video_prompt: ['waiting_input', 'needs_repair', 'warning'],
  music_plan: ['waiting_input', 'awaiting_confirmation', 'warning'],
});

/** 控制流信号：不是"失败"，是"暂停等用户"。 */
export class GatePauseSignal extends Error {
  constructor(gate) {
    super('流水线暂停（' + gate.kind + '）：' + gate.reason);
    this.name = 'GatePauseSignal';
    this.code = 'AGENT_GATE_PAUSE';
    this.gate = gate;
  }
}

function gateError(code, message, detail) {
  const e = new Error(message);
  e.code = code;
  e.detail = detail || {};
  return e;
}

const sha = (s) => crypto.createHash('sha256').update(String(s || '')).digest('hex');

function readCheckpoint(jobId) {
  try {
    const cp = Jobs.get(jobId)?.checkpoint;
    return cp && typeof cp === 'object' ? cp : {};
  } catch {
    return {};
  }
}

/** 稳定 gateId：同一 (job, task, kind, reason, hash) 反复提交得到同一个 id（防重复建 gate） */
export function gateIdFor({ jobId, taskType, taskId, kind, reason, checkpointHash }) {
  return 'gate_' + sha([jobId, taskType, taskId, kind, reason, checkpointHash].join('|')).slice(0, 20);
}

/**
 * 校验并规范化一个 Gate 请求。任何越权/缺字段都抛 —— 不做"尽量容忍"。
 */
export function normalizeGateRequest({
  jobId, projectId, chapter, taskType, taskId, sessionId, skill,
  kind, reason, requiredDecision, affectedShotNos, checkpointHash, inputHash, detail,
}) {
  const k = String(kind || '');
  if (!GATE_KINDS.includes(k)) {
    throw gateError('GATE_KIND_INVALID', '不支持的 Gate 类型：' + kind + '（只允许 ' + GATE_KINDS.join(' / ') + '）', { kind });
  }
  const allowed = ALLOWED_KINDS_BY_TASK[taskType];
  if (!allowed) {
    throw gateError('GATE_TASK_UNKNOWN', '未知子任务不能发起 Gate：' + taskType, { taskType });
  }
  if (!allowed.includes(k)) {
    throw gateError('GATE_KIND_NOT_ALLOWED',
      '「' + taskType + '」不能发起 ' + k + '（允许：' + allowed.join(' / ') + '）', { taskType, kind, allowed });
  }
  const why = String(reason || '').trim();
  if (why.length < 4) {
    throw gateError('GATE_REASON_REQUIRED', 'Gate 必须写清原因（至少 4 个字），否则用户无从判断', { reason });
  }

  let decision = null;
  if (k === GATE_STATUS.AWAITING_CONFIRMATION) {
    const opts = Array.isArray(requiredDecision?.options)
      ? requiredDecision.options.map((x) => String(x || '').trim()).filter(Boolean)
      : [];
    if (opts.length < 2) {
      throw gateError('GATE_OPTIONS_REQUIRED',
        'awaiting_confirmation 必须给出至少两个可选方案（用户要能选"不批准"）', { options: opts });
    }
    decision = { type: 'choice', options: opts, multi: !!requiredDecision?.multi };
  } else if (k === GATE_STATUS.WAITING_INPUT) {
    const fields = Array.isArray(requiredDecision?.fields)
      ? requiredDecision.fields.filter((f) => f && f.field).map((f) => ({
        field: String(f.field), why: String(f.why || ''), skill: String(f.skill || ''), format: String(f.format || ''),
      }))
      : [];
    if (!fields.length) {
      throw gateError('GATE_FIELDS_REQUIRED',
        'waiting_input 必须列出缺什么（field/why/skill），否则用户不知道该补什么', {});
    }
    decision = { type: 'input', fields };
  } else {
    decision = requiredDecision && typeof requiredDecision === 'object' ? { ...requiredDecision } : {};
  }

  const now = Date.now();
  return {
    gateId: gateIdFor({ jobId, taskType, taskId, kind: k, reason: why, checkpointHash }),
    projectId: String(projectId || ''),
    jobId: String(jobId || ''),
    chapter: String(chapter || ''),
    taskType: String(taskType || ''),
    taskId: String(taskId || ''),
    sessionId: String(sessionId || ''),
    skill: String(skill || ''),
    kind: k,
    status: k,
    reason: why,
    detail: detail ? String(detail).slice(0, 2000) : '',
    requiredDecision: decision,
    affectedShotNos: Array.isArray(affectedShotNos) ? affectedShotNos.map(Number).filter((n) => Number.isFinite(n)) : [],
    checkpointHash: String(checkpointHash || ''),
    inputHash: String(inputHash || ''),
    createdAt: now,
    resolvedAt: null,
    decision: null,
  };
}

/**
 * 写 Gate（安全合并：只动 gates 这一格，其他 checkpoint 字段原样保留）。
 * 同一个 gateId 重复写不会产生第二条记录。
 */
export function saveGate(jobId, gate) {
  const cp = readCheckpoint(jobId);
  const gates = cp.gates && typeof cp.gates === 'object' ? { ...cp.gates } : {};
  const prev = gates[gate.gateId];
  // 已 resolved/rejected 的 gate 不允许被后来的重复请求覆盖回等待态
  if (prev && (prev.status === GATE_STATUS.RESOLVED || prev.status === GATE_STATUS.REJECTED)) return prev;
  gates[gate.gateId] = { ...prev, ...gate };
  try {
    Jobs.update(jobId, { checkpoint: { ...cp, gates } });
  } catch (e) {
    logger.warn('gate 写入失败：' + e.message, { jobId, gateId: gate.gateId });
    throw gateError('GATE_PERSIST_FAILED', 'Gate 无法持久化，不能进入等待状态：' + e.message, { jobId });
  }
  return gates[gate.gateId];
}

export function listGates(jobId) {
  const gates = readCheckpoint(jobId).gates;
  if (!gates || typeof gates !== 'object') return [];
  return Object.values(gates).sort((a, b) => Number(a.createdAt || 0) - Number(b.createdAt || 0));
}

export function getGate(jobId, gateId) {
  return listGates(jobId).find((g) => g.gateId === gateId) || null;
}

export function pendingGates(jobId) {
  return listGates(jobId).filter((g) => BLOCKING_STATUSES.includes(g.status));
}

/** 某任务是否正卡在一个未处理的 Gate 上 */
export function blockingGateOfTask(jobId, taskType, taskId = '') {
  return pendingGates(jobId).find((g) => g.taskType === taskType && (!taskId || g.taskId === taskId)) || null;
}

/** 恢复时给模型看的东西：已处理的 Gate 决定 */
export function decisionsFor(jobId, taskType, taskId = '') {
  return listGates(jobId)
    .filter((g) => g.taskType === taskType && (!taskId || g.taskId === taskId)
      && (g.status === GATE_STATUS.RESOLVED || g.status === GATE_STATUS.REJECTED))
    .map((g) => ({ gateId: g.gateId, kind: g.kind, decision: g.decision, reason: g.reason, rejected: g.status === GATE_STATUS.REJECTED }));
}

/**
 * 提交用户决定。校验：gate 存在、仍处于等待、decision 合法、checkpointHash 未被输入变化顶掉。
 *
 * @param {{jobId:string, gateId:string, decision:any, checkpointHash?:string, by?:string}} p
 */
export function decideGate({ jobId, gateId, decision, checkpointHash = '', by = 'user' }) {
  const cp = readCheckpoint(jobId);
  const gates = cp.gates && typeof cp.gates === 'object' ? { ...cp.gates } : {};
  const gate = gates[gateId];
  if (!gate) throw gateError('GATE_NOT_FOUND', 'Gate 不存在：' + gateId, { jobId, gateId });
  if (!BLOCKING_STATUSES.includes(gate.status)) {
    // 幂等：重复提交同一决定不报错、不重复执行
    throw gateError('GATE_NOT_PENDING', '该 Gate 已处理（当前状态 ' + gate.status + '），不会重复执行', { gateId, status: gate.status });
  }
  if (checkpointHash && gate.checkpointHash && checkpointHash !== gate.checkpointHash) {
    throw gateError('GATE_STALE',
      '输入已经变化，这个 Gate 的决定不能再套用（请重新跑该子任务生成新的 Gate）', { gate });
  }
  // 校验决定
  let normalized = decision;
  let rejected = false;
  if (gate.kind === GATE_STATUS.AWAITING_CONFIRMATION) {
    const opts = gate.requiredDecision?.options || [];
    if (decision && decision.rejected === true) {
      rejected = true;
      normalized = { rejected: true, reason: String(decision.reason || '') };
    } else {
      const choice = String(decision?.choice ?? decision?.option ?? '').trim();
      if (!opts.includes(choice)) {
        throw gateError('GATE_DECISION_INVALID', '必须从给定选项里选一个：' + opts.join(' / '), { options: opts, got: choice });
      }
      normalized = { choice, by: String(by) };
    }
  } else if (gate.kind === GATE_STATUS.WAITING_INPUT) {
    const values = decision && typeof decision === 'object' ? decision : {};
    const given = Object.keys(values).filter((k) => values[k] != null && String(values[k]).trim() !== '');
    if (!given.length && !rejected) {
      throw gateError('GATE_DECISION_EMPTY', 'waiting_input 必须提交至少一个字段值', { fields: gate.requiredDecision?.fields || [] });
    }
    normalized = { values, given, by: String(by) };
  } else {
    normalized = { ...(decision || {}), by: String(by) };
  }

  const next = {
    ...gate,
    status: rejected ? GATE_STATUS.REJECTED : GATE_STATUS.RESOLVED,
    decision: normalized,
    resolvedAt: Date.now(),
  };
  gates[gateId] = next;
  Jobs.update(jobId, { checkpoint: { ...cp, gates } });
  logger.info('gate 决定：' + gateId + ' → ' + next.status, { jobId, gateId, kind: gate.kind });
  return next;
}

/**
 * 输入变化时把该任务的等待 Gate 标为过期（不能拿旧决定套新输入）。
 * 不删记录，只改状态，便于追溯。
 */
export function invalidateGatesOfTask(jobId, taskType, reason = 'input-changed') {
  const cp = readCheckpoint(jobId);
  const gates = cp.gates && typeof cp.gates === 'object' ? { ...cp.gates } : {};
  let touched = 0;
  for (const [id, g] of Object.entries(gates)) {
    if (g.taskType === taskType && BLOCKING_STATUSES.includes(g.status)) {
      gates[id] = { ...g, status: 'stale', staleReason: reason, resolvedAt: Date.now() };
      touched += 1;
    }
  }
  if (touched) Jobs.update(jobId, { checkpoint: { ...cp, gates } });
  return touched;
}

/** 给 UI/API 的摘要 */
export function gateSummary(jobId) {
  const all = listGates(jobId);
  const pending = all.filter((g) => BLOCKING_STATUSES.includes(g.status));
  return {
    total: all.length,
    pending: pending.length,
    blocking: pending.length > 0,
    statuses: pending.map((g) => g.status),
    gates: all,
  };
}
