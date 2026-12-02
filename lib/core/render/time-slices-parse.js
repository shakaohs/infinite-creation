// `sub_shots` 自由文本时间轴 ↔ `story_shots.time_slices` 结构化切片（D02-65 P1 第二批）
//
// 架构决定（用户已定，方案 A）：**`time_slices` 是 Stage 3 唯一权威时间轴**，
// 不新增 `sub_shots` 列、不新建专用表、不在 legacy 与 stage3 各存一份独立权威。
//
// 转换方向只有两条：
//   写入：模型给的 `sub_shots` 文本 → 解析校验 → `time_slices`（相对本镜起点 0）
//   投影：`time_slices` → 可读时间轴文本（写进 legacy `shots.sub_shots`，供提示词侧读取）
//
// 时间语义：
//   `from/to` 都是**本镜内**的相对秒（不是全片时间），与 `story_duration` 对齐。
//   段级时间轴由投影时按各镜时长累加偏移组合，解析器不负责跨镜拼接。
//
// 三条不许让步：
//   ① 任何一行时间解析不出 ⇒ 整体报错，**不允许只解析前几行就当成功**。
//   ② 越界/重叠/断档/首尾不覆盖 ⇒ 报错，不允许模型补段。
//   ③ `what` 保留原始描述全文（不截断、不摘要），台词不做任何改写。
import { ENUMS } from '../validate/enums.js';

export const TIME_SLICE_KINDS = Object.freeze(
  (ENUMS && ENUMS['time_slices.kind'] && ENUMS['time_slices.kind'].values) || ['action', 'hold', 'dialogue'],
);

export function timeSliceError(code, message, detail = {}) {
  const e = new Error(message);
  e.code = code;
  e.detail = detail;
  return e;
}

const EPS = 0.001;

/** 把 `mm:ss(.d)` / `ss(.d)` / `2s` / `2秒` 统一成秒；无法识别返回 null */
export function toSeconds(raw) {
  const s = String(raw ?? '').trim().replace(/[sS秒]$/, '');
  if (!s) return null;
  if (/^\d+:\d{1,2}(?:\.\d+)?$/.test(s)) {
    const [m, sec] = s.split(':');
    return Number(m) * 60 + Number(sec);
  }
  if (!/^\d+(?:\.\d+)?$/.test(s)) return null;
  return Number(s);
}

const RANGE_RE = /^\s*(?:\[|【|\()?\s*(\d+(?::\d{1,2})?(?:\.\d+)?)\s*(?:s|S|秒)?\s*(?:-|–|—|~|～|至|到)\s*(\d+(?::\d{1,2})?(?:\.\d+)?)\s*(?:s|S|秒)?\s*(?:\]|】|\))?\s*[｜|:：、,，]?\s*(.*)$/;

const DIALOGUE_RE = /(台词|对白|口语|念白|voice\s*over|VO\b|说[：:]|道[：:]|<d>|「[^」]{1,40}」|“[^”]{1,40}”)/i;
const NARRATION_RE = /(旁白|画外音|内心独白|o\.s\.|\bOS\b|\bVO\b)/i;
const HOLD_RE = /(静止|不动|停住|定格|凝视|静默|沉默|停留|保持|hold|freeze|pause|blank)/i;
// 说话人前缀：「阿宁：…」「老周: …」；排除"镜头/画面/景别"这类栏位名
const SPEAKER_RE = /^([^\s：:]{1,10})\s*[：:]\s*\S/;
const NON_SPEAKER = new Set(['镜头', '机位', '画面', '景别', '运镜', '时间', '地点', '场景', '备注', '音效', '音乐', '字幕', '色调', '光影', '重音', '人声']);
const ACTION_VERB_RE = /(推|拉|走|跑|坐|站|起|转|抬|低|伸|收|握|放|拿|递|接|靠|倚|蹲|扑|退|进|挥|点|摇|闭|睁|笑|皱眉|迈|跨|俯|仰|侧身|回头|拎|扶|按|拽|拍|扔)/;

/** 秒数的精确表示：去掉多余尾零，但**不四舍五入**（1.25 不许变成 1.3） */
export function fmtSec(n) {
  const v = Number(n);
  if (!Number.isFinite(v)) return '0';
  return String(Number(v.toFixed(6)));
}

/**
 * 依据文本判定 kind；只有明确命中才给 dialogue/hold，其余按 action 并标注可信度。
 * @returns {{kind:string, by:'keyword'|'explicit'|'default', confidence:'high'|'medium'|'low'}}
 */
export function classifyKind(what) {
  const t = String(what || '').trim();

  if (NARRATION_RE.test(t)) return { kind: 'dialogue', by: 'keyword', confidence: 'high' };  // 旁白也要口播
  const sp = t.match(SPEAKER_RE);
  if (sp && !NON_SPEAKER.has(sp[1])) return { kind: 'dialogue', by: 'keyword', confidence: 'high' };
  if (DIALOGUE_RE.test(t)) return { kind: 'dialogue', by: 'keyword', confidence: 'high' };
  if (HOLD_RE.test(t)) return { kind: 'hold', by: 'keyword', confidence: 'high' };
  // 没命中任何明确规则：按 action，但要看有没有动作迹象决定可信度
  return { kind: 'action', by: 'default', confidence: ACTION_VERB_RE.test(t) ? 'medium' : 'low' };
}

/**
 * 解析 sub_shots 文本。
 *
 * @param {string} text
 * @param {{duration?:number}} opt 本镜 story_duration（用于越界与覆盖校验；缺失则只做内部一致性检查）
 * @returns {{slices:Array<{from:number,to:number,kind:string,what:string,kindSource:string}>, issues:Array<object>}}
 */
export function parseSubShots(text, { duration = 0 } = {}) {
  const raw = String(text || '');
  const lines = raw.split(/\r?\n/).map((x) => x.trim()).filter(Boolean);
  const slices = [];
  const issues = [];

  if (!lines.length) return { slices: [], issues: [{ code: 'EMPTY', message: 'sub_shots 为空' }] };

  lines.forEach((line, i) => {
    // 允许行首带镜号或项目符号：「镜1｜0-2s …」「- 0-2s …」「1) 0-2s …」
    // 注意：编号分隔符只认「) ）、」，**不含小数点** —— 否则 `1.5秒-4秒` 会被当成"1."的列表编号。
    const cleaned = line.replace(/^\s*(?:[-*•]|镜号?\s*\d+\s*[｜|]?|\d+\s*[)）、]\s*[｜|]?)\s*/, '');
    const m = cleaned.match(RANGE_RE);
    if (!m) {
      issues.push({ code: 'TIME_UNPARSEABLE', line: i + 1, message: '这一行没有可识别的时间区间：' + line.slice(0, 80) });
      return;
    }
    const from = toSeconds(m[1]);
    const to = toSeconds(m[2]);
    let rest = String(m[3] || '').trim();
    // `formatSlices` 的产物形如 `0.0-2.0s｜action｜推门`：第三段开头是 kind，必须读回，
    // 否则 round-trip 会把 kind 并进 what（实测踩到）。
    let kindOverride = '';
    const km = rest.match(/^(action|hold|dialogue)\s*[｜|]\s*/i);
    if (km) { kindOverride = km[1].toLowerCase(); rest = rest.slice(km[0].length).trim(); }
    const what = rest;
    if (from == null || to == null) {
      issues.push({ code: 'TIME_UNPARSEABLE', line: i + 1, message: '时间码无法换算成秒：' + m[1] + '-' + m[2] });
      return;
    }
    if (!(to > from)) {
      issues.push({ code: 'TIME_INVERTED', line: i + 1, message: `结束时间必须大于起始（${from} → ${to}）` });
      return;
    }
    if (!what) {
      issues.push({ code: 'WHAT_EMPTY', line: i + 1, message: '这一行只有时间没有内容（what 不能为空）' });
      return;
    }
    const c = kindOverride ? { kind: kindOverride, by: 'explicit', confidence: 'high' } : classifyKind(what);
    slices.push({ from, to, kind: c.kind, what, kindSource: c.by, kindConfidence: c.confidence });
    if (c.confidence === 'low') {
      issues.push({ code: 'KIND_UNCERTAIN', severity: 'warning', line: i + 1, message: '这一行看不出是动作/静止/台词，kind 已按 action 兜底（需人工确认）：' + what.slice(0, 60) });
    }
  });

  if (issues.length) return { slices, issues };

  const orderIssues = validateSlices(slices, { duration });
  return { slices, issues: orderIssues };
}

/**
 * 校验切片序列：首尾覆盖、连续、无重叠、不越界。
 * @returns {Array<{code:string,message:string,detail?:object}>}
 */
export function validateSlices(slices, { duration = 0 } = {}) {
  const out = [];
  if (!Array.isArray(slices) || !slices.length) {
    out.push({ code: 'SLICES_EMPTY', message: '没有可用的时间切片' });
    return out;
  }
  for (let i = 0; i < slices.length; i += 1) {
    const s = slices[i];
    if (!Number.isFinite(s.from) || !Number.isFinite(s.to) || s.to <= s.from) {
      out.push({ code: 'SLICE_INVALID', message: `第 ${i + 1} 段区间非法：${s.from}-${s.to}` });
    }
    if (!TIME_SLICE_KINDS.includes(s.kind)) {
      out.push({ code: 'SLICE_KIND_INVALID', message: `第 ${i + 1} 段 kind 不在正式枚举内：${s.kind}` });
    }
    if (!String(s.what || '').trim()) {
      out.push({ code: 'SLICE_WHAT_EMPTY', message: `第 ${i + 1} 段没有内容` });
    }
    if (i > 0) {
      const prev = slices[i - 1];
      const gap = s.from - prev.to;
      if (gap > EPS) {
        out.push({
          code: 'SLICE_GAP', message: `第 ${i} 段与第 ${i + 1} 段之间断档 ${gap.toFixed(2)}s（不允许留空由模型补）`,
          detail: { at: prev.to, next: s.from },
        });
      } else if (gap < -EPS) {
        out.push({
          code: 'SLICE_OVERLAP', message: `第 ${i} 段与第 ${i + 1} 段时间重叠 ${Math.abs(gap).toFixed(2)}s`,
          detail: { prev_to: prev.to, next_from: s.from },
        });
      }
    }
  }
  const d = Number(duration) || 0;
  if (d > 0) {
    if (Math.abs(slices[0].from) > EPS) {
      out.push({ code: 'SLICE_NOT_FROM_ZERO', message: `时间轴必须从 0s 起（当前 ${slices[0].from}s）` });
    }
    const tail = slices[slices.length - 1].to;
    if (Math.abs(tail - d) > EPS) {
      out.push({
        code: 'SLICE_NOT_COVER_END',
        message: `时间轴必须覆盖到镜长 ${d}s（当前结束 ${tail}s）；不允许留尾由模型补段`,
        detail: { duration: d, end: tail },
      });
    }
  }
  return out;
}

/**
 * 严格解析：任何 issue 都抛错。调用方（写入路径）据此回滚，避免部分落库。
 */
export function parseSubShotsOrThrow(text, { duration = 0 } = {}) {
  const r = parseSubShots(text, { duration });
  // KIND_UNCERTAIN 是"需人工确认"的提示，不是结构错误：它不该让写入失败，
  // 否则模型只要写了一句非典型描述就全被拒。结构/时间问题（无 severity 或 blocking）才阻断。
  const blockingIssues = r.issues.filter((x) => x.severity !== 'warning');
  if (blockingIssues.length) {
    const head = blockingIssues.slice(0, 4).map((x) => (x.line ? '第' + x.line + '行：' : '') + x.message).join('；');
    throw timeSliceError(
      'SUB_SHOTS_INVALID',
      '段内时间轴无法转成结构化切片（不允许部分解析后写库）：' + head,
      { issues: blockingIssues, warnings: r.issues.filter((x) => x.severity === 'warning'), text: String(text || '').slice(0, 500) },
    );
  }
  return r.slices;
}

/** 结构化切片 → 单镜可读文本（`0.0-2.0s｜action｜描述`），供投影与提示词读取 */
export function formatSlices(slices) {
  if (!Array.isArray(slices) || !slices.length) return '';
  return slices.map((s) => {
    const from = Number(s.from) || 0;
    const to = Number(s.to) || 0;
    return fmtSec(from) + '-' + fmtSec(to) + 's｜' + String(s.kind || 'action') + '｜' + String(s.what || '');
  }).join('\n');
}

/**
 * 段级时间轴：把段内各镜的 time_slices 按镜序拼接，**保留镜号**并把时间换算成段内绝对时间。
 * 这是投影给提示词侧的形态（不是再存一份权威）。
 *
 * @param {Array<{shot_no:number, story_duration:number, time_slices:any}>} rows
 */
export function formatSegmentTimeline(rows) {
  const list = Array.isArray(rows) ? rows : [];
  const out = [];
  let offset = 0;
  for (const r of list) {
    const dur = Number(r.story_duration) || 0;
    let slices = r.time_slices;
    if (typeof slices === 'string') { try { slices = JSON.parse(slices || '[]'); } catch { slices = []; } }
    if (!Array.isArray(slices) || !slices.length) {
      offset += dur;
      continue;
    }
    for (const s of slices) {
      const from = (Number(s.from) || 0) + offset;
      const to = (Number(s.to) || 0) + offset;
      out.push('镜' + (r.shot_no ?? '?') + '｜' + fmtSec(from) + '-' + fmtSec(to) + 's｜'
        + String(s.kind || 'action') + '｜' + String(s.what || ''));
    }
    offset += dur;
  }
  return out.join('\n');
}

/**
 * 反向还原（round-trip 校验用）：把单镜可读文本解析回切片。
 * 与 formatSlices 必须互为逆运算（时间四舍五入到 0.1s）。
 */
export function parseFormattedSlices(text) {
  return parseSubShots(text, {});
}
