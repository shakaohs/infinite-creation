// D02-62-R1 端到端证据：子任务运行 → Gate 暂停 → 用户提交 → 新 session 恢复 → 后续完成
//
// 用隔离库 + stub 模型（不消耗真实额度），但走的是**真实代码路径**：
// 真 runTool('request_gate')、真 checkpoint 落库、真 resumeChapterPipeline。
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'd62-e2e-'));
process.env.IC_DATA_DIR = TMP;
process.env.IC_CONFIG = path.join(TMP, 'config.json');
delete process.env.DATABASE_URL; delete process.env.IC_DB; delete process.env.IC_DB_SQLITE_PATH;

const ROOT = path.resolve(import.meta.dirname, '..', '..');
const core = await import('file://' + ROOT.replace(/\\/g, '/') + '/lib/core/index.js');
const pipeline = await import('file://' + ROOT.replace(/\\/g, '/') + '/lib/agent/chapter-pipeline.js');
const gate = await import('file://' + ROOT.replace(/\\/g, '/') + '/lib/agent/production-gate.js');
const tools = await import('file://' + ROOT.replace(/\\/g, '/') + '/lib/agent/tools.js');
const pkgMod = await import('file://' + ROOT.replace(/\\/g, '/') + '/lib/agent/skill-package.js');

const line = (s = '') => console.log(s);
const hr = (t) => line('\n===== ' + t + ' =====');

// 1) 项目与剧本
const p = core.createUserProject({ name: 'D62-E2E-' + Date.now() });
core.setStructuredSpec(p.id, true);
core.Projects.update(p.id, { video_model: 'h3' });
const ch0 = core.Chapters.list(p.id)[0];
core.Chapters.update(ch0.id, { title: '第1章 · 门口', script: '【第1场｜夜｜轩关】可可推门进来，回头看门外。\n布丁背对镜头站在台阶上，逆光。' });
const ch = core.Chapters.get(ch0.id);
core.upsertSceneStates(p.id, [{ scene_key: 'S01' }], { origin: 'probe' });
const job = core.Jobs.create({ projectId: p.id, type: 'stage', checkpoint: { chapter: ch.title } });
line('project=' + p.id);
line('chapter=' + ch.id + ' 「' + ch.title + '」');
line('job=' + job.id);

// 2) 锁档（等价 storyboard_plan 落盘）
const dir = path.join(core.projectDir(p.id), 'context');
fs.mkdirSync(dir, { recursive: true });
fs.writeFileSync(path.join(dir, 'storyboard-plan.json'), JSON.stringify({
  [ch.title]: {
    mode: 'h3', aspect: '16:9', base: 'cinematic', assetMode: 'strict', seam: 'hold', anchors: [],
    beats: [{ id: 'beat_001', shotRange: '1-2', emotion: '重逢', beatFunction: '建立' }],
  },
}), 'utf8');

// 3) 先看一次 Skill 包实际注入了什么（正文，不是文件名）
hr('① Skill 执行包（该章节分镜任务实际注入）');
const pkg = pkgMod.loadSkillPackage({ videoModel: 'h3', taskType: 'storyboard_beat' });
const audit = pkgMod.packageAudit(pkg);
line('track=' + pkg.track + ' stage=' + pkg.stage + ' controller=' + pkg.controllerSkill + ' stageSkill=' + pkg.stageSkill);
line('files=' + audit.files.length + '  totalChars=' + pkg.chars.total);
for (const f of audit.files) line('  - ' + f.path + '  sha=' + f.sha256 + '  chars=' + f.chars);

// 4) stub 运行器：节拍第一次跑时提 Gate，其余任务正常
const calls = [];
let raised = false;
const runner = async (args) => {
  calls.push({ taskType: args.taskType, taskId: args.taskId, sessionId: args.sessionId, promptChars: args.systemPrompt.length });
  line('  [子任务] ' + args.taskType + (args.taskId !== args.taskType ? ':' + args.taskId : '')
    + '  session=' + String(args.sessionId).slice(0, 8) + '  systemPrompt=' + args.systemPrompt.length + '字'
    + '  工具=' + args.toolSet.length + '个');

  if (args.taskType === 'storyboard_beat' && !raised) {
    raised = true;
    const ctx = tools.createToolRuntime({
      projectId: args.projectId, jobId: args.jobId, chapter: args.chapter,
      taskType: args.taskType, taskId: args.taskId, sessionId: args.sessionId,
      controllerSkill: 'forest-laoli-h3', taskInputHash: args.taskInputHash, renderDisabled: true,
    });
    line('  → 模型调用 request_gate(awaiting_confirmation)');
    await tools.runTool(ctx, 'request_gate', {
      kind: 'awaiting_confirmation',
      reason: '镜 2 台词 23 字/3 秒超出语速上限，需用户决定保留还是精简',
      options: ['保留全部台词并加长镜头', '批准精简台词'],
      shotNos: [2],
    });
  }
  if (args.taskType === 'storyboard_beat') {
    const live = core.listAuthoritativeShots(args.projectId).filter((r) => String(r.chapter_id) === String(ch.id));
    const exist = new Set(live.map((r) => Number(r.shot_no)));
    for (const n of [1, 2]) {
      if (exist.has(n)) continue;
      core.createStructuredShot({
        projectId: args.projectId, chapterId: ch.id, chapterTitle: ch.title,
        sceneKey: 'S01', sceneUid: 'sc_1', patch: { visual: '镜 ' + n, duration: 3 },
      });
    }
    return 'ok';
  }
  if (args.taskType === 'storyboard_audit') return JSON.stringify({ findings: [] });
  return 'ok';
};

hr('② 第一轮运行');
const r1 = await pipeline.runChapterPipeline({ projectId: p.id, chapter: ch.title, jobId: job.id, runner });
line('结果：status=' + r1.status + ' paused=' + r1.paused);
line('已调用的子任务：' + calls.map((c) => c.taskType).join(' → '));
const g1 = gate.pendingGates(job.id);
line('待处理 Gate：' + g1.length);
for (const g of g1) {
  line('  gateId=' + g.gateId);
  line('  kind=' + g.kind + '  task=' + g.taskType + ':' + g.taskId + '  skill=' + g.skill);
  line('  reason=' + g.reason);
  line('  选项=' + JSON.stringify(g.requiredDecision.options));
  line('  checkpointHash=' + String(g.checkpointHash).slice(0, 12) + '…');
}
line('Job checkpoint.pipeline.subtasks 状态：');
const cp1 = core.Jobs.get(job.id).checkpoint.pipeline.subtasks;
for (const [k, v] of Object.entries(cp1)) line('  ' + k.padEnd(18) + ' ' + v.status);
line('后续任务是否被调用：video_prompt=' + calls.some((c) => c.taskType === 'video_prompt'));

hr('③ 用户提交决定（走真实 Gate API 背后的 decideGate）');
const g = g1[0];
const decided = gate.decideGate({ jobId: job.id, gateId: g.gateId, decision: { choice: '批准精简台词' } });
line('gate.status=' + decided.status + '  decision=' + JSON.stringify(decided.decision));
line('剩余待处理=' + gate.pendingGates(job.id).length);

hr('④ 恢复（新 session，不重放对话）');
const before = calls.length;
const r2 = await pipeline.resumeChapterPipeline({ projectId: p.id, chapter: ch.title, jobId: job.id, runner });
const after = calls.slice(before);
line('恢复后调用：' + (after.length ? after.map((c) => c.taskType).join(' → ') : '(无)'));

hr('⑤ 结果');
const reran = ['chapter_analysis', 'story_context', 'asset_design', 'scene_state', 'storyboard_plan']
  .filter((t) => after.some((c) => c.taskType === t));
line('重跑的已完成任务（必须为空）：' + (reran.length ? reran.join(',') : '（空）'));
line('最终 status=' + r2.status);
const v = r2.verification || {};
line('全章校验：');
line('  dataIntegrity.ok=' + v.dataIntegrity?.ok + ' 镜号=' + (v.dataIntegrity?.shotNos || []).join(','));
line('  shotCoverage.ok=' + v.shotCoverage?.ok + '  期望=' + v.shotCoverage?.expected + ' 实际=' + v.shotCoverage?.actual);
line('  assetReferenceIntegrity.ok=' + v.assetReferenceIntegrity?.ok);
line('  speechRateIntegrity.ok=' + v.speechRateIntegrity?.ok);
line('  continuityAudit.ok=' + v.continuityAudit?.ok);
line('节拍 checkpoint：');
const cp2 = core.Jobs.get(job.id).checkpoint.pipeline.subtasks.storyboard_beat;
for (const [k, b] of Object.entries(cp2.beats || {})) line('  ' + k + ' status=' + b.status + ' covered=' + b.covered);
line('');
line('VERDICT=' + ((r2.status === 'done' && reran.length === 0 && calls.some((c) => c.taskType === 'video_prompt')) ? 'PASS' : 'FAIL'));
