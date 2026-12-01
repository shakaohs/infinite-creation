// 中断/失败后自动续跑（D02-62 后续）
//
// 用户语义：「暂停或取消，不代表我要全量重跑」。
// 所以再次点「生成」时，先看有没有**同项目同章节、跑过章节编排器、还没跑完**的旧任务：
//   · 有 → 复用那个 Job 继续（已完成且 inputHash 未变的子任务整段跳过，只重跑被中断的那一格）
//   · 没有 → 正常新建
//
// 判定必须保守，宁可新建也不要"续跑错的任务"：
//   ① 只认带 `checkpoint.pipeline.subtasks` 且**至少一个子任务 done** 的 Job ——
//      旧单会话（含渲染的 create）没有这个结构，天然不会被续跑（它也没法续）。
//   ② subtask 的 taskType 必须都还在当前注册表里；代码改过（少/多了任务）就判为不可续，
//      否则会拿旧版本的任务表去跑新逻辑。
//   ③ 有未处理的 Gate 时**不新建任务**：那是"等你决定"，再开一个只会并行跑同一章。
//   ④ 「重新生成分镜」这类先清空再重拆的入口显式传 `resume: false`，不许续。
import { Jobs, getDb, logger } from '../core/index.js';
import { SUBTASKS } from './agent-subtasks.js';
import { pendingGates } from './production-gate.js';
import { resumePausedJob } from './job-resume.js';

/** 可以接着跑的状态（running/queued 不在此列：它们还在跑） */
export const RESUMABLE_STATUSES = Object.freeze([
  'cancelled', 'interrupted', 'failed',
  'waiting_input', 'awaiting_confirmation', 'needs_repair',
]);

const KNOWN_TASKS = new Set(SUBTASKS.map((s) => s.taskType));

/**
 * 取出一个 Job 的「可续流水线」信息；不可续返回 null。
 * @returns {{job:object, chapter:string, done:number, total:number, pending:number}|null}
 */
export function resumableInfo(job) {
  if (!job) return null;
  const cp = job.checkpoint && typeof job.checkpoint === 'object' ? job.checkpoint : {};
  const p = cp.pipeline && typeof cp.pipeline === 'object' ? cp.pipeline : null;
  const subtasks = p && p.subtasks && typeof p.subtasks === 'object' ? p.subtasks : null;
  if (!subtasks) return null;
  const keys = Object.keys(subtasks);
  if (!keys.length) return null;
  // 代码换代后旧任务表可能对不上：认不出来就别续，宁可新建
  if (keys.some((k) => !KNOWN_TASKS.has(k))) return null;
  const done = keys.filter((k) => subtasks[k] && subtasks[k].status === 'done').length;
  if (!done) return null;   // 一个都没完成时，续跑与新建等价，走新建（历史更干净）
  return {
    job,
    chapter: String(cp.chapter || cp.subject || ''),
    done,
    total: keys.length,
    pending: pendingGates(job.id).length,
  };
}

/**
 * 找最近一个可续的任务。
 *
 * @param {{projectId:string, chapter?:string, statuses?:string[]}} p
 * @returns {{job:object, chapter:string, done:number, total:number, pending:number}|null}
 */
export function findResumableJob({ projectId, chapter = '', statuses = RESUMABLE_STATUSES, accept = null } = {}) {
  const list = Jobs.list(projectId)
    .filter((j) => statuses.includes(String(j.status)))
    .sort((a, b) => Number(b.startedAt || b.updatedAt || 0) - Number(a.startedAt || a.updatedAt || 0));
  const wantChapter = String(chapter || '').trim();
  for (const j of list) {
    const info = resumableInfo(j);
    if (!info) continue;
    if (wantChapter && info.chapter && info.chapter !== wantChapter) continue;
    if (wantChapter && !info.chapter) continue;
    if (typeof accept === 'function' && !accept(info.job)) continue;
    return info;
  }
  return null;
}

/**
 * 原子地把任务抢过来（防重复点击并发起两份）。
 * @returns {boolean} 抢到没有
 */
function claim(jobId, fromStatuses) {
  const marks = fromStatuses.map(() => '?').join(',');
  const r = getDb().prepare(
    "UPDATE jobs SET status='running', phase='恢复中', error='', updated_at=? WHERE id=? AND status IN (" + marks + ")",
  ).run(Date.now(), jobId, ...fromStatuses);
  return Number(r.changes) === 1;
}

/**
 * 继续一个任务（同 Job、同 checkpoint，不重放对话）。
 * @returns {Promise<object>} resumePausedJob 的结果
 */
export async function continueJob(jobId, { onProgress } = {}) {
  const job = Jobs.get(jobId);
  if (!job) throw Object.assign(new Error('任务不存在：' + jobId), { code: 'JOB_NOT_FOUND' });
  const left = pendingGates(jobId);
  if (left.length) {
    const e = Object.assign(new Error('这个任务正等着你处理（' + left[0].kind + '），请先提交决定'), { code: 'JOB_HAS_PENDING_GATE' });
    e.gates = left;
    throw e;
  }
  if (!claim(jobId, RESUMABLE_STATUSES)) {
    const e = Object.assign(new Error('任务当前状态不可续跑（可能已经在跑）'), { code: 'JOB_NOT_RESUMABLE', detail: { status: Jobs.get(jobId)?.status } });
    throw e;
  }
  logger.info('续跑任务：' + jobId, { projectId: job.projectId });
  return resumePausedJob(jobId, { onProgress });
}

/**
 * 入口统一用它：能续就续，不能续返回 null（调用方按需新建）。
 *
 * @param {{projectId:string, chapter?:string}} p
 * @returns {object|null} 续跑返回的 job（已置 running），不可续返回 null
 */
export function tryResumeInsteadOfNew({ projectId, chapter = '', onProgress, accept = null, resumeFn = resumePausedJob } = {}) {
  const info = findResumableJob({ projectId, chapter, accept });
  if (!info) return null;
  // 有 Gate 挂着：不新建、也不续跑，直接把那个任务交回去（前端继续显示"等你处理"）
  if (info.pending > 0) return { ...info.job, resumed: false, waitingGate: true };
  const jobId = info.job.id;
  try {
    if (!claim(jobId, RESUMABLE_STATUSES)) return null;
  } catch (e) {
    logger.warn('续跑抢占失败：' + e.message, { jobId });
    return null;
  }
  // 后台恢复（沿用 resumePausedJob：它会再置一次 running 并跑编排器）
  void Promise.resolve().then(() => resumeFn(jobId, { onProgress })).catch((e) => {
    try { Jobs.update(jobId, { status: 'failed', phase: '恢复失败', error: e.message, finishedAt: Date.now() }); } catch { /* 记录失败不掩埋原错 */ }
  });
  const fresh = Jobs.get(jobId) || info.job;
  return {
    ...fresh,
    resumed: true,
    resumeFrom: { done: info.done, total: info.total },
  };
}
