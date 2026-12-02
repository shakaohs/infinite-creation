// D02-63 阶段一：只优化结构，不删规则
//
// 这组用例守两件事：
//   ① 规则一份都没少（注入文件数/字符数与全量口径一致）—— 谁将来想偷偷精简，这里会红
//   ② 稳定块在前、动态信息在后，同任务字节可复现，plan/beat 共享 ≥99% 前缀
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const ROOT = path.resolve(import.meta.dirname, '..');
process.env.IC_DATA_DIR = process.env.IC_DATA_DIR || fs.mkdtempSync(path.join(os.tmpdir(), 'ic-prefix-'));
delete process.env.DATABASE_URL; delete process.env.IC_DB; delete process.env.IC_DB_SQLITE_PATH;

const pkgMod = await import(pathToFileURL(path.join(ROOT, 'lib/agent/skill-package.js')).href);
const promptMod = await import(pathToFileURL(path.join(ROOT, 'lib/agent/subtask-prompt.js')).href);
const subtasks = await import(pathToFileURL(path.join(ROOT, 'lib/agent/agent-subtasks.js')).href);

const META = { videoModel: 'h3', chapter: '第1章 · 门口' };
const build = (taskType, videoModel = 'h3', meta = META) => {
  const pkg = pkgMod.loadSkillPackage({ videoModel, taskType });
  return { pkg, sys: promptMod.buildSubtaskSystemPrompt({ taskType, pkg, meta: { ...meta, videoModel } }) };
};
function sharedPrefix(a, b) {
  const n = Math.min(a.length, b.length);
  let i = 0;
  while (i < n && a.charCodeAt(i) === b.charCodeAt(i)) i += 1;
  return i;
}

test('P1 规则一份不少：H3 分镜仍是「总控正文 + 八份必读」，Seedance 仍是六份 + 阶段正文', () => {
  const h3 = pkgMod.loadSkillPackage({ videoModel: 'h3', taskType: 'storyboard_beat' });
  const refsH3 = h3.skillFiles.filter((f) => f.includes('/references/'));
  assert.equal(refsH3.length, 8, 'H3 分镜必读必须仍是 8 份');
  for (const r of subtasks.H3_STORYBOARD_REFS) {
    assert.ok(h3.skillFiles.includes('forest-laoli-h3/references/' + r), '缺规则：' + r);
  }
  assert.ok(h3.skillFiles.includes('forest-laoli-h3/SKILL.md'), '总控正文不能少');

  const sd = pkgMod.loadSkillPackage({ videoModel: 'seedance25', taskType: 'storyboard_beat' });
  const refsSd = sd.skillFiles.filter((f) => f.includes('/references/'));
  assert.equal(refsSd.length, 6, 'Seedance 分镜必读必须仍是 6 份');
  assert.ok(sd.skillFiles.includes('sd-storyboard-engine/SKILL.md'), '阶段正文不能少');
  assert.ok(sd.skillFiles.includes('short-drama-director/SKILL.md'), '总控正文不能少');
});

test('P2 注入字符数 = 各文件字符数之和（没有截断、没有摘要顶替）', () => {
  for (const t of ['storyboard_beat', 'video_prompt', 'chapter_analysis']) {
    const pkg = pkgMod.loadSkillPackage({ videoModel: 'h3', taskType: t });
    const sumRefs = pkg.referenceDocuments.reduce((n, d) => n + d.chars, 0);
    // 框架适配若没被 reference 覆盖，是单独内联注入的（不在 skillDocuments 里），要一起算
    const inlineAdapter = pkg.frameworkAdapter && !pkg.frameworkAdapter.fromController && !pkg.frameworkAdapter.deduped
      ? pkg.frameworkAdapter.chars : 0;
    const sumSkills = pkg.skillDocuments.reduce((n, d) => n + d.chars, 0) + inlineAdapter;
    assert.equal(pkg.chars.refs, sumRefs, t + ' 的 reference 字符数对不上');
    assert.equal(pkg.chars.skill, sumSkills, t + ' 的 Skill 正文字符数对不上');
    // 每份文件都带 sha，可追溯
    for (const d of [...pkg.skillDocuments, ...pkg.referenceDocuments]) {
      assert.match(String(d.sha256), /^[0-9a-f]{64}$/, d.path + ' 缺 sha256');
    }
  }
});

test('P3 plan 与 beat 共享 ≥99% 前缀（同阶段同规则，缓存能命中）', () => {
  for (const vm of ['h3', 'seedance25']) {
    const plan = build('storyboard_plan', vm).sys;
    const beat = build('storyboard_beat', vm).sys;
    const sp = sharedPrefix(plan, beat);
    assert.ok(sp / beat.length >= 0.99,
      vm + ' plan/beat 共享前缀只有 ' + (sp / beat.length * 100).toFixed(1) + '%，结构调整被破坏');
  }
});

test('P4 动态信息排在规则之后（改章节名不打碎规则前缀）', () => {
  const a = build('storyboard_beat').sys;
  const lastRef = a.lastIndexOf('/references/');
  assert.ok(a.lastIndexOf('【本次章节】') > lastRef, '章节名必须排在规则块之后');
  assert.ok(a.lastIndexOf('【项目视频模型】') > lastRef, '视频模型必须排在规则块之后');
  assert.ok(a.lastIndexOf('【本次任务】') > lastRef, '任务定义排在规则之后（同阶段任务才能共享前缀）');

  // 换章节 → 只有尾部不同
  const b = build('storyboard_beat', 'h3', { videoModel: 'h3', chapter: '第9章 · 别处' }).sys;
  assert.ok(sharedPrefix(a, b) >= lastRef, '换章节名不该影响规则前缀');
});

test('P5 同一任务、同一输入，两次构造字节一致（缓存前缀可命中）', () => {
  const p1 = build('storyboard_beat').sys;
  const p2 = build('storyboard_beat').sys;
  assert.equal(p1, p2);
  // 不同 taskType 但同阶段：稳定块应当复用同一对象（同一字符串）
  const planPkg = pkgMod.loadSkillPackage({ videoModel: 'h3', taskType: 'storyboard_plan' });
  const beatPkg = pkgMod.loadSkillPackage({ videoModel: 'h3', taskType: 'storyboard_beat' });
  assert.deepEqual(planPkg.skillFiles, beatPkg.skillFiles, 'plan/beat 注入清单应完全一致');
});

test('P6 user 输入不再重复抄规则路径（无意义重复上下文已去掉）', () => {
  const u = promptMod.buildSubtaskUserInput({ taskType: 'storyboard_beat', snapshot: { a: 1 }, injectedCount: 9 });
  assert.equal(u.includes('/references/'), false, 'user 消息里不该再出现规则路径');
  assert.ok(u.includes('9 份规则'), '应告诉模型规则已提供（不列路径也要有说明）');
});

test('P7 工具池顺序稳定：按规范定义列表过滤，不按白名单书写顺序重排', async () => {
  const tools = await import(pathToFileURL(path.join(ROOT, 'lib/agent/tools.js')).href);
  const canon = tools.TOOL_DEFINITIONS.map((t) => t.function.name);
  assert.equal(new Set(canon).size, canon.length, '工具定义有重名（会导致顺序不确定）');

  // 静态护栏：服务端必须沿用「按 TOOL_DEFINITIONS 过滤」这一条路径。
  // 若有人改成先按白名单顺序拼数组、或按字母排序，工具顺序就会随任务抖动，缓存与行为都不稳。
  const src = fs.readFileSync(path.join(ROOT, 'lib/agent/openclaude-agent.js'), 'utf8');
  assert.match(
    src,
    /TOOL_DEFINITIONS\.filter\(\(t\) => allowedTools\.includes\(t\.function\.name\)\)/,
    '工具池必须由 TOOL_DEFINITIONS 过滤产出（保持规范顺序）',
  );
  // 白名单里的名字都必须真实存在（拼错会让工具池少一个，且不报错）
  for (const s of subtasks.SUBTASKS) {
    for (const t of s.tools) assert.ok(canon.includes(t), s.taskType + ' 里的工具 ' + t + ' 不存在');
  }
});
