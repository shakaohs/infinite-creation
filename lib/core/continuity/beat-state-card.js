// 确定性连续性状态卡（D02-65 P1 §5.5）
//
// 状态卡**不是**模型总结，而是从已确认的数据库记录里提取的事实：
//   story_shots（画面/机位/时长） + shot_blockings（人物位置/朝向/手部/事务）
//   + scene_states（场次基线与固定物） + shot_assets（资产绑定）
//
// 三条规矩：
//   ① 每个字段都必须能指回来源表；缺失就写 null 并进 `unknowns`，绝不用模型补全。
//   ② 不含任何推断：不判断"他应该往左走"，只陈述"他现在在画左、面向右"。
//   ③ 只读：本模块不写任何表。
import { getDb } from '../db.js';

const BLOCKING_FIELDS = [
  'position_abs', 'anchor_object', 'behind_object', 'facing', 'gaze_target',
  'posture', 'hand_state', 'current_task', 'in_frame',
];

function sceneBaseline(db, projectId, sceneKey) {
  if (!sceneKey) return null;
  const row = db.prepare(
    'SELECT scene_key, scene_id, axis_lock, fixtures, entries, coord_system, time_of_day FROM scene_states WHERE project_id = ? AND scene_key = ?',
  ).get(projectId, sceneKey);
  if (!row) return null;
  const json = (v, fallback) => { try { return JSON.parse(v || ''); } catch { return fallback; } };
  return {
    scene_key: row.scene_key,
    scene_id: row.scene_id || '',
    axis_lock: json(row.axis_lock, null),
    fixtures: json(row.fixtures, []),
    entries: json(row.entries, {}),
    coord_system: json(row.coord_system, null),
    time_of_day: row.time_of_day || '',
  };
}

function assetsOfShot(db, shotId) {
  const rows = db.prepare('SELECT role, asset_id FROM shot_assets WHERE shot_id = ? ORDER BY role, order_no').all(shotId);
  const ids = [...new Set(rows.map((r) => r.asset_id))];
  const nameOf = new Map();
  if (ids.length) {
    const q = db.prepare('SELECT id, name, category FROM assets WHERE id = ?');
    for (const id of ids) {
      const a = q.get(id);
      if (a) nameOf.set(id, { name: a.name, category: a.category });
    }
  }
  const byRole = {};
  for (const r of rows) {
    const a = nameOf.get(r.asset_id);
    (byRole[r.role] = byRole[r.role] || []).push({ id: r.asset_id, name: a ? a.name : r.asset_id, category: a ? a.category : '' });
  }
  return byRole;
}

/**
 * 提取"某一镜结束时"的连续性状态卡。
 *
 * @param {{projectId:string, chapterId:string, beforeShotNo?:number, targetSceneKey?:string}} p
 *   `beforeShotNo` = 下一节拍的起始镜号；状态卡取"该号之前最后一个镜"。
 *   `targetSceneKey` = **下一节拍自己的场景身份**。给了就做真实比较：
 *     不同场景 ⇒ 不继承上一场景的人物空间状态（只给新场景基线 + 明确原因）。
 *     没给 ⇒ 不猜，返回 `scene_verified:false`，让调用方知道"继承未经验证"。
 * @returns {object}
 */
export function buildStateCardAt({ projectId, chapterId, beforeShotNo = Number.POSITIVE_INFINITY, targetSceneKey = '' }) {
  const db = getDb();
  const shot = db.prepare(
    'SELECT id, shot_no, scene_key, scene_id, visual_content, cam_note, shot_size, cam_direction, movement, story_duration, dialogue, narration'
      + ' FROM story_shots WHERE chapter_id = ? AND shot_no < ? ORDER BY shot_no DESC LIMIT 1',
  ).get(chapterId, Number(beforeShotNo));

  if (!shot) {
    return {
      available: false,
      reason: '本节拍之前没有任何已写入的镜（起幅无继承，只能按锁档的 anchors 起）',
      source: { shot: 'story_shots' },
    };
  }

  // ── 场景身份判定（D02-65 P1-2 R1 §三 / R2 任务 B）────────────────────
  // 同场景才允许继承人物空间状态；换场次就必须按新场景基线重建。
  // 这是后端判断，不能只靠模型读 inherit_rule 自觉。
  // R2 收紧：**未验证 = 不许给**。以前 target 缺失时只标 scene_verified:false 却照样
  // 返回 characters/actions，等于把旧场景的站位递给了模型（换场次时直接写错）。
  const target = String(targetSceneKey || '').trim();
  const prevScene = String(shot.scene_key || '');

  // ① 目标场景未提供：不猜，也不交出上一镜的任何空间状态
  if (!target) {
    return {
      available: false,
      scene_verified: false,
      reason: '调用方未提供本节拍的目标场景身份（scene_key），无法证明与上一镜同场景 —— '
        + '不继承上一镜的人物位置/朝向/手部状态，请按本节拍自己的场次基线重建站位',
      previous_scene_key: prevScene,
      target_scene_key: '',
      source: { shot: 'story_shots' },
    };
  }

  // ② 上一镜场景身份缺失：不能认定为同场景（空 == 空 不等于同一场景，那只是两个未知）
  if (!prevScene) {
    const nextBaseline = sceneBaseline(db, projectId, target);
    return {
      available: false,
      scene_verified: false,
      reason: '上一镜（镜 ' + shot.shot_no + '）没有 scene_key，无法证明与本节拍「' + target + '」同场景 —— '
        + '不继承其人物空间状态，须按新场景基线重建站位',
      previous_scene_key: '',
      target_scene_key: target,
      target_scene: nextBaseline,
      unknowns: nextBaseline ? [] : ['目标场景「' + target + '」没有 scene_states 基线'],
      source: { shot: 'story_shots', scene: 'scene_states' },
    };
  }

  // ③ 场景切换：不带任何上一场景的空间状态过去
  if (target !== prevScene) {
    const nextBaseline = sceneBaseline(db, projectId, target);
    return {
      available: false,
      reason: '场景切换：上一镜在「' + prevScene + '」，本节拍在「' + target + '」——'
        + '不得继承上一场景的人物位置/朝向/手部状态，须按新场景基线重建站位',
      scene_changed: true,
      scene_verified: true,
      previous_scene_key: prevScene,
      target_scene_key: target,
      target_scene: nextBaseline,
      unknowns: nextBaseline ? [] : ['目标场景「' + target + '」没有 scene_states 基线'],
      source: { shot: 'story_shots', scene: 'scene_states' },
    };
  }

  const sceneVerified = true;

  const unknown = [];
  const blockingRows = db.prepare(
    'SELECT character_id, ' + BLOCKING_FIELDS.join(', ') + ' FROM shot_blockings WHERE shot_id = ? ORDER BY character_id',
  ).all(shot.id);

  const charName = db.prepare('SELECT name FROM assets WHERE id = ?');
  const characters = blockingRows.map((b) => {
    const nm = charName.get(b.character_id);
    const out = {
      character_id: b.character_id,
      name: nm ? nm.name : b.character_id,
      in_frame: Number(b.in_frame) === 0 ? false : true,
    };
    for (const f of BLOCKING_FIELDS) {
      if (f === 'in_frame') continue;
      const v = b[f] == null ? '' : String(b[f]);
      out[f] = v || null;
      if (!v) unknown.push((out.name || b.character_id) + '.' + f);
    }
    if (!nm) unknown.push('character_id=' + b.character_id + ' 在 assets 里查不到名字');
    return out;
  });

  if (!blockingRows.length) {
    unknown.push('本镜没有任何 shot_blockings 行（站位事实缺失，不能由模型补造）');
  }

  const scene = sceneBaseline(db, projectId, shot.scene_key);
  if (!scene) unknown.push('scene_key=' + (shot.scene_key || '(空)') + ' 没有场次基线');

  // 动作：来自 shot_actions（真实落库的动作记录；没有就明确为空，不推断）
  const actions = db.prepare(
    'SELECT id, actor_id, action_type, is_primary, t_from, t_to, end_state, follow_through, recovery FROM shot_actions WHERE shot_id = ? ORDER BY t_from, id',
  ).all(shot.id).map((a) => ({
    action_id: a.id,
    actor_id: a.actor_id || '',
    action_type: a.action_type || '',
    is_primary: Number(a.is_primary) === 1,
    t_from: Number(a.t_from) || 0,
    t_to: Number(a.t_to) || 0,
    end_state: (() => { try { return JSON.parse(a.end_state || '{}'); } catch { return null; } })(),
    follow_through: a.follow_through || '',
    recovery: a.recovery || '',
  }));

  const card = {
    available: true,
    // 场景继承是否**经过后端比较**（false = 调用方没给目标场景，继承未经验证）
    scene_verified: sceneVerified,
    previous_scene_key: prevScene,
    target_scene_key: target || '',
    // 来自 story_shots（真实落库值，不是模型自报）
    shot: {
      shot_no: shot.shot_no,
      scene_key: shot.scene_key || '',
      scene_id: shot.scene_id || '',
      visual_content: shot.visual_content || '',
      cam_note: shot.cam_note || '',
      shot_size: shot.shot_size || '',
      cam_direction: shot.cam_direction || '',
      movement: shot.movement || '',
      story_duration: Number(shot.story_duration) || 0,
    },
    scene,
    characters,
    actions,
    assets: assetsOfShot(db, shot.id),
    // 明确未知项：模型不许替数据库补全
    unknowns: unknown,
    source: {
      shot: 'story_shots',
      characters: 'shot_blockings',
      actions: 'shot_actions',
      scene: 'scene_states',
      assets: 'shot_assets',
      note: '确定性提取，无模型总结；null 表示数据库里没有该事实',
    },
  };
  return card;
}

/**
 * 面向提示词的紧凑形态：只保留"下一段必须继承"的事实，避免把整卡塞进上下文。
 */
export function compactStateCard(card) {
  if (!card || !card.available) return card || { available: false };
  return {
    available: true,
    scene_verified: card.scene_verified,
    previous_scene_key: card.previous_scene_key,
    target_scene_key: card.target_scene_key,
    shot_no: card.shot.shot_no,
    scene_key: card.shot.scene_key,
    scene_id: card.shot.scene_id,
    shot_size: card.shot.shot_size,
    cam_direction: card.shot.cam_direction,
    movement: card.shot.movement,
    visual_content: card.shot.visual_content,
    cam_note: card.shot.cam_note,
    axis_lock: card.scene ? card.scene.axis_lock : null,
    // 场景基线里会影响下一拍调度的事实：固定物、入口、坐标系、时间
    scene: card.scene ? {
      scene_key: card.scene.scene_key,
      fixtures: card.scene.fixtures,
      entries: card.scene.entries,
      coord_system: card.scene.coord_system,
      time_of_day: card.scene.time_of_day,
    } : null,
    characters: card.characters.map((c) => ({
      name: c.name, in_frame: c.in_frame, position: c.position_abs, anchor: c.anchor_object,
      behind: c.behind_object, facing: c.facing, gaze: c.gaze_target, posture: c.posture,
      hand: c.hand_state, task: c.current_task,
    })),
    actions: (card.actions || []).map((a) => ({
      actor: a.actor_id, type: a.action_type, is_primary: a.is_primary,
      t_from: a.t_from, t_to: a.t_to, end_state: a.end_state,
      follow_through: a.follow_through, recovery: a.recovery,
    })),
    unknowns: card.unknowns,
    // 继承规则写成数据，避免每一处调用各自解释"要不要继承"
    inherit_rule: '仅当本节拍仍属同一 scene_key 时，才可继承上面的 position/anchor/facing/hand；'
      + '换场次时必须按新场次基线重建站位，不得把上一场景的人物位置带过去。'
      + (card.scene_verified
        ? ''
        : '（本次未提供目标场景，后端未做场景比较 —— 继承未经验证，若已换场次必须忽略上述人物位置。）'),
    source: card.source,
  };
}
