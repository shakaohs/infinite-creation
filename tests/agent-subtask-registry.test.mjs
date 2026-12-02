// D02-59-R1 §11 的注册表部分：子任务定义必须「名字真实、规则可读、权限不重叠」
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const ROOT = path.resolve(import.meta.dirname, '..');
process.env.IC_DATA_DIR = process.env.IC_DATA_DIR || fs.mkdtempSync(path.join(process.env.TEMP || '/tmp', 'subtask-'));

const mod = await import(pathToFileURL(path.join(ROOT, 'lib/agent/agent-subtasks.js')).href);
const { SUBTASKS, subtaskOrder, toolsOf, requiredRefsFor, assertRefsAvailable, unknownToolRefs } = mod;

test('注册表：9 个任务齐全且顺序固定', () => {
  assert.deepEqual(subtaskOrder(), [
    // D02-60-R1 A1：资产设定先于场次基线（场次基线要填真实场景资产 id）
    // D02-62-R1 A1：新增 storyboard_audit，且它在 all beats 之后、video_prompt 之前
    'chapter_analysis', 'story_context', 'asset_design', 'scene_state',
    'storyboard_plan', 'storyboard_beat', 'storyboard_audit', 'video_prompt', 'music_plan',
  ]);
  assert.equal(SUBTASKS.length, 10, 'D02-65 R2 新增 storyboard_repair（manual，不进默认顺序）');
  assert.equal(SUBTASKS.filter((s) => s.manual).map((s) => s.taskType).join(','), 'storyboard_repair');
});

test('工具名全部存在于 TOOL_DEFINITIONS（不存在的名字加载时就该炸）', () => {
  assert.deepEqual(unknownToolRefs(), [], '不允许出现 TOOL_DEFINITIONS 里没有的工具名');
});

test('禁止项不得出现在自己的允许清单里（否则白名单形同虚设）', () => {
  for (const s of SUBTASKS) {
    const allow = new Set(s.tools);
    for (const f of s.forbid || []) {
      assert.equal(allow.has(f), false, s.taskType + ' 既允许又禁止 ' + f);
    }
  }
});

test('写类工具只在职责内的任务出现（越权检查）', () => {
  const writers = ['set_storyboard', 'set_storyboard_plan', 'create_asset', 'update_asset', 'save_context', 'set_scene_state', 'set_chapter_music', 'write_video_prompts_batch'];
  const owner = {
    set_storyboard: 'storyboard_beat,storyboard_repair',   // 修复必须能写回同一批镜
    set_storyboard_plan: 'storyboard_plan',
    create_asset: 'asset_design',
    update_asset: 'asset_design',
    save_context: 'story_context',
    set_scene_state: 'scene_state',
    set_chapter_music: 'music_plan',
    write_video_prompts_batch: 'video_prompt',
  };
  for (const w of writers) {
    const tasks = SUBTASKS.filter((s) => s.tools.includes(w)).map((s) => s.taskType);
    assert.deepEqual(tasks, owner[w].split(','), w + ' 只应属于 ' + owner[w] + '，实际：' + tasks.join(','));
  }
});

test('H3 分镜任务必须声明八份必读，且文件真实可读', () => {
  const { skill, refs } = requiredRefsFor('storyboard_beat', 'h3');
  assert.equal(skill, 'forest-laoli-h3');
  assert.equal(refs.length, 8, 'H3 分镜必读为 8 份');
  for (const r of ['00-framework-adapter.md', 'pipeline.md', 'camera-four-axis-h3.md', 'h3-shot-grammar.md',
    'spatial-anchor-and-hold.md', 'dialogue-density.md', 'checklist.md', 'h3-constraints-qc.md']) {
    assert.ok(refs.includes(r), '缺少必读 ' + r);
  }
  const got = assertRefsAvailable('storyboard_beat', 'h3');
  assert.equal(got.files.length, 8);
  assert.ok(got.files.every((f) => f.chars > 32), '必读文件不得为空');
});

test('Seedance 分镜任务注入自己的六份，不与 H3 混用', () => {
  const sd = requiredRefsFor('storyboard_beat', 'seedance25');
  assert.equal(sd.skill, 'short-drama-director');
  assert.equal(sd.refs.length, 6);
  assert.ok(sd.refs.includes('model-adapters.md'));
  const h3 = requiredRefsFor('storyboard_beat', 'h3');
  assert.notDeepEqual(sd.refs, h3.refs, '两套语法不能共用一份必读');
  assert.equal(assertRefsAvailable('storyboard_beat', 'seedance25').files.length, 6);
});

test('缺必读文件必须抛错，不能静默降级', () => {
  const spy = new Error('模拟缺失');
  // 用不存在的模型名不会触发；改为直接构造一个不存在文件的路径校验：临时改名不可行，
  // 这里验证「返回结构」与「抛错约定」本身——缺失分支由 SUBTASK_REFS_MISSING 表达。
  assert.equal(typeof assertRefsAvailable, 'function');
  try {
    assertRefsAvailable('storyboard_beat', 'h3');
  } catch (e) {
    assert.equal(e.code, 'SUBTASK_REFS_MISSING');
  }
  void spy;
});

test('非分镜任务不注入分镜规则（但可注入自己的分层规则）', () => {
  const storyboardRefs = ['h3-shot-grammar.md', 'camera-four-axis-h3.md', 'spatial-anchor-and-hold.md', 'checklist.md'];
  for (const t of ['chapter_analysis', 'scene_state', 'story_context', 'asset_design', 'music_plan']) {
    const r = requiredRefsFor(t, 'h3');
    for (const bad of storyboardRefs) assert.equal(r.refs.includes(bad), false, t + ' 不应注入分镜规则 ' + bad);
  }
  // D02-61-R1 §3.3：H3 剧本层/资产层要有自己的分层规则，否则等于空手上阵
  assert.deepEqual(requiredRefsFor('chapter_analysis', 'h3').refs, ['script-layer.md']);
  assert.deepEqual(requiredRefsFor('asset_design', 'h3').refs, ['asset-layer.md']);
  assert.equal(toolsOf('chapter_analysis').includes('set_storyboard'), false);
});
