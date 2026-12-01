// 提交 Gate 决定并触发断点恢复（D02-62-R1 §5.1 / §4.6）
//
// 关键约束：
//   · 只有用户从这条入口提交的决定才算数（模型不能自己 resolve）；
//   · 重复提交同一个 Gate 返回 409，不会重复跑流水线；
//   · 决定写完之后，若没有其它待处理 Gate，就**异步**恢复同一个 Job，
//     恢复不重放对话，已完成子任务按 inputHash 跳过。
import { NextResponse } from 'next/server';
import { Jobs } from '@/lib/core/index.js';
import { decideGate, pendingGates, resumePausedJob, getGate } from '@/lib/agent/index.js';

export const dynamic = 'force-dynamic';

export async function POST(req, { params }) {
  const { id, jobId, gateId } = await params;
  const job = Jobs.get(jobId);
  if (!job || job.projectId !== id) return NextResponse.json({ error: '任务不存在' }, { status: 404 });

  const body = await req.json().catch(() => ({}));
  const decision = body && body.decision !== undefined ? body.decision : {};
  const checkpointHash = String(body?.checkpointHash || '');
  const autoResume = body?.autoResume !== false;

  let gate;
  try {
    gate = decideGate({ jobId, gateId, decision, checkpointHash, by: 'user' });
  } catch (e) {
    const code = e.code || 'GATE_DECISION_FAILED';
    const status = code === 'GATE_NOT_FOUND' ? 404 : code === 'GATE_NOT_PENDING' ? 409 : code === 'GATE_STALE' ? 409 : 400;
    return NextResponse.json({ error: e.message, code, detail: e.detail || {} }, { status });
  }

  const left = pendingGates(jobId);
  if (!autoResume || left.length) {
    return NextResponse.json({ gate, pending: left.length, resumed: false });
  }

  // 异步恢复：HTTP 立刻返回，前端靠任务轮询看状态流转
  void resumePausedJob(jobId).catch((e) => {
    try {
      Jobs.update(jobId, { status: 'failed', phase: '恢复失败', error: e.message, finishedAt: Date.now() });
    } catch { /* 记录失败不影响响应 */ }
  });

  const fresh = Jobs.get(jobId);
  return NextResponse.json({
    gate,
    pending: 0,
    resumed: true,
    jobStatus: fresh ? fresh.status : 'running',
    // 便于调用方立刻刷新
    next: getGate(jobId, gateId),
  });
}
