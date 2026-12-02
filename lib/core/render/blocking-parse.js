// 段首站位声明（blocking 文本）→ `shot_blockings` 结构化行（D02-65 P1 第一步）
//
// 为什么必须先做这一层：分镜阶段模型写的 blocking 是"这一段的方位唯一权威"，
// 但它一直只是一段字符串：结构化入口（`writeStructuredStoryboard`）直接把它丢掉，
// 于是 `shot_blockings` 永远为空 —— 提示词阶段读不到既左右关系，状态卡也没有事实来源。
// 这里只做"文本 → 结构化"的确定性解析，不做任何创作判断。
//
// 解析目标是模型实际写出来的形态（真实样本）：
//   阿宁（门内左侧 · 入户门内侧门框边 · 身后为入户门与玄关墙 · 面向右，看向沙发方向 · 站姿，右手拎湿伞 · 手头：把伞尖靠到门边地上）；
//   老周（沙发右侧 · 坐在沙发右端 · 背后为客厅墙面与关闭的阳台门 · 面向左 · 坐姿，双手搭在膝上 · 手头：抬眼看向门口）；
//   轴线锁定：阿宁在画左、老周在画右，机位恒在客厅中线右侧，全段禁越轴；位移仅限：阿宁原位，老周原位
//
// 原则：**解析不出来就报出来**，绝不静默丢弃、也绝不猜一个人物塞进库。
import { shotBlockingError } from './shot-blockings.js';

/** 顶层分句：按中英文分号切，括号内的分号不切 */
export function splitTopLevel(text, seps = ['；', ';']) {
  const out = [];
  let buf = '';
  let depth = 0;
  for (const ch of String(text || '')) {
    if (ch === '（' || ch === '(') depth += 1;
    else if (ch === '）' || ch === ')') depth = Math.max(0, depth - 1);
    if (depth === 0 && seps.includes(ch)) {
      if (buf.trim()) out.push(buf.trim());
      buf = '';
      continue;
    }
    buf += ch;
  }
  if (buf.trim()) out.push(buf.trim());
  return out;
}

const POSTURE_RE = /(站姿|坐姿|蹲姿|躺姿|跪姿|半坐|斜靠|倚|靠着|端坐|侧身站|站着|坐着)/;
const HAND_RE = /(手|拎|握|扶|托|抱|搭|按|举|拿|抓|提|撑|指尖|掌心)/;
const GAZE_RE = /(看向|望向|视线|目光|注视|瞥向)/;
const FACING_RE = /(面向|朝向|面朝|朝|背对|侧对|正对)/;
const TASK_RE = /(手头|正在|事务|动作：)/;
const OUT_OF_FRAME_RE = /(画外|不在画内|不入画|出画)/;
const AXIS_RE = /^(轴线锁定|轴线|位移仅限|机位)/;

/**
 * 把一段 blocking 文本解析成站位行。
 *
 * @param {string} text 模型写的段首站位声明
 * @param {{nameToId?:Record<string,string>}} opt 角色名 → 资产 id（缺失时该角色进 unparsed）
 * @returns {{
 *   rows:Array<object>, unparsed:Array<{segment:string,reason:string}>,
 *   axisLock:string, movement:string, unknownNames:string[]
 * }}
 */
export function parseBlockingText(text, { nameToId = null } = {}) {
  const rows = [];
  const unparsed = [];
  const unknownNames = [];
  const extras = [];
  const map = nameToId && typeof nameToId === 'object' ? nameToId : null;

  const segments = splitTopLevel(text);
  for (const seg of segments) {
    if (AXIS_RE.test(seg)) { extras.push(seg); continue; }

    const m = seg.match(/^([^（(]{1,40})[（(]([\s\S]*)[）)]\s*$/);
    if (!m) {
      unparsed.push({ segment: seg, reason: '不是「角色名（六要素）」形态' });
      continue;
    }
    const name = m[1].trim();
    const body = m[2].trim();
    if (!name || !body) {
      unparsed.push({ segment: seg, reason: '角色名或括号内容为空' });
      continue;
    }
    const characterId = map ? String(map[name] || '') : '';
    if (map && !characterId) {
      unknownNames.push(name);
      unparsed.push({ segment: seg, reason: '角色名不在本镜角色资产里：' + name });
      continue;
    }

    // 先按「·」切六要素，再对每段按逗号细分，最后按语义归类（顺序兜底）
    const parts = body.split(/[·・|｜]/).map((x) => x.trim()).filter(Boolean);
    const tokens = [];
    for (const p of parts) {
      for (const t of p.split(/[，,]/).map((x) => x.trim()).filter(Boolean)) tokens.push(t);
    }

    const row = {
      character_id: characterId,
      position_abs: '',
      anchor_object: '',
      behind_object: '',
      facing: '',
      gaze_target: '',
      posture: '',
      hand_state: '',
      current_task: '',
      in_frame: OUT_OF_FRAME_RE.test(body) ? 0 : 1,
    };

    const leftovers = [];
    for (const t of tokens) {
      if (/^(手头|正在做|动作)[：:]/.test(t) || TASK_RE.test(t)) { row.current_task = row.current_task || t.replace(/^[^：:]*[：:]/, '').trim(); continue; }
      const gm = t.match(/(?:看向|望向|视线|目光|注视|瞥向)([^，,。；;]*)/);
      if (gm) {
        row.gaze_target = row.gaze_target || gm[1].trim();
        const rest = t.replace(/(?:看向|望向|视线|目光|注视|瞥向)[^，,。；;]*/, '').replace(/[，,。；;]+$/, '').trim();
        if (rest && FACING_RE.test(rest)) row.facing = row.facing || rest;
        else if (rest && !row.facing && /(左|右|前|后|上|下)/.test(rest)) row.facing = row.facing || rest;
        continue;
      }
      if (HAND_RE.test(t) && !row.hand_state) { row.hand_state = t; continue; }
      if (POSTURE_RE.test(t) && !row.posture) { row.posture = t; continue; }
      if (FACING_RE.test(t) && !row.facing) { row.facing = t; continue; }
      leftovers.push(t);
    }

    // 位置 / 依托物 / 背景：优先用原始「·」段的前三个（语义最稳定），剩余 tokens 兜底
    const positional = parts.slice(0, 3);
    row.position_abs = positional[0] || leftovers.shift() || '';
    row.anchor_object = positional[1] || leftovers.shift() || '';
    row.behind_object = positional[2] || leftovers.shift() || '';
    // 若前三段里有内容其实被语义归类用掉了（例如第一段就是"站姿"），用 leftover 补空
    if (!row.posture) row.posture = leftovers.find((t) => POSTURE_RE.test(t)) || '';
    if (!row.hand_state) row.hand_state = leftovers.find((t) => HAND_RE.test(t)) || '';
    if (!row.facing) row.facing = leftovers.find((t) => FACING_RE.test(t)) || '';

    if (!row.position_abs && !row.facing && !row.posture) {
      unparsed.push({ segment: seg, reason: '六要素一个都没识别出来（位置/朝向/姿态全空）' });
      continue;
    }
    rows.push(row);
  }

  const axisSeg = extras.find((x) => /^轴线锁定/.test(x)) || '';
  const moveSeg = extras.find((x) => /^位移仅限/.test(x)) || '';
  return { rows, unparsed, unknownNames, axisLock: axisSeg, movement: moveSeg };
}

/**
 * 轴线一致性核对（D02-65 P1-2 §四）：
 * 从「轴线锁定：A 在画左、B 在画右…」里抽取"某人在左/右"，与 `scene_states.axis_lock` 基线比对。
 *
 * 只判**同名角色的左右相反**这一种硬冲突 —— 自由文本做不了完整语义比对，
 * 但"基线说 A 在左、本段说 A 在右"是明确的越轴信号，必须阻断。
 *
 * @param {string} axisText  blocking 里的轴线锁定句
 * @param {string|object} axisLock 场次基线（JSON 字符串或对象）
 * @param {string[]} charNames 本项目角色名（用于只在角色范围内匹配，避免把家具当人）
 * @returns {{ok:boolean, compared:boolean, reason:string, conflicts:Array}}
 */
export function checkAxisConsistency(axisText, axisLock, charNames = []) {
  const decl = String(axisText || '');
  if (!decl.trim()) return { ok: true, compared: false, reason: '本段没有写轴线锁定句', conflicts: [] };

  let baselineText = '';
  if (axisLock) {
    if (typeof axisLock === 'string') {
      try {
        const j = JSON.parse(axisLock);
        baselineText = typeof j === 'string' ? j : String(j.line || j.text || '');
      } catch { baselineText = axisLock; }
    } else if (typeof axisLock === 'object') {
      baselineText = String(axisLock.line || axisLock.text || '');
    }
  }
  if (!baselineText.trim()) {
    return { ok: true, compared: false, reason: '场次基线没有 axis_lock，无法核对（已记录）', conflicts: [] };
  }

  const names = (Array.isArray(charNames) ? charNames : []).filter(Boolean).sort((a, b) => b.length - a.length);
  const extract = (text) => {
    const out = new Map();
    for (const name of names) {
      // 「阿宁在画左」「老周位于右侧」「阿宁 在 左」
      const re = new RegExp(name + '\\s*(?:在|位于|站?sitting?在|站于|坐于|处于)?\\s*(?:画面|画|镜头)?\\s*(左|右)', 'g');
      let m;
      while ((m = re.exec(text)) !== null) out.set(name, m[1]);
    }
    return out;
  };
  const d = extract(decl);
  const b = extract(baselineText);
  if (!d.size || !b.size) {
    return {
      ok: true, compared: false,
      reason: '轴线句或基线里没有可解析出的「角色在左/右」陈述，无法核对',
      conflicts: [],
    };
  }

  const conflicts = [];
  for (const [name, side] of d) {
    if (b.has(name) && b.get(name) !== side) {
      conflicts.push({ name, declared: side, baseline: b.get(name) });
    }
  }
  return { ok: conflicts.length === 0, compared: true, reason: '', conflicts };
}

/**
 * 段级站位声明 + **段内变化**（D02-65 P1-2 R1 §五）。
 *
 * 一段（一个生成段）可能包含多个镜。只给首镜的站位，等于告诉提示词"全段人都没动"，
 * 段内合法的走位/换手会被首镜状态覆盖。这里：
 *   · 首镜 → 绝对空间基准（六要素 + 轴线句）；
 *   · 后续镜与首镜逐人逐字段比对，有变化就写「镜N 变化：人物 字段 旧→新」；
 *   · 变化是否有时间轴依据，写在括号里（没有依据的标注"待审核"，不静默当成合法）。
 *
 * @param {Array<{shot_no:number, rows:Array<object>, hasTimeline:boolean}>} shots 按镜序
 * @param {{axisLockText?:string}} opt
 */
export function formatBlockingStatementWithChanges(shots, { axisLockText = '' } = {}) {
  const list = (Array.isArray(shots) ? shots : []).filter((s) => s && Array.isArray(s.rows) && s.rows.length);
  if (!list.length) return '';

  const base = list[0];
  const baseRows = base.rows.slice().sort((a, b) => String(a.character_id).localeCompare(String(b.character_id)));
  const head = formatBlockingStatement(baseRows, { axisLockText });
  const byChar = new Map(baseRows.map((r) => [String(r.character_id), r]));

  const FIELD_LABEL = {
    position_abs: '位置', anchor_object: '依托物', behind_object: '背景', facing: '朝向',
    gaze_target: '视线', posture: '姿态', hand_state: '手部', current_task: '手头事务',
  };
  const changes = [];
  for (const s of list.slice(1)) {
    const diffs = [];
    for (const r of s.rows) {
      const b = byChar.get(String(r.character_id));
      if (!b) {
        diffs.push((r.name || r.character_id) + ' 本段首次出现（' + (r.position_abs || '位置未写') + '）');
        continue;
      }
      for (const f of Object.keys(FIELD_LABEL)) {
        const from = String(b[f] ?? '');
        const to = String(r[f] ?? '');
        if (!to || from === to) continue;
        diffs.push((r.name || r.character_id) + ' ' + FIELD_LABEL[f] + ' ' + (from || '(未写)') + '→' + to);
      }
    }
    if (diffs.length) {
      changes.push('镜' + (s.shot_no ?? '?') + ' 变化：' + diffs.join('；')
        + (s.hasTimeline ? '（依据：本镜时间轴）' : '（⚠ 无时间轴/动作依据，待审核）'));
    }
  }
  return [head, ...changes].filter(Boolean).join('；');
}

/**
 * 结构化站位行 → 老李要求的"段首站位声明"文本（投影用，确定性还原）。
 *
 * 只写进 legacy `shots.blocking`（派生），不回写 stage3 —— 结构化记录仍是唯一权威。
 * 顺序按 character_id 稳定排序：人物先后不承载语义，左右关系由 position/facing 表达。
 *
 * @param {Array<object>} rows shot_blockings 行
 * @param {{axisLockText?:string}} opt 场次基线轴线句（存在才追加）
 */
export function formatBlockingStatement(rows, { axisLockText = '' } = {}) {
  const list = (Array.isArray(rows) ? rows : [])
    .filter((r) => r && (r.position_abs || r.facing || r.posture))
    .slice()
    .sort((a, b) => String(a.character_id).localeCompare(String(b.character_id)));
  if (!list.length) return '';

  const parts = list.map((r) => {
    const six = [];
    if (r.position_abs) six.push(String(r.position_abs));
    if (r.anchor_object) six.push(String(r.anchor_object));
    if (r.behind_object) six.push(String(r.behind_object));
    let facing = String(r.facing || '');
    if (r.gaze_target) facing = facing ? facing + '，看向' + r.gaze_target : '看向' + r.gaze_target;
    if (facing) six.push(facing);
    const postureHand = [];
    if (r.posture) postureHand.push(String(r.posture));
    if (r.hand_state) postureHand.push(String(r.hand_state));
    if (postureHand.length) six.push(postureHand.join('，'));
    if (r.current_task) six.push('手头：' + String(r.current_task));
    const name = r.name || r.character_id;
    return name + '（' + six.join(' · ') + '）';
  });

  if (axisLockText) parts.push('轴线锁定：' + axisLockText);
  return parts.join('；');
}

export function parseBlockingOrThrow(text, opt = {}) {
  const r = parseBlockingText(text, opt);
  if (r.rows.length === 0) {
    throw shotBlockingError(
      'BLOCKING_UNPARSEABLE',
      '段首站位声明无法解析成结构化站位（不允许静默丢弃）：' + (r.unparsed[0]?.reason || '未知原因')
        + '。请按「角色名（位置 · 依托物 · 身后背景物 · 朝向 · 姿态 · 手头事务）」逐人书写',
      { text: String(text || '').slice(0, 500), unparsed: r.unparsed },
    );
  }
  return r;
}
