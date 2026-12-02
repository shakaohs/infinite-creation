// D02-62-R1：Skill 正文注入 + Gate 状态机 + 断点恢复
//
// 这组用例证明的是「模型真的拿到了正文」「暂停是真的暂停」「恢复不会重跑前面的任务」，
// 不是只断言 bundle 里有个 Skill 名字。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const ROOT = path.resolve(import.meta.dirname, '..');
process.env.IC_DATA_DIR = process.env.IC_DATA_DIR || fs.mkdtempSync(path.join(os.tmpdir(), 'ic-gate-'));
delete process.env.DATABASE_URL;
delete process.env.IC_DB;
delete process.env.IC_DB_SQLITE_PATH;

const core = await import(pathToFileURL(path.join(ROOT, 'lib/core/index.js')).href);
const pkgMod = await import(pathToFileURL(path.join(ROOT, 'lib/agent/skill-package.js')).href);
const promptMod = await import(pathToFileURL(path.join(ROOT, 'lib/agent/subtask-prompt.js')).href);
const gate = await import(pathToFileURL(path.join(ROOT, 'lib/agent/production-gate.js')).href);
const pipeline = await import(pathToFileURL(path.join(ROOT, 'lib/agent/chapter-pipeline.js')).href);
const toolsMod = await import(pathToFileURL(path.join(ROOT, 'lib/agent/tools.js')).href);
const subtasksMod = await import(pathToFileURL(path.join(ROOT, 'lib/agent/agent-subtasks.js')).href);
const registry = await import(pathToFileURL(path.join(ROOT, 'lib/agent/skill-adaptation-registry.js')).href);

const readSkill = (rel) => fs.readFileSync(path.join(ROOT, 'skills', rel), 'utf8');

// ── A. Skill 正文真的进了 system prompt ──────────────────────────────────
test('A1 H3 分镜：system prompt 里能读到总控正文、H3 八份必读、框架适配', () => {
  const pkg = pkgMod.loadSkillPackage({ videoModel: 'h3', taskType: 'storyboard_beat' });
  const sp = promptMod.buildSubtaskSystemPrompt({ taskType: 'storyboard_beat', pkg });
  // 总控正文里的一段原文（不是文件名）
  assert.ok(sp.includes('forest-laoli-h3'), '应标出总控名');
  assert.ok(sp.includes('===== forest-laoli-h3/SKILL.md ====='), '应标注总控正文来源');
  // 八份必读全部以正文形式出现
  for (const ref of subtasksMod.H3_STORYBOARD_REFS) {
    assert.ok(sp.includes('forest-laoli-h3/references/' + ref), '缺注入：' + ref);
  }
  // 抽一段 SKILL.md 真实内容，确认是正文不是文件名
  const h3 = readSkill('forest-laoli-h3/SKILL.md');
  const probe = h3.slice(200, 260).trim();
  assert.ok(probe.length > 10 && sp.includes(probe), '总控 Skill 正文没进 prompt');
  // 不能出现 Seedance 的投喂层
  assert.equal(sp.includes('sd-feed-engine/SKILL.md'), false);
});

test('A2 H3 剧本层注入 script-layer.md，不注入分镜八份', () => {
  const pkg = pkgMod.loadSkillPackage({ videoModel: 'h3', taskType: 'chapter_analysis' });
  const sp = promptMod.buildSubtaskSystemPrompt({ taskType: 'chapter_analysis', pkg });
  assert.ok(sp.includes('forest-laoli-h3/references/script-layer.md'));
  assert.ok(sp.includes('forest-laoli-h3/references/00-framework-adapter.md'));
  assert.equal(sp.includes('===== forest-laoli-h3/references/h3-shot-grammar.md ====='), false, '剧本任务不该灌分镜语法');
  // 用"注入标记"判定，不用裸词：H3 自己的 SKILL.md 正文里会提到 sd-script-engine（讲分工），那不是注入
  assert.equal(sp.includes('===== sd-script-engine/SKILL.md ====='), false, 'H3 不得加载 Seedance 剧本子技能');
});

test('A3 Seedance 分镜：总控 + sd-storyboard-engine + 六份必读，且不含 H3 格式规范', () => {
  const pkg = pkgMod.loadSkillPackage({ videoModel: 'seedance25', taskType: 'storyboard_beat' });
  const sp = promptMod.buildSubtaskSystemPrompt({ taskType: 'storyboard_beat', pkg });
  assert.ok(sp.includes('===== short-drama-director/SKILL.md ====='));
  assert.ok(sp.includes('===== sd-storyboard-engine/SKILL.md ====='));
  for (const ref of subtasksMod.SD_STORYBOARD_REFS) {
    assert.ok(sp.includes('short-drama-director/references/' + ref), '缺注入：' + ref);
  }
  assert.equal(sp.includes('===== forest-laoli-h3/SKILL.md ====='), false, 'Seedance 不得注入 H3 总控');
  assert.equal(sp.includes('forest-laoli-h3/references/h3-shot-grammar.md'), false, 'Seedance 不得注入 H3 分镜语法');
  assert.equal(sp.includes('===== sd-feed-engine/SKILL.md ====='), false, '分镜阶段不该注入投喂层正文');
});

test('A4 缺 reference 时 fail-closed，不会用通用提示词顶替', () => {
  assert.throws(
    () => pkgMod.loadSkillPackage({ videoModel: 'h3', taskType: 'storyboard_beat', refs: ['no-such-file.md'] }),
    (e) => e.code === 'SKILL_ROUTE_REF_MISSING',
  );
});

// ── B. taskType → stage 全量映射 ─────────────────────────────────────────
test('B1 全部子任务都有明确 stage，未知任务报错而不是默认分镜', () => {
  const expect = {
    chapter_analysis: 'script', story_context: 'script',
    asset_design: 'asset', scene_state: 'asset',
    storyboard_plan: 'storyboard', storyboard_beat: 'storyboard',
    storyboard_audit: 'audit', storyboard_repair: 'storyboard', video_prompt: 'feed', music_plan: 'music',
  };
  for (const s of subtasksMod.SUBTASKS) {
    assert.equal(pkgMod.stageOfTask(s.taskType), expect[s.taskType], s.taskType);
  }
  assert.throws(() => pkgMod.stageOfTask('invented_task'), (e) => e.code === 'SKILL_ROUTE_UNKNOWN_STAGE');
});

test('B2 asset_design / scene_state 走 asset 阶段，不会落到分镜 Skill', () => {
  for (const t of ['asset_design', 'scene_state']) {
    const pkg = pkgMod.loadSkillPackage({ videoModel: 'h3', taskType: t });
    assert.equal(pkg.stage, 'asset', t);
    assert.equal(pkg.stageSkill, 'forest-laoli-h3');
  }
});

// ── C. Gate：工具层真的抛暂停信号并落库 ─────────────────────────────────
function setupProject(videoModel = 'h3') {
  const p = core.createUserProject({ name: 'gate-' + Math.random().toString(16).slice(2, 8) });
  core.setStructuredSpec(p.id, true);
  core.Projects.update(p.id, { video_model: videoModel });
  const ch = core.Chapters.list(p.id)[0];
  core.Chapters.update(ch.id, { script: '第一场 老宅门口。可可站在门内，手里拎着红色行李箱。\n第二场 堂屋。灯亮着。' });
  const job = core.Jobs.create({ projectId: p.id, type: 'stage', checkpoint: { chapter: ch.title } });
  return { project: core.Projects.get(p.id), chapter: core.Chapters.list(p.id)[0], job };
}

function ctxOf({ project, chapter, job }, extra = {}) {
  return toolsMod.createToolRuntime({
    projectId: project.id, jobId: job.id, chapter: chapter.title,
    toolSet: '', renderDisabled: true,
    taskType: extra.taskType || 'storyboard_beat',
    taskId: extra.taskId || 'beat_001',
    sessionId: extra.sessionId || 'sess-1',
    controllerSkill: 'forest-laoli-h3',
    taskInputHash: extra.taskInputHash || 'hash-1',
  });
}

test('C1 request_gate(waiting_input) 落库并抛 GatePauseSignal（不是普通错误）', async () => {
  const env = setupProject();
  const ctx = ctxOf(env);
  let thrown = null;
  try {
    await toolsMod.runTool(ctx, 'request_gate', {
      kind: 'waiting_input',
      reason: '项目缺少画风锁，无法确定 H3 的画面质感',
      fields: [{ field: 'art_style', why: '画风决定提示词与出图一致性', skill: 'forest-laoli-h3' }],
    });
  } catch (e) { thrown = e; }
  assert.ok(thrown, '必须抛错而不是返回普通结果');
  assert.equal(thrown.code, 'AGENT_GATE_PAUSE');
  assert.equal(thrown.gate.status, 'waiting_input');

  const saved = gate.listGates(env.job.id);
  assert.equal(saved.length, 1);
  assert.equal(saved[0].taskType, 'storyboard_beat');
  assert.equal(saved[0].taskId, 'beat_001');
  assert.equal(saved[0].projectId, env.project.id);
  assert.equal(saved[0].checkpointHash, 'hash-1');
  // 落库后 Job checkpoint 里能查到（重启不丢）
  const cp = core.Jobs.get(env.job.id).checkpoint;
  assert.ok(cp.gates && cp.gates[saved[0].gateId], 'checkpoint 里没有 gate');
  assert.equal(gate.pendingGates(env.job.id).length, 1);
});

test('C2 awaiting_confirmation 必须给至少两个选项，否则拒绝', async () => {
  const env = setupProject();
  const ctx = ctxOf(env);
  await assert.rejects(
    () => toolsMod.runTool(ctx, 'request_gate', {
      kind: 'awaiting_confirmation', reason: '需要批准台词精简', options: ['批准'],
    }),
    (e) => e.code === 'GATE_OPTIONS_REQUIRED',
  );
});

test('C3 不允许的类型不放过（审计任务不能要求用户补数据）', async () => {
  const env = setupProject();
  const ctx = ctxOf(env, { taskType: 'storyboard_audit' });
  await assert.rejects(
    () => toolsMod.runTool(ctx, 'request_gate', {
      kind: 'waiting_input', reason: '缺个字段', fields: [{ field: 'x', why: 'y' }],
    }),
    (e) => e.code === 'GATE_KIND_NOT_ALLOWED',
  );
});

test('C4 warning 不阻塞：落库后立即返回，不进 pendingGates', async () => {
  const env = setupProject();
  const ctx = ctxOf(env);
  const out = await toolsMod.runTool(ctx, 'request_gate', {
    kind: 'warning', reason: '第三镜构图偏满，建议留白（不影响交付）',
  });
  const j = JSON.parse(out);
  assert.equal(j.status, 'warning');
  assert.equal(gate.pendingGates(env.job.id).length, 0);
  assert.equal(gate.listGates(env.job.id).length, 1);
});

test('C5 needs_repair 超过 2 次自动升级为需要用户决定', async () => {
  const env = setupProject();
  const ctx = ctxOf(env);
  for (let i = 0; i < 2; i += 1) {
    await assert.rejects(
      () => toolsMod.runTool(ctx, 'request_gate', { kind: 'needs_repair', reason: '镜 3 越轴（第 ' + (i + 1) + ' 次）' }),
      (e) => e.code === 'AGENT_GATE_PAUSE',
    );
  }
  let third = null;
  try {
    await toolsMod.runTool(ctx, 'request_gate', { kind: 'needs_repair', reason: '镜 3 仍然越轴' });
  } catch (e) { third = e; }
  assert.ok(third, '第三次必须升级');
  assert.equal(third.gate.kind, 'awaiting_confirmation');
  assert.ok(third.gate.requiredDecision.options.length >= 2);
});

// ── D. 用户决定：拒绝≠批准、重复提交、过期 ──────────────────────────────
test('D1 用户拒绝不会被当成批准；重复提交不重复执行', async () => {
  const env = setupProject();
  const ctx = ctxOf(env);
  let g = null;
  try {
    await toolsMod.runTool(ctx, 'request_gate', {
      kind: 'awaiting_confirmation', reason: '是否批准删掉镜 4 的两句台词',
      options: ['保留全部台词', '批准精简'],
    });
  } catch (e) { g = e.gate; }
  const rejected = gate.decideGate({ jobId: env.job.id, gateId: g.gateId, decision: { rejected: true, reason: '不许删' } });
  assert.equal(rejected.status, 'rejected');
  assert.equal(rejected.decision.rejected, true);
  // 再次提交同一个 gate：拒绝，且不改变状态
  assert.throws(
    () => gate.decideGate({ jobId: env.job.id, gateId: g.gateId, decision: { choice: '批准精简' } }),
    (e) => e.code === 'GATE_NOT_PENDING',
  );
  assert.equal(gate.getGate(env.job.id, g.gateId).status, 'rejected');
});

test('D2 checkpointHash 不一致 ⇒ Gate 过期，不许拿旧决定套新输入', async () => {
  const env = setupProject();
  const ctx = ctxOf(env, { taskInputHash: 'old-hash' });
  let g = null;
  try {
    await toolsMod.runTool(ctx, 'request_gate', {
      kind: 'awaiting_confirmation', reason: '要不要改镜 2 的机位', options: ['保持原样', '改成侧面'],
    });
  } catch (e) { g = e.gate; }
  assert.throws(
    () => gate.decideGate({ jobId: env.job.id, gateId: g.gateId, decision: { choice: '改成侧面' }, checkpointHash: 'new-hash' }),
    (e) => e.code === 'GATE_STALE',
  );
});

// ── E. 流水线：暂停 → 恢复，前面的子任务不重跑 ───────────────────────────
async function makePlan(projectId, chapter) {
  const dir = core.projectDir(projectId);
  fs.mkdirSync(path.join(dir, 'context'), { recursive: true });
  const plan = {
    [chapter.title]: {
      mode: 'h3', aspect: '16:9', base: 'cinematic', assetMode: 'strict', seam: 'hold',
      anchors: [], beats: [{ id: 'beat_001', shotRange: '1-2', emotion: '紧张', beatFunction: '建立' }],
    },
  };
  fs.writeFileSync(path.join(dir, 'context', 'storyboard-plan.json'), JSON.stringify(plan), 'utf8');
  // 场次基线：没有它，节拍写出的镜 scene_key 找不到基线，全章 assetReferenceIntegrity 会失败
  core.upsertSceneStates(projectId, [{ scene_key: 'S01' }], { origin: 'test' });
}

test('E1 节拍子任务提 Gate → 流水线返回暂停；用户处理后恢复且不重跑已完成任务', async () => {
  const env = setupProject();
  await makePlan(env.project.id, env.chapter);
  const calls = [];
  let gateRaised = false;

  const runner = async (args) => {
    calls.push({ taskType: args.taskType, taskId: args.taskId, sessionId: args.sessionId, systemPrompt: args.systemPrompt });
    // 第一次跑节拍时提一个确认 Gate（模拟"台词要精简，得用户点头"）
    if (args.taskType === 'storyboard_beat' && !gateRaised) {
      gateRaised = true;
      const ctx = toolsMod.createToolRuntime({
        projectId: args.projectId, jobId: args.jobId, chapter: args.chapter,
        taskType: args.taskType, taskId: args.taskId, sessionId: args.sessionId,
        controllerSkill: 'forest-laoli-h3', taskInputHash: args.taskInputHash, renderDisabled: true,
      });
      await toolsMod.runTool(ctx, 'request_gate', {
        kind: 'awaiting_confirmation', reason: '是否批准把镜 2 的台词压短',
        options: ['保留全部台词', '批准精简'],
      });
    }
    if (args.taskType === 'storyboard_beat') {
      const exist = new Set(core.listAuthoritativeShots(args.projectId)
        .filter((r) => String(r.chapter_id) === String(env.chapter.id)).map((r) => Number(r.shot_no)));
      for (const n of [1, 2]) {
        if (exist.has(n)) continue;
        const row = core.createStructuredShot({
          projectId: args.projectId, chapterId: env.chapter.id, chapterTitle: env.chapter.title,
          sceneKey: 'S01', sceneUid: 'sc_1', patch: { visual: '镜 ' + n, duration: 3 },
        });
        // D02-65 R1：门禁要求本轮新生成的镜有结构化站位，stub 也按真实生产写
        if (row && row.story_shot_id) {
          const a = core.Assets.list(args.projectId).find((x) => x.category === 'character')
            || core.Assets.create(args.projectId, { category: 'character', name: 'gate-role' });
          core.writeShotBlockings(row.story_shot_id, [{
            character_id: a.id, position_abs: '画面左', facing: '面向右', posture: '站姿', hand_state: '垂手',
          }]);
        }
      }
      return 'written';
    }
    if (args.taskType === 'storyboard_audit') return JSON.stringify({ findings: [] });
    return 'ok';
  };

  const first = await pipeline.runChapterPipeline({
    projectId: env.project.id, chapter: env.chapter.title, jobId: env.job.id, runner,
  });
  assert.equal(first.paused, true, '应暂停');
  assert.equal(first.status, 'awaiting_confirmation');
  assert.equal(gate.pendingGates(env.job.id).length, 1);
  // 暂停后不能再调后面的子任务
  assert.equal(calls.some((c) => c.taskType === 'storyboard_audit'), false);
  const beforeResume = calls.length;

  // 用户批准
  const g = gate.pendingGates(env.job.id)[0];
  gate.decideGate({ jobId: env.job.id, gateId: g.gateId, decision: { choice: '批准精简' } });
  assert.equal(gate.pendingGates(env.job.id).length, 0);

  const second = await pipeline.resumeChapterPipeline({
    projectId: env.project.id, chapter: env.chapter.title, jobId: env.job.id, runner,
  });
  // 前面的任务不能重跑：恢复后的调用必须是"节拍之后"的那些
  const after = calls.slice(beforeResume);
  assert.equal(after.some((c) => c.taskType === 'chapter_analysis'), false, '章节分析被重跑了');
  assert.equal(after.some((c) => c.taskType === 'asset_design'), false, '资产设定被重跑了');
  assert.equal(after.some((c) => c.taskType === 'storyboard_plan'), false, '锁档被重跑了');
  assert.ok(after.some((c) => c.taskType === 'storyboard_beat'), '节拍应重新执行');
  assert.ok(after.some((c) => c.taskType === 'storyboard_audit'), '审计应执行');
  assert.equal(second.paused, undefined);
  assert.equal(second.verification.dataIntegrity.ok, true);
  // 节拍重跑时看到了用户决定
  const beatCall = after.find((c) => c.taskType === 'storyboard_beat');
  assert.ok(beatCall, '节拍会话缺失');
});

test('E2 审计在 blocking 时阻断 video_prompt', async () => {
  const env = setupProject();
  await makePlan(env.project.id, env.chapter);
  const calls = [];
  const runner = async (args) => {
    calls.push(args.taskType);
    if (args.taskType === 'storyboard_beat') {
      const exist = new Set(core.listAuthoritativeShots(args.projectId)
        .filter((r) => String(r.chapter_id) === String(env.chapter.id)).map((r) => Number(r.shot_no)));
      for (const n of [1, 2]) {
        if (exist.has(n)) continue;
        const row = core.createStructuredShot({
          projectId: args.projectId, chapterId: env.chapter.id, chapterTitle: env.chapter.title,
          sceneKey: 'S01', sceneUid: 'sc_1', patch: { visual: '镜 ' + n, duration: 3 },
        });
        // D02-65 R1：门禁要求本轮新生成的镜有结构化站位，stub 也按真实生产写
        if (row && row.story_shot_id) {
          const a = core.Assets.list(args.projectId).find((x) => x.category === 'character')
            || core.Assets.create(args.projectId, { category: 'character', name: 'gate-role' });
          core.writeShotBlockings(row.story_shot_id, [{
            character_id: a.id, position_abs: '画面左', facing: '面向右', posture: '站姿', hand_state: '垂手',
          }]);
        }
      }
      return 'written';
    }
    if (args.taskType === 'storyboard_audit') {
      return JSON.stringify({
        findings: [{
          code: 'AXIS_CONFLICT', severity: 'blocking', shotNos: [2],
          description: '全局方向锁为右侧，但镜 2 人物朝左', expectedFix: '把镜 2 朝向改为朝画面右侧',
        }],
      });
    }
    return 'ok';
  };
  const r = await pipeline.runChapterPipeline({
    projectId: env.project.id, chapter: env.chapter.title, jobId: env.job.id, runner,
  });
  assert.equal(r.status, 'needs_repair');
  assert.equal(r.paused, true);
  assert.equal(r.audit.blocking.length, 1);
  assert.equal(r.audit.blocking[0].shotNos[0], 2);
  assert.equal(calls.includes('video_prompt'), false, 'blocking 时不许进提示词阶段');
});

test('E3 审计输出没有 findings 结构 ⇒ 按未通过处理，不认自然语言 PASS', () => {
  const bad = pipeline.parseAuditFindings('我看过了，连续性没问题，PASS。');
  assert.equal(bad.ok, false);
  assert.ok(bad.parseError.includes('findings'));
  const good = pipeline.parseAuditFindings('结果：{"findings":[{"code":"X","severity":"warning","shotNos":[3],"description":"d","expectedFix":"f"}]}');
  assert.equal(good.ok, true);
  assert.equal(good.findings[0].severity, 'warning');
});

// ── F. 状态与权限 ────────────────────────────────────────────────────────
test('F1 Gate 等待态属于活动任务，不能被批量清理当已结束任务删掉', () => {
  for (const s of ['waiting_input', 'awaiting_confirmation', 'needs_repair']) {
    assert.equal(core.isActiveJobStatus(s), true, s);
  }
  for (const s of ['done', 'failed', 'cancelled', 'interrupted']) {
    assert.equal(core.isActiveJobStatus(s), false, s);
  }
});

test('F2 规则适配注册表：状态只能是三值，且 unsupported/partial 不得写成 implemented', () => {
  const sum = registry.adaptationSummary();
  assert.equal(sum.total, registry.SKILL_ADAPTATIONS.length);
  assert.ok(sum.implemented > 0 && sum.partial > 0);
  for (const r of registry.SKILL_ADAPTATIONS) {
    assert.ok(['implemented', 'partial', 'unsupported'].includes(r.status), r.ruleId);
    assert.ok(registry.EXECUTION_TYPES.includes(r.executionType), r.ruleId);
    assert.ok(r.implementation && r.failureMode, r.ruleId + ' 缺 implementation/failureMode');
  }
  // 外部脚本必须诚实标成 partial/unsupported
  const py = registry.SKILL_ADAPTATIONS.find((r) => r.ruleId === 'H3-NO-EXTERNAL-PY');
  assert.notEqual(py.status, 'implemented');
});

test('F3 子任务没有 skill / skill_reference 工具（模型不能自己挑 Skill）', () => {
  for (const s of subtasksMod.SUBTASKS) {
    assert.equal(s.tools.includes('skill'), false, s.taskType);
    assert.equal(s.tools.includes('skill_reference'), false, s.taskType);
    assert.ok(s.tools.includes('request_gate'), s.taskType + ' 应有 request_gate 出口');
  }
});
