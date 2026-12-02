// D02-65 R2 任务 A：set_storyboard 的 actions → shot_actions 真实落库
//
// 重点不是"能写进去"，而是：
//   ① 写后逐条读回（数量/角色/类型/时间），模型返回 JSON ≠ 库里有行；
//   ② 角色必须是本镜真实角色引用、时间必须在本镜时长内 —— 不合法整批回滚；
//   ③ 与时间轴语义不一致时报出来（不静默）；
//   ④ 纯对白/静止镜不被强迫造动作；显式空数组才是"清空"。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const ROOT = path.resolve(import.meta.dirname, '..');
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'ic-r2-actions-'));
process.env.IC_DATA_DIR = TMP;
process.env.IC_CONFIG = path.join(TMP, 'config.json');
delete process.env.DATABASE_URL; delete process.env.IC_DB; delete process.env.IC_DB_SQLITE_PATH;

const core = await import(pathToFileURL(path.join(ROOT, 'lib/core/index.js')).href);
const tools = await import(pathToFileURL(path.join(ROOT, 'lib/agent/tools.js')).href);
const subtasks = await import(pathToFileURL(path.join(ROOT, 'lib/agent/agent-subtasks.js')).href);
const sceneState = await import(pathToFileURL(path.join(ROOT, 'lib/core/scene-state.js')).href);

const BLOCKING = '阿宁（门内左侧 · 门框边 · 玄关墙 · 面向右 · 站姿 · 手头：拎伞）；老周（沙发右侧 · 沙发右端 · 墙面 · 面向左 · 坐姿 · 手头：抬眼）';

let CUR = '';
function setup() {
  const p = core.createUserProject({ name: 'r2-actions-' + Date.now() });
  CUR = p.id;
  core.setStructuredSpec(p.id, true);
  const ch = core.Chapters.list(p.id)[0];
  core.Chapters.update(ch.id, { title: '第1章', script: '【第1场｜夜｜客厅】\n阿宁：还没睡？' });
  core.Assets.create(p.id, { category: 'character', name: '阿宁' });
  core.Assets.create(p.id, { category: 'character', name: '老周' });
  sceneState.upsertSceneStates(p.id, [{ scene_key: 'S01' }], { origin: 'test' });
  const dir = path.join(core.projectDir(p.id), 'context');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'storyboard-plan.json'), JSON.stringify({
    '第1章': {
      chapter: '第1章', mode: 'Ref2VA', aspect: '16:9', base: 'BASE_LIVE', assetMode: 'M1', seam: 'hard_cut',
      anchors: { positions: ['阿宁：画面左'], directions: ['门在画面左'], furniture: [], doors: '' },
      beats: [{ id: 'b1', emotion: '试探', type: '递进', intensity: 4, durationSec: 8, shotRange: '1-2', beatFunction: '钩子' }],
    },
  }, null, 2));
  const job = core.Jobs.create({ projectId: p.id, type: 'stage' });
  const refs = subtasks.requiredRefsFor('storyboard_beat', 'h3');
  const injected = refs.refs.map((r) => refs.skill + '/references/' + r);
  const ctx = tools.createToolRuntime({ projectId: p.id, jobId: job.id, chapter: '第1章', toolSet: '', injectedRefs: injected });
  return { p, ch, job, ctx };
}

const shot = (idx, over) => ({
  idx, chapter: '第1章', scene_name: 'S01', duration: 4, characters: ['阿宁', '老周'],
  visual: '客厅。', dialogue: '', narration: '', ...over,
});

// 动作表没有 project_id，只能经 story_shots 反查：必须按项目过滤，否则测试之间会互相串
const actionsOf = () => core.getDb().prepare(
  'SELECT a.* FROM shot_actions a JOIN story_shots s ON s.id = a.shot_id WHERE s.project_id = ? ORDER BY a.t_from',
).all(CUR);
const shotsOf = (chId) => core.getDb().prepare('SELECT * FROM story_shots WHERE chapter_id = ? ORDER BY shot_no').all(chId);

test('A1 合法动作：写进 shot_actions，读回值与提交一致', async () => {
  const { p, ch, ctx } = setup();
  const out = await tools.runTool(ctx, 'set_storyboard', {
    chapter: '第1章',
    shots: [shot(1, {
      sub_shots: '0-2s 阿宁推门进来\n2-4s 「还没睡？」',
      blocking: BLOCKING,
      actions: [{ actor: '阿宁', action_type: 'locomotion', is_primary: true, t_from: 0, t_to: 2, end_state: { position: '门内左侧' } }],
    })],
  });
  const rows = actionsOf();
  assert.equal(rows.length, 1, '必须真的落库一行');
  assert.equal(rows[0].action_type, 'locomotion');
  assert.equal(Number(rows[0].t_from), 0);
  assert.equal(Number(rows[0].t_to), 2);
  assert.equal(Number(rows[0].is_primary), 1);
  assert.match(rows[0].end_state, /门内左侧/);
  assert.match(out, /shot_actions/);
  assert.match(out, /逐条读回复核 1 条/);
});

test('A2 action_type 不在权威枚举 ⇒ 抛错整批回滚（不留半成品镜）', async () => {
  const { ch, ctx } = setup();
  await assert.rejects(
    () => tools.runTool(ctx, 'set_storyboard', {
      chapter: '第1章',
      shots: [shot(1, {
        sub_shots: '0-4s 阿宁推门进来', blocking: BLOCKING,
        actions: [{ actor: '阿宁', action_type: 'dance', t_from: 0, t_to: 2 }],
      })],
    }),
    /ACTION_TYPE_INVALID|不在权威枚举/,
  );
  assert.equal(shotsOf(ch.id).length, 0, '镜也不该留下（同一事务回滚）');
  assert.equal(actionsOf().length, 0);
});

test('A3 动作角色不属于本镜 ⇒ 阻断（不猜资产 id）', async () => {
  const { ch, ctx } = setup();
  await assert.rejects(
    () => tools.runTool(ctx, 'set_storyboard', {
      chapter: '第1章',
      shots: [shot(1, {
        sub_shots: '0-4s 阿宁推门进来', blocking: BLOCKING,
        actions: [{ actor: '路人甲', action_type: 'locomotion', t_from: 0, t_to: 2 }],
      })],
    }),
    /ACTION_ACTOR_UNRESOLVED|无法对应到本镜角色/,
  );
  assert.equal(shotsOf(ch.id).length, 0);
});

test('A4 动作时间超出本镜时长 ⇒ 阻断', async () => {
  const { ch, ctx } = setup();
  await assert.rejects(
    () => tools.runTool(ctx, 'set_storyboard', {
      chapter: '第1章',
      shots: [shot(1, {
        sub_shots: '0-4s 阿宁推门进来', blocking: BLOCKING,
        actions: [{ actor: '阿宁', action_type: 'locomotion', t_from: 0, t_to: 9 }],
      })],
    }),
    /ACTION_TIME_OUT_OF_RANGE|超出本镜时长/,
  );
  assert.equal(shotsOf(ch.id).length, 0);
});

test('A5 动作只落在台词切片 ⇒ 明确报出（不静默通过）', async () => {
  const { ctx } = setup();
  const out = await tools.runTool(ctx, 'set_storyboard', {
    chapter: '第1章',
    shots: [shot(1, {
      sub_shots: '0-2s 「还没睡？」\n2-4s 阿宁转身',
      blocking: BLOCKING,
      actions: [{ actor: '阿宁', action_type: 'expression', t_from: 0, t_to: 2 }],
    })],
  });
  assert.match(out, /ACTION_IN_DIALOGUE_ONLY|只落在台词切片/);
  assert.equal(actionsOf().length, 1, '这是审核级问题，不阻断写入');
});

test('A6 纯对白镜不写 actions：允许，但有 action 时间片时会点名', async () => {
  const { ctx } = setup();
  const out = await tools.runTool(ctx, 'set_storyboard', {
    chapter: '第1章',
    shots: [shot(1, { sub_shots: '0-2s 「还没睡？」\n2-4s 「嗯。」', blocking: BLOCKING })],
  });
  assert.equal(actionsOf().length, 0, '不允许强迫生成虚假动作');
  assert.ok(!/没有结构化动作行/.test(out), '纯台词镜不该被点名');

  const out2 = await tools.runTool(ctx, 'set_storyboard', {
    chapter: '第1章',
    shots: [shot(2, { sub_shots: '0-2s 阿宁推门进来\n2-4s 站定', blocking: BLOCKING })],
  });
  assert.match(out2, /有时间轴 action 片但没有结构化动作行/);
});

test('A7 局部更新不动动作；显式空数组才清空', async () => {
  const { ctx } = setup();
  await tools.runTool(ctx, 'set_storyboard', {
    chapter: '第1章',
    shots: [shot(1, {
      sub_shots: '0-2s 推门\n2-4s 站定', blocking: BLOCKING,
      actions: [{ actor: '阿宁', action_type: 'locomotion', t_from: 0, t_to: 2 }],
    })],
  });
  assert.equal(actionsOf().length, 1);

  // 只改台词（不带 actions 键）⇒ 动作必须保留
  await tools.runTool(ctx, 'set_storyboard', {
    chapter: '第1章', shots: [shot(1, { dialogue: '还没睡？', blocking: BLOCKING })],
  });
  assert.equal(actionsOf().length, 1, '局部更新不得意外清空动作');

  // 显式空数组 ⇒ 清空
  await tools.runTool(ctx, 'set_storyboard', {
    chapter: '第1章', shots: [shot(1, { blocking: BLOCKING, actions: [] })],
  });
  assert.equal(actionsOf().length, 0, '显式空数组才清空');
});
