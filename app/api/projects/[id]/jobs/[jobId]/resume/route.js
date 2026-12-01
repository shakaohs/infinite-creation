// 继续上次（D02-62 续跑）：把被停止/中断/失败的任务从断点接着跑
//
// 语义：同一个 Job，不重放对话；已完成且 inputHash 未变的子任务整段跳过。
// 不能续的情形（明说原因，不要含糊）：没有编排器断点 / 正在跑 / 还等着 Gate 决定。
import { NextResponse } from 'next/server';
import { Jobs } from '@/lib/core/index.js';
import { resumableInfo, continueJob } from '@/lib/agent/index.js';

export const dynamic = 'force-dynamic';

export async function POST(_req, { params }) {
  const { id, jobId } = await params;
  const job = Jobs.get(jobId);
  if (!job || job.projectId !== id) return NextResponse.json({ error: '任务不存在' }, { status: 404 });

  const info = resumableInfo(job);
  if (!info) {
    return NextResponse.json({
      error: '这个任务没有可续的断点（旧单会话或已完成的任务不能接着跑，请重新生成）',
      code: 'JOB_NOT_RESUMABLE',
      status: job.status,
    }, { status: 409 });
  }
  if (info.pending > 0) {
    return NextResponse.json({
      error: '这个任务正等着你处理 Gate，请先在任务面板提交决定',
      code: 'JOB_HAS_PENDING_GATE',
      pending: info.pending,
    }, { status: 409 });
  }

  try {
    // 不 await：恢复要跑 LLM，HTTP 立刻返回，前端靠任务轮询看进度
    void continueJob(jobId).catch(() => { /* 失败会写进 job.error */ });
  } catch (e) {
    return NextResponse.json({ error: e.message, code: e.code || 'JOB_RESUME_FAILED' }, { status: 409 });
  }

  const fresh = Jobs.get(jobId) || job;
  return NextResponse.json({
    jobId,
    resumed: true,
    from: { done: info.done, total: info.total, chapter: info.chapter },
    status: fresh.status,
  });
}
