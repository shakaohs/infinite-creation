// Gate 处理后的恢复执行（D02-62-R1 §4.6）
//
// 设计取向：恢复**不重放对话**，只是把同一个 Job 的流水线再跑一遍。
// 已完成且 inputHash 未变的子任务由 runChapterPipeline 自己跳过，
// 所以「前两章分析、第三节拍被 Gate 卡住 → 用户处理后」只会重跑那一个子任务。
import { Jobs, logger } from '../core/index.js';
import { runAgent } from './agent-runtime.js';
import { isAborted, runJobTask, markProjectRunning, releaseProject } from './job-runner.js';
import { resumeChapterPipeline } from './chapter-pipeline.js';
import { pendingGates } from './production-gate.js';

const PAUSE_LABEL = {
  waiting_input: '等待输入',
  awaiting_confirmation: '等待确认',
  needs_repair: '需要修复',
};

/**
 * 恢复一个因 Gate 暂停的章节流水线。
 *
 * @param {string} jobId
 * @param {{onProgress?:Function}} [opts]
 */
export async function resumePausedJob(jobId, { onProgress } = {}) {
  const job = Jobs.get(jobId);
  if (!job) throw Object.assign(new Error('任务不存在：' + jobId), { code: 'JOB_NOT_FOUND' });
  const left = pendingGates(jobId);
  if (left.length) {
    return { status: left[0].kind, paused: true, gates: left, reason: '还有未处理的 Gate，不能恢复' };
  }
  const cp = job.checkpoint && typeof job.checkpoint === 'object' ? job.checkpoint : {};
  const chapter = cp.chapter || cp.subject || '';
  if (!chapter) {
    throw Object.assign(new Error('任务 checkpoint 里没有章节信息，无法断点恢复'), { code: 'JOB_CHAPTER_MISSING' });
  }
  const projectId = job.projectId;
  const emit = (patch) => { if (onProgress) onProgress({ jobId, projectId, type: job.type, ...patch }); };

  Jobs.update(jobId, { status: 'running', phase: '恢复中', error: '' });
  markProjectRunning(projectId);
  emit({ phase: '恢复中', detail: '从 Gate 断点继续（不重跑已完成的子任务）', status: 'running' });
  logger.info('gate 恢复：' + jobId + '，从章节「' + chapter + '」继续', { projectId, jobId });

  const task = () => resumeChapterPipeline({
    projectId,
    chapter,
    jobId,
    runner: runAgent,
    isAborted: isAborted(jobId),
    renderDisabled: true,
    onProgress: (patch) => {
      const f = {};
      if (patch.phase) f.phase = patch.phase;
      if (patch.detail) f.detail = patch.detail;
      if (Object.keys(f).length) Jobs.update(jobId, f);
      emit(patch);
    },
  });

  try {
    const r = await runJobTask(task, isAborted(jobId), { jobId });
    if (r && r.paused) {
      const g = (r.gates || [])[0] || null;
      Jobs.update(jobId, {
        status: r.status,
        phase: PAUSE_LABEL[r.status] || '等待处理',
        detail: g ? g.reason : '',
        error: '',
      });
      emit({ phase: PAUSE_LABEL[r.status] || '等待处理', detail: g ? g.reason : '', status: r.status, gate: g });
      releaseProject(projectId, jobId);
      return r;
    }
    Jobs.update(jobId, {
      status: 'done',
      phase: '完成',
      detail: JSON.stringify((r && r.verification) || {}).slice(0, 1500),
      error: '',
      finishedAt: Date.now(),
    });
    emit({ phase: '完成', status: 'done' });
    releaseProject(projectId, jobId);
    return r;
  } catch (e) {
    const cancelled = isAborted(jobId)();
    Jobs.update(jobId, {
      status: cancelled ? 'cancelled' : 'failed',
      phase: cancelled ? '已取消' : '失败',
      error: cancelled ? '已取消' : e.message,
      finishedAt: Date.now(),
    });
    emit({ phase: cancelled ? '已取消' : '失败', detail: e.message, status: cancelled ? 'cancelled' : 'failed' });
    releaseProject(projectId, jobId);
    if (!cancelled) logger.error('gate 恢复失败：' + e.message, { projectId, jobId });
    throw e;
  }
}
