// 续跑判定（B 方案）：中断/取消后再点生成，能续就续，不能续就老实新建
//
// 这里测的是**判定逻辑**与**抢占语义**，不跑真实模型（resumeFn 注入桩）。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const ROOT = path.resolve(import.meta.dirname, '..');
process.env.IC_DATA_DIR = process.env.IC_DATA_DIR || fs.mkdtempSync(path.join(os.tmpdir(), 'ic-cont-'));
delete process.env.DATABASE_URL; delete process.env.IC_DB; delete process.env.IC_DB_SQLITE_PATH;

const core = await import(pathToFileURL(path.join(ROOT, 'lib/core/index.js')).href);
const cont = await import(pathToFileURL(path.join(ROOT, 'lib/agent/job-continue.js')).href);
const gate = await import(pathToFileURL(path.join(ROOT, 'lib/agent/production-gate.js')).href);

function mkProject() {
  const p = core.createUserProject({ name: 'cont-' + Math.random().toString(16).slice(2, 8) });
  const ch = core.Chapters.list(p.id)[0];
  return { p, ch: ch.title };
}

/** 造一个"跑过章节编排器"的任务：checkpoint.pipeline.subtasks 有若干 done */
function mkJob(projectId, chapter, { subtasks = { chapter_analysis: { status: 'done' }, storyboard_beat: { status: 'running' } }, status = 'cancelled', runtime = 'chapter-pipeline' } = {}) {
  // 注意：Jobs.create 不认 status 参数（一律先建 running），要模拟"被停止"必须在建好后改
  const j = core.Jobs.create({
    projectId,
    type: 'stage',
    checkpoint: {
      chapter,
      stages: ['llm'],
      runtime,
      pipeline: { pipelineVersion: 1, subtasks },
    },
  });
  if (status !== 'running') core.Jobs.update(j.id, { status, finishedAt: Date.now() });
  return core.Jobs.get(j.id);
}

test('R1 旧单会话任务（无 pipeline 断点）不可续', () => {
  const { p, ch } = mkProject();
  const j = core.Jobs.create({ projectId: p.id, type: 'create', checkpoint: { chapter: ch, runtime: 'legacy-single-session' } });
  core.Jobs.update(j.id, { status: 'cancelled' });
  assert.equal(cont.resumableInfo(j), null);
});

test('R2 一个子任务都没完成时不算可续（续跑=新建，走新建）', () => {
  const { p, ch } = mkProject();
  const j = mkJob(p.id, ch, { subtasks: { chapter_analysis: { status: 'running' } } });
  assert.equal(cont.resumableInfo(core.Jobs.get(j.id)), null);
});

test('R3 任务表对不上（代码换代）时不可续，宁可新建', () => {
  const { p, ch } = mkProject();
  const j = mkJob(p.id, ch, { subtasks: { chapter_analysis: { status: 'done' }, some_removed_task: { status: 'done' } } });
  assert.equal(cont.resumableInfo(core.Jobs.get(j.id)), null);
});

test('R4 正常可续：识别章节与完成数', () => {
  const { p, ch } = mkProject();
  mkJob(p.id, ch);
  const info = cont.findResumableJob({ projectId: p.id, chapter: ch });
  assert.ok(info, '应找到可续任务');
  assert.equal(info.chapter, ch);
  assert.equal(info.done, 1);
  assert.equal(info.total, 2);
});

test('R5 只认同章节：别的章节的可续任务不能被拿来续', () => {
  const { p, ch } = mkProject();
  const other = core.Chapters.create(p.id, { title: '第2章 · 别处' });
  mkJob(p.id, other.title);
  assert.equal(cont.findResumableJob({ projectId: p.id, chapter: ch }), null);
});

test('R6 有未处理 Gate 时不续跑、也不新建，把任务交回去等用户', () => {
  const { p, ch } = mkProject();
  const j = mkJob(p.id, ch);
  // 直接写一条等待中的 gate
  core.Jobs.update(j.id, {
    checkpoint: {
      ...core.Jobs.get(j.id).checkpoint,
      gates: {
        g1: { gateId: 'g1', jobId: j.id, taskType: 'storyboard_beat', taskId: 'beat_001', kind: 'awaiting_confirmation', status: 'awaiting_confirmation', reason: '要不要精简台词' },
      },
    },
  });
  let called = 0;
  const out = cont.tryResumeInsteadOfNew({ projectId: p.id, chapter: ch, resumeFn: async () => { called += 1; } });
  assert.ok(out, '应返回那个等待中的任务');
  assert.equal(out.resumed, false);
  assert.equal(out.waitingGate, true);
  assert.equal(called, 0, '不能启动恢复');
  assert.equal(core.Jobs.get(j.id).status, 'cancelled', '状态不能被改成 running');
});

test('R7 能续时：抢占成功 → 置 running、后台恢复、返回 resumed', async () => {
  const { p, ch } = mkProject();
  const j = mkJob(p.id, ch);
  let called = 0;
  const out = cont.tryResumeInsteadOfNew({ projectId: p.id, chapter: ch, resumeFn: async () => { called += 1; return { status: 'done' }; } });
  assert.ok(out && out.resumed === true);
  assert.equal(out.id, j.id, '必须复用同一个 Job id');
  assert.equal(core.Jobs.get(j.id).status, 'running');
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(called, 1, '应启动一次恢复');
});

test('R8 并发点两次：第二次抢不到，返回 null（不会起两份）', () => {
  const { p, ch } = mkProject();
  mkJob(p.id, ch);
  const first = cont.tryResumeInsteadOfNew({ projectId: p.id, chapter: ch, resumeFn: async () => {} });
  assert.ok(first);
  // 此时任务已是 running，不在可续状态里
  const second = cont.tryResumeInsteadOfNew({ projectId: p.id, chapter: ch, resumeFn: async () => {} });
  assert.equal(second, null);
});

test('R9 continueJob：有 Gate 时明确拒绝，不改状态', async () => {
  const { p, ch } = mkProject();
  const j = mkJob(p.id, ch);
  core.Jobs.update(j.id, {
    checkpoint: {
      ...core.Jobs.get(j.id).checkpoint,
      gates: { g1: { gateId: 'g1', jobId: j.id, taskType: 'storyboard_beat', taskId: 'beat_001', kind: 'waiting_input', status: 'waiting_input', reason: '缺画风锁' } },
    },
  });
  // continueJob 是 async：必须用 rejects，throws 抓不到（会静默通过成假绿）
  await assert.rejects(() => cont.continueJob(j.id), (e) => e.code === 'JOB_HAS_PENDING_GATE');
  assert.equal(core.Jobs.get(j.id).status, 'cancelled');
});

test('R10 accept 过滤生效：只续运行时对得上的任务', () => {
  const { p, ch } = mkProject();
  mkJob(p.id, ch, { runtime: 'legacy-single-session' });
  assert.equal(cont.findResumableJob({ projectId: p.id, chapter: ch, accept: (j) => j.checkpoint?.runtime === 'chapter-pipeline' }), null);
  assert.ok(cont.findResumableJob({ projectId: p.id, chapter: ch }));
});
