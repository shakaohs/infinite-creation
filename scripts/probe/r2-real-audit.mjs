// D02-65 R2 真实链路取证：对已建好的 H3 项目跑一次**真实模型**连续性审计（含有限局部修复）。
// 只用 only:['storyboard_audit']，不重跑分镜/提示词；修复循环按项目配置（默认 2 轮）。
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const ROOT = path.resolve(import.meta.dirname, '../..');
const core = await import(pathToFileURL(path.join(ROOT, 'lib/core/index.js')).href);
const { runChapterPipeline, readPipeline } = await import(pathToFileURL(path.join(ROOT, 'lib/agent/chapter-pipeline.js')).href);
const { runAgent } = await import(pathToFileURL(path.join(ROOT, 'lib/agent/agent-runtime.js')).href);

const projectId = process.argv[2];
const chapter = process.argv[3] || '第1章';
if (!projectId) { console.error('用法: node r2-real-audit.mjs <projectId> [chapter]'); process.exit(2); }

const job = core.Jobs.create({ projectId, type: 'stage', checkpoint: { chapter, subject: chapter } });
console.log('JOB', job.id);
const t0 = Date.now();
let result = null; let err = null;
try {
  result = await runChapterPipeline({
    projectId, chapter, jobId: job.id,
    runner: runAgent, renderDisabled: true, only: ['storyboard_audit'],
    onProgress: (x) => { if (x.phase) console.log('[phase]', x.phase, '|', String(x.detail || '').slice(0, 120)); },
  });
} catch (e) { err = e; }

const cp = core.Jobs.get(job.id)?.checkpoint || {};
const out = {
  jobId: job.id, ms: Date.now() - t0,
  status: result ? result.status : 'threw',
  error: err ? err.message : null,
  repair: cp.repair || null,
  findings: Object.values(cp.findings || {}),
  findingsMeta: cp.findingsMeta || null,
  gates: (cp.gates ? Object.values(cp.gates) : []),
  pipeline: (readPipeline(job.id) || {}).subtasks ? Object.keys(readPipeline(job.id).subtasks) : [],
};
fs.writeFileSync(path.join(ROOT, 'docs/D02/evidence/D02-65-r2/real-audit.json'), JSON.stringify(out, null, 2));
console.log(JSON.stringify(out, null, 2));
process.exit(0);
