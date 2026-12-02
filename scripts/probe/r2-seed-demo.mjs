// D02-65 R2 验收用测试项目（H3 + Seedance 各一个）—— 写进**真实库**，界面可直接打开。
//
// 走的是生产写入路径（tools.set_storyboard：锁档门禁 → 站位 → 时间轴 → 动作 → 章级投影），
// 不是手写 SQL：这样界面上看到的就是真实链路产出的数据。
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const ROOT = path.resolve(import.meta.dirname, '../..');
const core = await import(pathToFileURL(path.join(ROOT, 'lib/core/index.js')).href);
const tools = await import(pathToFileURL(path.join(ROOT, 'lib/agent/tools.js')).href);
const subtasks = await import(pathToFileURL(path.join(ROOT, 'lib/agent/agent-subtasks.js')).href);
const sceneState = await import(pathToFileURL(path.join(ROOT, 'lib/core/scene-state.js')).href);

const SCRIPT = [
  '【第1场｜夜｜客厅】',
  '阿宁推门进来，收伞，看向沙发上的老周。',
  '阿宁：这么晚还没睡？',
  '老周抬眼，把手里的报纸折起来。',
  '老周：等你。',
  '',
  '【第2场｜夜｜阳台】',
  '阿宁走到阳台门口，停住，回头看客厅。',
].join('\n');

function writePlan(projectId, chapterTitle, beatRange) {
  const dir = path.join(core.projectDir(projectId), 'context');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'storyboard-plan.json'), JSON.stringify({
    [chapterTitle]: {
      chapter: chapterTitle, mode: 'Ref2VA', aspect: '16:9', base: 'BASE_LIVE', assetMode: 'M1', seam: 'hard_cut',
      anchors: {
        positions: ['阿宁：门内左侧', '老周：沙发右端'],
        directions: ['入户门在画面左', '沙发在画面右'],
        furniture: ['沙发', '阳台门'],
        doors: '入户门（左）、阳台门（右后）',
      },
      beats: [{ id: 'b1', emotion: '试探', type: '递进', intensity: 4, durationSec: 12, shotRange: beatRange, beatFunction: '钩子' }],
    },
  }, null, 2));
}

function mkProject(name, videoModel) {
  const p = core.createUserProject({ name, style: '真人写实 · 冷调', video_model: videoModel, video_aspect_ratio: '16:9' });
  core.setStructuredSpec(p.id, true);
  const ch = core.Chapters.list(p.id)[0];
  core.Chapters.update(ch.id, { title: '第1章', script: SCRIPT });
  const aning = core.Assets.create(p.id, { category: 'character', name: '阿宁' });
  const laozhou = core.Assets.create(p.id, { category: 'character', name: '老周' });
  const living = core.Assets.create(p.id, { category: 'scene', name: '客厅' });
  const balcony = core.Assets.create(p.id, { category: 'scene', name: '阳台' });
  sceneState.upsertSceneStates(p.id, [
    { scene_key: '客厅', scene_id: living.id, axis_lock: { line: '阿宁在画左，老周在画右，机位恒在客厅中线右侧，禁越轴' } },
    { scene_key: '阳台', scene_id: balcony.id, axis_lock: { line: '阿宁在画中，机位在她正面偏右' } },
  ], { origin: 'r2-seed' });
  writePlan(p.id, '第1章', '1-4');
  const job = core.Jobs.create({ projectId: p.id, type: 'stage', checkpoint: { chapter: '第1章', subject: '第1章' } });
  const refs = subtasks.requiredRefsFor('storyboard_beat', videoModel.startsWith('seedance') ? 'seedance25' : 'h3');
  const injected = refs.refs.map((r) => refs.skill + '/references/' + r);
  const ctx = tools.createToolRuntime({
    projectId: p.id, jobId: job.id, chapter: '第1章', toolSet: '', injectedRefs: injected,
  });
  return { p, ch, job, ctx, assets: { aning, laozhou, living, balcony } };
}

const shotBase = (idx, over) => ({
  idx, chapter: '第1章', duration: 4, characters: ['阿宁', '老周'],
  visual: '客厅夜景，暖光台灯。', dialogue: '', narration: '', ...over,
});

// ── H3 ─────────────────────────────────────────────────────────────
{
  const { p, ch, ctx } = mkProject('R2 验收 · H3（分镜链路）', 'h3');
  await tools.runTool(ctx, 'set_storyboard', {
    chapter: '第1章',
    shots: [
      shotBase(1, {
        scene_name: '客厅',
        blocking: '阿宁（门内左侧 · 入户门框边 · 身后玄关墙 · 面向右，看向沙发方向 · 站姿，右手拎湿伞 · 手头：把伞尖靠到门边）；老周（沙发右端 · 沙发右侧扶手 · 背后客厅墙面与关闭的阳台门 · 面向左 · 坐姿，双手搭膝 · 手头：抬眼看向门口）；轴线锁定：阿宁在画左、老周在画右，机位恒在客厅中线右侧，全段禁越轴',
        sub_shots: '0-2s 阿宁推门进来，抬手把伞尖靠到门边\n2-4s 「这么晚还没睡？」',
        dialogue: '这么晚还没睡？',
        actions: [{ actor: '阿宁', action_type: 'locomotion', is_primary: true, t_from: 0, t_to: 2, end_state: { position: '门内左侧', hand: '拎湿伞' }, follow_through: '伞尖落地靠稳', recovery: '站定' }],
      }),
      shotBase(2, {
        scene_name: '客厅',
        blocking: '老周（沙发右端 · 沙发右侧扶手 · 背后客厅墙面 · 面向左 · 坐姿，手把报纸折起 · 手头：抬眼）；轴线锁定：阿宁在画左、老周在画右，机位恒在客厅中线右侧，全段禁越轴',
        sub_shots: '0-4s 老周抬眼，把报纸折起来，「等你」',
        dialogue: '等你。',
        actions: [{ actor: '老周', action_type: 'manipulation', is_primary: true, t_from: 0, t_to: 3, end_state: { posture: '坐姿', hand: '报纸折起' }, recovery: '手放回膝上' }],
      }),
      // 场景切换：阳台（不继承客厅站位）
      shotBase(3, {
        scene_name: '阳台',
        blocking: '阿宁（阳台门口 · 门框内侧 · 身后客厅暖光 · 面向外 · 站姿，右手扶门框 · 手头：停住）；轴线锁定：阿宁在画中，机位在她正面偏右',
        sub_shots: '0-2s 阿宁走到阳台门口停住\n2-4s 回头看客厅',
        actions: [{ actor: '阿宁', action_type: 'locomotion', is_primary: true, t_from: 0, t_to: 2, end_state: { position: '阳台门口' } }],
      }),
      // 静止/纯对白镜：不强迫动作
      shotBase(4, {
        scene_name: '阳台',
        blocking: '阿宁（阳台门口 · 门框内侧 · 身后客厅暖光 · 面向外 · 站姿，右手扶门框 · 手头：静止）；轴线锁定：阿宁在画中，机位在她正面偏右',
        sub_shots: '0-4s 静止，留白（无台词无动作）',
      }),
    ],
  });
  console.log('H3 项目：', p.name, p.id, '章节', ch.title);
}

// ── Seedance ───────────────────────────────────────────────────────
{
  const { p, ch, ctx } = mkProject('R2 验收 · Seedance 2.5（分镜链路）', 'seedance25');
  await tools.runTool(ctx, 'set_storyboard', {
    chapter: '第1章',
    shots: [
      shotBase(1, {
        scene_name: '客厅',
        blocking: '阿宁（门内左侧 · 入户门框边 · 身后玄关墙 · 面向右，看向沙发方向 · 站姿，右手拎湿伞 · 手头：把伞尖靠到门边）；老周（沙发右端 · 沙发右侧扶手 · 背后客厅墙面 · 面向左 · 坐姿，双手搭膝 · 手头：抬眼）；轴线锁定：阿宁在画左、老周在画右，机位恒在客厅中线右侧，全段禁越轴；位移仅限：阿宁仅原位，不得走向沙发',
        sub_shots: '0-2s 阿宁推门进来\n2-4s 「这么晚还没睡？」',
        dialogue: '这么晚还没睡？',
        actions: [{ actor: '阿宁', action_type: 'locomotion', is_primary: true, t_from: 0, t_to: 2, end_state: { position: '门内左侧' } }],
      }),
      shotBase(2, {
        scene_name: '客厅',
        blocking: '老周（沙发右端 · 沙发右侧扶手 · 背后客厅墙面 · 面向左 · 坐姿 · 手头：抬眼）；轴线锁定：阿宁在画左、老周在画右，机位恒在客厅中线右侧',
        sub_shots: '0-4s 老周抬眼，「等你」',
        dialogue: '等你。',
        actions: [{ actor: '老周', action_type: 'expression', is_primary: true, t_from: 0, t_to: 2, end_state: { gaze: '看向门口' } }],
      }),
    ],
  });
  console.log('Seedance 项目：', p.name, p.id, '章节', ch.title);
}

console.log('完成：两个项目已写入真实库（固定分镜 + 站位 + 动作 + 时间轴）');
