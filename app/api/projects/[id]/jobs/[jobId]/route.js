// SwotAtmk/infinite-creation · 开源地址 https://github.com/SwotAtmk/infinite-creation
import { NextResponse } from 'next/server';
import fs from 'node:fs';
import path from 'node:path';
import { Jobs, loadConfig, interruptTask, projectDir, tx, deleteJobWithArchive } from '@/lib/core/index.js';
import { stopJob, holdsRenderSlot } from '@/lib/agent/index.js';

export const dynamic = 'force-dynamic';

// 删除任务记录。
// - 活动任务（执行中/排队中）：先取消（打停止标记 + 立即出队；执行中的再主动打断 ComfyUI），
//   否则排队任务仍会被执行、运行任务仍占显存。
// - 已结束任务：直接删记录。
// - 行内任务（llm 参考图分析 / export 按章导出）正在请求内同步执行：没有取消入口（停不掉），
//   删掉记录只会让「还在跑的导出/分析」变成看不见的孤儿（记录没了、活照跑），故拒绝删除。
// 只删「任务记录」与其日志，不删任务产出的素材/视频（那是资产，独立于任务记录）。
export async function DELETE(_req, { params }) {
  const { id, jobId } = await params;
  const job = Jobs.get(jobId);
  if (!job || job.projectId !== id) return NextResponse.json({ error: '任务不存在' }, { status: 404 });
  const running = job.status === 'running';
  const queued = job.status === 'queued';
  // Gate 等待态不是"已结束任务"：直接删会把待办和断点一起抹掉（D02-62-R1 §4.7）
  if (['waiting_input', 'awaiting_confirmation', 'needs_repair'].includes(job.status)) {
    return NextResponse.json({
      error: '该任务正在等待你处理（Gate），请先在任务面板提交决定，或先取消任务再删除',
      code: 'JOB_WAITING_GATE',
    }, { status: 409 });
  }
  if (running && !holdsRenderSlot(jobId)) {
    return NextResponse.json({ error: '该任务在请求内同步执行（不占渲染队列），无法删除记录，请等它结束' }, { status: 409 });
  }
  if (running || queued) stopJob(jobId);
  if (running) { try { const cfg = loadConfig(); await interruptTask(cfg); } catch {} }
  // 阶段 1：物理删除 = 归档 job 摘要 → 删关系 → 删行，三步同一事务；
  // 文件清理放在事务之后（文件系统不在事务里，先删文件后回滚会留下"记录还在、日志没了"）。
  tx(() => deleteJobWithArchive(jobId));
  // 清掉任务级日志文件
  try { fs.unlinkSync(path.join(projectDir(id), 'logs', jobId + '.log')); } catch {}
  if (job.logPath) { try { fs.unlinkSync(job.logPath); } catch {} }
  return NextResponse.json({ ok: true, cancelled: running || queued, id: jobId });
}
