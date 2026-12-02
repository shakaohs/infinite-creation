// D02-59-R1 §11：编排器行为（会话隔离 / 工具白名单 / 规则注入 / 节拍分批 / 断点续跑）
// 用 stub runner，不调用真实模型，不消耗额度。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const ROOT = path.resolve(import.meta.dirname, '..');
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'ic-pipe-'));
process.env.IC_DATA_DIR = TMP;
process.env.IC_CONFIG = path.join(TMP, 'config.json');
delete process.env.DATABASE_URL; delete process.env.IC_DB; delete process.env.IC_DB_SQLITE_PATH;

const core = await import(pathToFileURL(path.join(ROOT, 'lib/core/index.js')).href);
const { runChapterPipeline } = await import(pathToFileURL(path.join(ROOT, 'lib/agent/chapter-pipeline.js')).href);

const SCRIPT = [
  '【第1场｜夜｜老宅玄关】',
  '可可（推门进来，回头看门外）：你终于回来了。',
  '西里（从行李箱后探身）：姐姐，我给你留了灯。',
  '【第2场｜夜｜门外台阶】',
  '布丁背对镜头站着，逆光。',
].join('\n');

// D02-65 R1：门禁要求本轮新生成的镜有结构化站位；stub 复用同一个角色资产
const STUB_CHAR = {};
function stubCharacterId(projectId) {
  if (STUB_CHAR[projectId]) return STUB_CHAR[projectId];
  const exist = core.Assets.list(projectId).find((a) => a.category === 'character');
  const a = exist || core.Assets.create(projectId, { category: 'character', name: 'stub-role' });
  STUB_CHAR[projectId] = a.id;
  return a.id;
}
function mkProject() {
  const p = core.createUserProject({ name: 'pipe-' + Date.now() });
  core.setStructuredSpec(p.id, true);
  const ch = core.Chapters.list(p.id)[0];
  core.Chapters.update(ch.id, { title: '第1章 · 门口', script: SCRIPT });
  // 场次基线：D02-62-R1 起全章校验会核 scene_key → scene_states，缺基线属于数据不完整
  core.upsertSceneStates(p.id, [{ scene_key: 'S01' }, { scene_key: 'S02' }], { origin: 'test' });
  return { p, ch: core.Chapters.get(ch.id) };
}

/** 写锁档（等价于 set_storyboard_plan 的落盘效果），两个节拍覆盖镜 1-2 / 3 */
function writePlan(projectId, chapterTitle) {
  const dir = path.join(core.projectDir(projectId), 'context');
  fs.mkdirSync(dir, { recursive: true });
  const plan = {
    [chapterTitle]: {
      chapter: chapterTitle, updatedAt: Date.now(),
      mode: 'Ref2VA', aspect: '16:9', base: 'BASE_LIVE', assetMode: 'M1', seam: 'hard_cut',
      anchors: { positions: ['可可：画面左，面朝右'], directions: ['门在画面右'] },
      beats: [
        { id: 'beat_1', emotion: '重逢', type: '递进', intensity: 6, durationSec: 8, shotRange: '1-2', beatFunction: '钩子' },
        { id: 'beat_2', emotion: '凝固', type: '留白', intensity: 3, durationSec: 5, shotRange: '3', beatFunction: '收束' },
      ],
    },
  };
  fs.writeFileSync(path.join(dir, 'storyboard-plan.json'), JSON.stringify(plan, null, 2));
}

/** stub：记录每次调用；plan 任务写锁档；beat 任务只写自己 shotRange 的镜 */
function makeStub(projectId, ch) {
  const calls = [];
  const runner = async (args) => {
    calls.push({
      taskType: args.taskType, sessionId: args.sessionId, taskId: args.taskId,
      systemPromptChars: args.systemPrompt.length, userInput: args.taskInput,
      toolSet: args.toolSet, injected: args.skillBundle?.injected || [],
      hasHistory: /messages|tool_result/.test(args.taskInput),
    });
    if (args.taskType === 'storyboard_plan') {
      writePlan(projectId, ch.title);
      return '锁档已写';
    }
    if (args.taskType === 'storyboard_beat') {
      const snap = args.taskSnapshot;
      const r = String(snap.beat.shotRange);
      const [from, to] = r.split('-').map(Number);
      // 模拟真实 set_storyboard 的幂等：该镜号已存在就不再插（不重复造镜）
      const exist = new Set(core.listAuthoritativeShots(projectId)
        .filter((r) => String(r.chapter_id) === String(ch.id))
        .map((r) => Number(r.shot_no)));
      for (let n = from; n <= (Number.isFinite(to) ? to : from); n += 1) {
        if (exist.has(n)) continue;
        const row = core.createStructuredShot({
          projectId, chapterId: ch.id, chapterTitle: ch.title,
          sceneKey: 'S0' + (n <= 2 ? 1 : 2), sceneUid: 'u' + (n <= 2 ? 1 : 2),
          patch: { visual: '镜' + n + ' ' + (snap.beat.emotion || ''), duration: 4 },
        });
        // D02-65 R1：分镜门禁要求本轮新生成的镜必须有结构化站位。
        // stub 也要像真实生产一样写，否则测的就不是生产路径。
        if (row && row.story_shot_id) {
          core.writeShotBlockings(row.story_shot_id, [{
            character_id: stubCharacterId(projectId),
            position_abs: '画面左', anchor_object: '门框', facing: '面向右', posture: '站姿', hand_state: '垂手',
          }]);
        }
      }
      return '节拍 ' + r + ' 已写';
    }
    if (args.taskType === 'storyboard_audit') {
      // 审计必须给结构化 findings：自然语言 PASS 会被判为"未通过"（D02-62-R1 §4.3）
      return JSON.stringify({ findings: [] });
    }
    return 'ok:' + args.taskType;
  };
  return { calls, runner };
}

test('一个章节 = 多个独立会话，且互不继承对话', async () => {
  const { p, ch } = mkProject();
  const job = core.Jobs.create({ projectId: p.id, type: 'stage' });
  const { calls, runner } = makeStub(p.id, ch);
  const out = await runChapterPipeline({ projectId: p.id, chapter: ch.title, jobId: job.id, runner });

  const types = calls.map((c) => c.taskType);
  assert.ok(types.includes('chapter_analysis'), '缺少章节分析任务');
  assert.ok(types.filter((t) => t === 'storyboard_beat').length === 2, '两个节拍必须是两次独立调用');

  const ids = calls.map((c) => c.sessionId);
  assert.equal(new Set(ids).size, ids.length, '每次调用必须是新 sessionId');
  assert.ok(ids.every((x) => typeof x === 'string' && x.length >= 8));

  assert.equal(calls.some((c) => c.hasHistory), false, '输入里不得出现历史 messages / tool_result');
  // 节拍 2 的输入里只能有自己的 shotRange，不能带上一节拍的输出
  const beat2 = calls.filter((c) => c.taskType === 'storyboard_beat')[1];
  assert.ok(beat2.userInput.includes('"shotRange": "3"'));
  assert.equal(beat2.userInput.includes('"shotRange": "1-2"'), false);

  assert.equal(out.status, 'done');
  assert.equal(out.verification.shots, 3);
  assert.equal(out.verification.coverageComplete, true);
});

test('工具白名单按任务生效（不是"给全量再劝模型别用"）', async () => {
  const { p, ch } = mkProject();
  const job = core.Jobs.create({ projectId: p.id, type: 'stage' });
  const { calls, runner } = makeStub(p.id, ch);
  await runChapterPipeline({ projectId: p.id, chapter: ch.title, jobId: job.id, runner });

  const by = Object.fromEntries(calls.map((c) => [c.taskType, c]));
  assert.ok(!by.chapter_analysis.toolSet.includes('set_storyboard'), '分析任务不得有写分镜权限');
  assert.ok(by.storyboard_beat.toolSet.includes('set_storyboard'));
  assert.ok(!by.storyboard_beat.toolSet.includes('create_asset'), '写分镜不得顺手建资产');
  assert.ok(by.asset_design.toolSet.includes('create_asset'));
  assert.ok(!by.asset_design.toolSet.includes('set_storyboard'));
});

test('分镜任务真实注入 H3 八份规则（不是只传文件名）', async () => {
  const { p, ch } = mkProject();
  const job = core.Jobs.create({ projectId: p.id, type: 'stage' });
  const { calls, runner } = makeStub(p.id, ch);
  await runChapterPipeline({ projectId: p.id, chapter: ch.title, jobId: job.id, runner });

  const beat = calls.find((c) => c.taskType === 'storyboard_beat');
  // D02-62-R1 §3.2：注入的不再只有 reference，还包括总控/阶段 SKILL.md 正文
  assert.ok(beat.injected.includes('forest-laoli-h3/SKILL.md'), '必须注入 H3 总控正文');
  const refOnly = beat.injected.filter((r) => r.includes('/references/'));
  assert.equal(refOnly.length, 8, 'H3 分镜必须注入 8 份必读规则，实际 ' + refOnly.length);
  assert.ok(beat.injected.some((r) => r.includes('h3-shot-grammar.md')));
  assert.ok(beat.injected.some((r) => r.includes('checklist.md')));
  // 非分镜任务不注入分镜规则（不许把全流程塞进每个子任务）
  const analysis = calls.find((c) => c.taskType === 'chapter_analysis');
  // H3 剧本层注入自己的 script-layer.md，但绝不能带分镜规则
  assert.equal(analysis.injected.some((r) => /h3-shot-grammar|checklist|camera-four-axis/.test(r)), false);
});

test('断点续跑：第二次只跑未完成的，已完成任务不再调模型', async () => {
  const { p, ch } = mkProject();
  const job = core.Jobs.create({ projectId: p.id, type: 'stage' });
  const first = makeStub(p.id, ch);
  await runChapterPipeline({ projectId: p.id, chapter: ch.title, jobId: job.id, runner: first.runner });
  const firstCount = first.calls.length;

  const second = makeStub(p.id, ch);
  const out2 = await runChapterPipeline({ projectId: p.id, chapter: ch.title, jobId: job.id, runner: second.runner });
  assert.ok(second.calls.length < firstCount, '第二次应跳过已完成任务，实际调用 ' + second.calls.length + ' / 首轮 ' + firstCount);
  assert.equal(second.calls.some((c) => c.taskType === 'chapter_analysis'), false, '章节分析不应重跑');
  assert.equal(out2.status, 'done');
});

test('剧本变了：下游任务输入失效（sourceHash 不一致）', async () => {
  const { p, ch } = mkProject();
  const job = core.Jobs.create({ projectId: p.id, type: 'stage' });
  const first = makeStub(p.id, ch);
  await runChapterPipeline({ projectId: p.id, chapter: ch.title, jobId: job.id, runner: first.runner });

  core.Chapters.update(ch.id, { script: SCRIPT + '\n可可：……（新增一拍）' });
  const second = makeStub(p.id, ch);
  await runChapterPipeline({ projectId: p.id, chapter: ch.title, jobId: job.id, runner: second.runner });
  assert.ok(second.calls.some((c) => c.taskType === 'chapter_analysis'), '剧本变化后章节分析必须重跑');
});

test('metrics：真实大小可观测，usage 缺失标 unavailable', async () => {
  const { p, ch } = mkProject();
  const job = core.Jobs.create({ projectId: p.id, type: 'stage' });
  const { runner } = makeStub(p.id, ch);
  const out = await runChapterPipeline({ projectId: p.id, chapter: ch.title, jobId: job.id, runner });
  assert.ok(out.metrics.length >= 6);
  for (const m of out.metrics) {
    assert.ok(m.systemPromptChars > 0 && m.userPromptChars > 0);
    assert.ok(m.sessionId);
    // D02-64：usage 从字符串升级为结构化对象，但"没有真实值就不许编"这条不变。
    assert.equal(m.usage.source, 'unavailable', 'stub 没有真实 usage 时必须标 unavailable，不许换算冒充');
    assert.equal(m.usage.input_tokens, undefined, '不可用状态不得携带任何 token 数字');
    assert.ok(m.usage.reason, '必须说明为什么不可用');
  }
});
