// 用**生产编排代码**造一个"审计未通过 → 有限修复无进展 → needs_repair Gate"的真实 Job。
// 模型用 stub（明确标注：本脚本只验证门禁/修复/UI，不验证模型质量），
// 但走的是 runChapterPipeline 的真实分支：findings 登记 → 修复会话 → 重新审计 → 无进展熔断 → Gate。
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const ROOT = path.resolve(import.meta.dirname, '../..');
const core = await import(pathToFileURL(path.join(ROOT, 'lib/core/index.js')).href);
const { runChapterPipeline } = await import(pathToFileURL(path.join(ROOT, 'lib/agent/chapter-pipeline.js')).href);

const projectId = process.argv[2];
const chapter = process.argv[3] || '第1章';
if (!projectId) { console.error('用法: node r2-demo-gate.mjs <projectId> [chapter]'); process.exit(2); }

const FINDING = {
  code: 'POSITION_JUMP',
  severity: 'blocking',
  shotNos: [3],
  description: '镜 3 阿宁从客厅门边直接出现在阳台门口，缺少走位过程（跨场次沿用上一场位置）',
  expectedFix: '把镜 3 改为"从客厅走向阳台门口"的连续动作，或删除该位置描述',
};
const jsonOf = (findings) => JSON.stringify({ findings });

const job = core.Jobs.create({ projectId, type: 'stage', checkpoint: { chapter, subject: chapter } });
console.log('JOB', job.id);

const out = await runChapterPipeline({
  projectId, chapter, jobId: job.id,
  only: ['storyboard_audit'],
  runner: async (a) => {
    if (a.taskType === 'storyboard_repair') return '（stub）尝试修镜 3，未实质改动';
    return jsonOf([FINDING]);
  },
  onProgress: (x) => { if (x.phase) console.log('[phase]', x.phase, '|', String(x.detail || '').slice(0, 100)); },
});

const cp = core.Jobs.get(job.id).checkpoint || {};
console.log(JSON.stringify({
  jobId: job.id, status: out.status,
  repair: cp.repair, gates: out.gates ? out.gates.map((g) => ({ id: g.gateId, kind: g.kind, reason: g.reason })) : [],
  findings: Object.values(cp.findings || {}).map((f) => ({ code: f.code, shotNos: f.shotNos, status: f.status, attemptCount: f.attemptCount })),
}, null, 2));
process.exit(0);
