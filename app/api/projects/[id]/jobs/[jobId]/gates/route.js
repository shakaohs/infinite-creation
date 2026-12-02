// 任务 Gate 列表（D02-62-R1 §5.1）
//
// 只读：让界面/调用方看到「这个任务卡在哪个 Gate、缺什么、能怎么选」。
// 真正的决定入口在 .../gates/[gateId]/decision。
import { NextResponse } from 'next/server';
import { Jobs } from '@/lib/core/index.js';
import { gateSummary } from '@/lib/agent/index.js';

export const dynamic = 'force-dynamic';

export async function GET(_req, { params }) {
  const { id, jobId } = await params;
  const job = Jobs.get(jobId);
  if (!job || job.projectId !== id) return NextResponse.json({ error: '任务不存在' }, { status: 404 });
  const cp = job.checkpoint && typeof job.checkpoint === 'object' ? job.checkpoint : {};
  const summary = gateSummary(jobId);
  // D02-65 R2：审计 findings 与修复轮次一起暴露，界面才能看出"卡在哪几条、修了几轮、为什么停"。
  const findings = Object.values(cp.findings || {});
  return NextResponse.json({
    jobId,
    projectId: id,
    status: job.status,
    chapter: cp.chapter || cp.subject || '',
    total: summary.total,
    pending: summary.pending,
    blocking: summary.blocking,
    // 只暴露待处理与最近处理的，避免一次返回全历史
    gates: summary.gates.slice(-50),
    audit: {
      findings: findings.filter((f) => f.status !== 'resolved').concat(findings.filter((f) => f.status === 'resolved').slice(-5)),
      counts: {
        open: findings.filter((f) => f.status === 'open').length,
        blockingOpen: findings.filter((f) => f.status === 'open' && f.severity === 'blocking').length,
        stopped: findings.filter((f) => f.status === 'unresolved_stopped').length,
        resolved: findings.filter((f) => f.status === 'resolved').length,
      },
      repair: cp.repair || null,
      renderBlocked: cp.renderBlocked || null,
      pendingDisplacements: (cp.pendingDisplacements || []).filter((x) => x.status === 'unresolved_blocking'),
    },
  });
}
