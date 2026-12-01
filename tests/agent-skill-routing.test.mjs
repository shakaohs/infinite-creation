// D02-60-R2 §2.8：老李 Skill 固定路由（服务端定死，禁止 fallback 与自由加载）
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const ROOT = path.resolve(import.meta.dirname, '..');
process.env.IC_DATA_DIR = process.env.IC_DATA_DIR || fs.mkdtempSync(path.join(os.tmpdir(), 'ic-skill-'));

const router = await import(pathToFileURL(path.join(ROOT, 'lib/agent/skill-router.js')).href);
const subtasks = await import(pathToFileURL(path.join(ROOT, 'lib/agent/agent-subtasks.js')).href);

test('H3 项目：总控 = forest-laoli-h3，提示词阶段不碰 sd-feed-engine', () => {
  const b = router.resolveSkillBundle({ videoModel: 'h3', stage: 'feed', refSkill: 'forest-laoli-h3', refs: ['h3-format.md'], refSkill2: '' });
  assert.equal(b.controllerSkill, 'forest-laoli-h3');
  assert.equal(b.stageSkill, 'forest-laoli-h3');
  assert.equal(b.stageSkill.includes('sd-feed-engine'), false);
  assert.deepEqual(b.referenceFiles, ['forest-laoli-h3/references/h3-format.md']);
  assert.equal(b.skillSource, 'repo');
  assert.ok(b.skillVersion['forest-laoli-h3']);
});

test('Seedance 项目：总控 = short-drama-director，提示词走 sd-feed-engine', () => {
  for (const vm of ['seedance25', 'seedance20']) {
    const b = router.resolveSkillBundle({ videoModel: vm, stage: 'feed', refSkill: 'short-drama-director', refs: ['model-adapters.md'] });
    assert.equal(b.controllerSkill, 'short-drama-director');
    assert.equal(b.stageSkill, 'sd-feed-engine');
    assert.deepEqual(b.referenceFiles, ['short-drama-director/references/model-adapters.md']);
  }
});

test('H3 三层全部用 forest-laoli-h3（不得混入 sd-* 子技能）', () => {
  for (const stage of ['script', 'asset', 'storyboard', 'feed', 'audit']) {
    const b = router.resolveSkillBundle({ videoModel: 'h3', stage });
    assert.equal(b.controllerSkill, 'forest-laoli-h3', stage);
    assert.equal(b.stageSkill, 'forest-laoli-h3', stage + ' 不该走 sd-*');
    assert.equal(b.track, 'h3');
  }
});

test('Seedance 三层用各自 sd-* 子技能，总控固定 short-drama-director', () => {
  const cases = { script: 'sd-script-engine', asset: 'sd-asset-engine', storyboard: 'sd-storyboard-engine', feed: 'sd-feed-engine' };
  for (const [stage, skill] of Object.entries(cases)) {
    const b = router.resolveSkillBundle({ videoModel: 'seedance25', stage });
    assert.equal(b.stageSkill, skill, stage);
    assert.equal(b.controllerSkill, 'short-drama-director', stage);
    assert.equal(b.track, 'seedance');
  }
});

test('打戏只在明确类型时才条件叠加，不默认全量加载', () => {
  const plain = router.resolveSkillBundle({ videoModel: 'h3', stage: 'storyboard' });
  assert.deepEqual(plain.conditionalSkills, []);
  assert.equal(router.resolveSkillBundle({ videoModel: 'h3', stage: 'storyboard', combatKind: 'real' }).conditionalSkills[0], 'sd-real-engine');
  assert.equal(router.resolveSkillBundle({ videoModel: 'h3', stage: 'storyboard', combatKind: 'wuxia' }).conditionalSkills[0], 'sd-combat-engine');
  assert.equal(router.resolveSkillBundle({ videoModel: 'h3', stage: 'storyboard', combatKind: 'xuanhuan' }).conditionalSkills[0], 'sd-xuanhuan-engine');
  assert.throws(() => router.resolveSkillBundle({ videoModel: 'h3', stage: 'storyboard', combatKind: 'nope' }), /未知打戏类型/);
});

test('未知/缺失视频模型 fail-closed（不许默认成 H3）', () => {
  assert.throws(() => router.resolveSkillBundle({ videoModel: 'kling', stage: 'feed' }),
    (e) => e.code === 'SKILL_ROUTE_UNKNOWN_MODEL');
  assert.throws(() => router.resolveSkillBundle({ videoModel: '', stage: 'feed' }),
    (e) => e.code === 'SKILL_ROUTE_MODEL_REQUIRED');
  assert.throws(() => router.resolveSkillBundle({ videoModel: 'h3-max', stage: 'feed' }),
    (e) => e.code === 'SKILL_ROUTE_UNKNOWN_MODEL');
});

test('Skill 缺失 / 越界 / reference 缺失都抛错，不回退别的技能', () => {
  assert.throws(() => router.assertLocalSkill('no-such-skill'), (e) => e.code === 'SKILL_ROUTE_MISSING');
  assert.throws(() => router.assertLocalSkill('../etc'), (e) => e.code === 'SKILL_ROUTE_OUTSIDE_REPO');
  assert.throws(() => router.resolveSkillBundle({ videoModel: 'h3', stage: 'feed', refSkill: 'forest-laoli-h3', refs: ['no-such-ref.md'] }),
    (e) => e.code === 'SKILL_ROUTE_REF_MISSING');
});

test('reference 归属按技能全路径判定（同名文件不能跨技能互认）', () => {
  // model-adapters.md 属于 short-drama-director；挂到 forest-laoli-h3 下必须报缺失
  assert.throws(() => router.resolveSkillBundle({ videoModel: 'h3', stage: 'storyboard', refSkill: 'forest-laoli-h3', refs: ['model-adapters.md'] }),
    (e) => e.code === 'SKILL_ROUTE_REF_MISSING');
});

test('创作子任务不再向模型开放 skill / skill_reference', () => {
  for (const t of subtasks.subtaskOrder()) {
    const tools = subtasks.toolsOf(t);
    assert.equal(tools.includes('skill'), false, t + ' 仍可自由加载技能');
    assert.equal(tools.includes('skill_reference'), false, t + ' 仍可自由读 reference');
  }
});

test('H3 剧本/资产层加载自己的分层规则，不加载 sd-*', () => {
  const a = router.resolveSkillBundle({ videoModel: 'h3', stage: 'script', refSkill: 'forest-laoli-h3', refs: ['script-layer.md'] });
  assert.deepEqual(a.referenceFiles, ['forest-laoli-h3/references/script-layer.md']);
  const c = router.resolveSkillBundle({ videoModel: 'h3', stage: 'asset', refSkill: 'forest-laoli-h3', refs: ['asset-layer.md'] });
  assert.deepEqual(c.referenceFiles, ['forest-laoli-h3/references/asset-layer.md']);
});

test('日志摘要可追溯：controller / stage / refs / source', () => {
  const b = router.resolveSkillBundle({ videoModel: 'seedance25', stage: 'storyboard', refSkill: 'short-drama-director', refs: ['model-adapters.md'] });
  const line = router.describeBundle(b);
  assert.ok(line.includes('controller=short-drama-director'));
  assert.ok(line.includes('stage=sd-storyboard-engine'));
  assert.ok(line.includes('source=repo'));
});
