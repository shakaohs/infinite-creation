// D02-64 · P0 上下文账本（只观测，不改生成行为）
//
// 为什么需要它：此前每次子任务都记 `usage: (out && out.usage) || 'unavailable'`，
// 而 runOpenClaudeAgent 返回的是字符串 ⇒ `.usage` 恒 undefined ⇒ 一条真实 token 都没留下。
// 于是"上下文到底涨在哪里"只能靠猜。本模块只做一件事：把每次模型调用的真实用量与
// 本地分项长度都落下来，且**绝不把字符数冒充成 token**。
//
// 三条不许让步的规则：
//   ① 真实值只有一个来源：provider 通过 SDK 返回的 usage（`stream_event.message_delta.usage`
//      或 `result.usage`）。`assistant.message.usage` 在 OpenAI shim 下恒为 0，禁止取用。
//   ② 估算值一律放在 `estimated` 字段下，并带 `estimator` 版本；不得写进 `usage.*`。
//   ③ 观测失败不得影响生成：任何写盘/解析异常只记 warn，不向上抛。
//
// 落盘分两层：
//   · 明细：`<project>/logs/context-ledger/<jobId>.jsonl`（逐事件 append，进程崩了也在）
//   · 汇总：由调用方写进 `jobs.checkpoint.contextLedger`（只放数字，不放正文）
import fs from 'node:fs';
import path from 'node:path';
import { projectDir } from '../core/config.js';
import { logger } from '../core/logger.js';

/** 估算器版本：改公式必须换版本号，否则历史数据不可比 */
export const ESTIMATOR = 'chars-mixed-1';
export const LEDGER_VERSION = 1;

const CJK = /[\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff\uac00-\ud7af]/g;
const CJK_CHARS_PER_TOKEN = 1.0;      // 中文：1 字 ≈ 1 token（保守，略高估）
const OTHER_CHARS_PER_TOKEN = 3.6;    // 英文/JSON：3.6 字符 ≈ 1 token

/**
 * 文本长度与**估算** token。
 * 只用于分项归因，不代表 provider 计费口径 —— 真实值一律以 usage 为准。
 * @param {string|any} input
 */
export function measure(input) {
  const text = typeof input === 'string' ? input : JSON.stringify(input ?? null);
  const chars = text.length;
  const bytes = Buffer.byteLength(text, 'utf8');
  const cjk = (text.match(CJK) || []).length;
  const other = chars - cjk;
  const estTokens = Math.ceil(cjk / CJK_CHARS_PER_TOKEN + other / OTHER_CHARS_PER_TOKEN);
  return { chars, bytes, cjkChars: cjk, otherChars: other, estTokens, estimator: ESTIMATOR };
}

// ── 进程内注册表：编排器按 sessionId 取本次子会话的汇总（不改变 runner 返回类型）──
const live = new Map();
const done = new Map();

export function ledgerOf(sessionId) {
  return (sessionId && (live.get(sessionId) || done.get(sessionId))) || null;
}
export function summaryOf(sessionId) {
  const l = ledgerOf(sessionId);
  return l ? l.summary() : null;
}
/** 仅测试用：清空注册表 */
export function __clearLedgerRegistry() { live.clear(); done.clear(); }

function safeAppend(file, obj) {
  try {
    fs.appendFileSync(file, JSON.stringify(obj) + String.fromCharCode(10));
  } catch (e) {
    logger.warn('context-ledger 写入失败：' + e.message);
  }
}

/**
 * 开一本账。
 *
 * @param {object} p
 * @param {string} p.projectId
 * @param {string} p.jobId
 * @param {string} p.sessionId
 * @param {string} [p.taskType] 子任务类型（非子任务模式为空）
 * @param {string} [p.taskId]
 * @param {object} [p.request] 本次请求的静态分项（每项传字符串或对象，内部统一 measure）
 *   - skill / toolSchema / taskPrompt / snapshot / systemOther / userPrompt
 * @param {'api-call'|'query'} [p.granularity]
 */
export function openLedger({ projectId, jobId, sessionId, taskType = '', taskId = '', request = {}, runtime = {}, granularity = 'query' } = {}) {
  const dir = projectId ? path.join(projectDir(projectId), 'logs', 'context-ledger') : '';
  const file = dir ? path.join(dir, String(jobId || '_nojob') + '.jsonl') : '';
  if (dir) { try { fs.mkdirSync(dir, { recursive: true }); } catch { /* 观测不阻断 */ } }

  const apiCalls = [];
  const toolResults = [];
  const compactions = [];
  let toolChars = 0;
  let toolEstTokens = 0;
  let runningOutputTokens = 0;
  let resultPayload = null;
  let closed = false;

  const parts = {};
  for (const [k, v] of Object.entries(request || {})) {
    if (v == null) continue;
    // 允许两种入参：原始字符串/对象（现测），或已经 measure 过的结果（不重复测算）。
    // 后者必须识别出来，否则会把"测量结果对象"再序列化一次当文本，算出一个假数字。
    const m = (v && typeof v === 'object' && typeof v.chars === 'number' && typeof v.estTokens === 'number')
      ? v
      : measure(v);
    // 落盘统一用 snake_case，且把"这是估算"写在字段名里（estimated_tokens）
    parts[k] = {
      chars: m.chars, bytes: m.bytes, cjk_chars: m.cjkChars ?? 0, other_chars: m.otherChars ?? 0,
      estimated_tokens: m.estTokens, estimator: ESTIMATOR,
      ...(m.derived ? { derived: m.derived } : {}),
    };
  }

  const header = {
    v: LEDGER_VERSION, kind: 'request', ts: Date.now(),
    projectId, jobId, sessionId, taskType, taskId, granularity, estimator: ESTIMATOR,
    parts,
    partsTotalEst: Object.values(parts).reduce((n, m) => n + m.estimated_tokens, 0),
    runtime,
  };
  if (file) safeAppend(file, header);

  const ledger = {
    projectId, jobId, sessionId, taskType, taskId, file, granularity,
    /** 一次 API 调用记一行。usage 必须是 provider 原样返回的对象。 */
    apiCall({ usage, at = Date.now(), source = 'provider:stream-event', turn = null } = {}) {
      if (!usage || typeof usage !== 'object') return null;
      const inTok = Number(usage.input_tokens ?? 0) || 0;
      const outTok = Number(usage.output_tokens ?? 0) || 0;
      const cacheRead = Number(usage.cache_read_input_tokens ?? 0) || 0;
      const cacheCreate = Number(usage.cache_creation_input_tokens ?? 0) || 0;
      const rec = {
        v: LEDGER_VERSION, kind: 'api_call', at, callIndex: apiCalls.length + 1, turn,
        usage: {
          input_tokens: inTok,
          output_tokens: outTok,
          cache_read_input_tokens: cacheRead,
          cache_creation_input_tokens: cacheCreate,
        },
        provenance: { usage: source },
        // 截止本次调用之前的会话累积（真实 output + 估算回执），用于回答"节拍内部是否持续增长"
        history: {
          est_tokens: runningOutputTokens + toolEstTokens,
          real_output_tokens: runningOutputTokens,
          tool_result_est_tokens: toolEstTokens,
          tool_result_chars: toolChars,
          provenance: 'derived:real-output + estimated-tool-results',
        },
      };
      runningOutputTokens += outTok;
      apiCalls.push(rec);
      if (file) safeAppend(file, rec);
      return rec;
    },

    /** 工具回执：只记长度与估算 token，正文不落账本（正文在 job 日志里） */
    toolResult({ tool, text } = {}) {
      const m = measure(typeof text === 'string' ? text : JSON.stringify(text ?? ''));
      toolChars += m.chars;
      toolEstTokens += m.estTokens;
      const rec = {
        v: LEDGER_VERSION, kind: 'tool_result', at: Date.now(), callIndex: apiCalls.length + 1,
        tool: String(tool || ''), chars: m.chars, bytes: m.bytes,
        estimated: { tokens: m.estTokens, estimator: ESTIMATOR },
      };
      toolResults.push(rec);
      if (file) safeAppend(file, rec);
      return rec;
    },

    /** 压缩事件：即便本轮已关闭自动压缩，仍记录任何来源的 compact_boundary */
    compaction({ before = null, after = null, at = Date.now(), reason = 'sdk:compact_boundary' } = {}) {
      const rec = {
        v: LEDGER_VERSION, kind: 'compaction', at, reason,
        position: { taskType, taskId, callIndex: apiCalls.length + 1 },
        before, after,
      };
      compactions.push(rec);
      if (file) safeAppend(file, rec);
      return rec;
    },

    setGranularity(g) { ledger.granularity = g; },

    /** result 消息：query 级真实汇总（含 provider 自报的 contextWindow） */
    result(payload = {}) {
      const u = payload.usage || null;
      const modelUsage = payload.modelUsage || null;
      let contextWindow = { value: null, source: 'unavailable' };
      if (modelUsage && typeof modelUsage === 'object') {
        const first = Object.values(modelUsage)[0];
        if (first && Number(first.contextWindow) > 0) {
          contextWindow = { value: Number(first.contextWindow), source: 'provider:modelUsage' };
        }
      }
      resultPayload = {
        usage: u ? {
          input_tokens: Number(u.input_tokens ?? 0) || 0,
          output_tokens: Number(u.output_tokens ?? 0) || 0,
          cache_read_input_tokens: Number(u.cache_read_input_tokens ?? 0) || 0,
          cache_creation_input_tokens: Number(u.cache_creation_input_tokens ?? 0) || 0,
        } : null,
        provenance: { usage: 'provider:result' },
        modelUsage, contextWindow,
        numTurns: payload.numTurns ?? null,
        durationMs: payload.durationMs ?? null,
        costUsd: payload.costUsd ?? null,
      };
      ledger.setGranularity(apiCalls.length ? 'api-call' : 'query');
      return resultPayload;
    },

    /** 汇总：只放数字，可直接进 checkpoint */
    summary() {
      const totals = { api_calls: apiCalls.length };
      for (const k of ['input_tokens', 'output_tokens', 'cache_read_input_tokens', 'cache_creation_input_tokens']) {
        totals[k] = apiCalls.reduce((n, c) => n + (c.usage[k] || 0), 0);
      }
      const partsSummary = {};
      for (const [k, m] of Object.entries(parts)) {
        partsSummary[k] = {
          chars: m.chars, bytes: m.bytes, estimated_tokens: m.estimated_tokens, estimator: ESTIMATOR,
          ...(m.derived ? { derived: m.derived } : {}),
        };
      }
      return {
        v: LEDGER_VERSION, estimator: ESTIMATOR, granularity: ledger.granularity,
        projectId, jobId, sessionId, taskType, taskId,
        ledgerFile: file || '',
        request: { parts: partsSummary, parts_total_estimated_tokens: header.partsTotalEst },
        runtime,
        totals,
        toolResults: {
          count: toolResults.length,
          chars: toolChars,
          estimated_tokens: toolEstTokens,
          byTool: toolResults.reduce((m, r) => {
            const k = r.tool || '(unknown)';
            m[k] = m[k] || { count: 0, chars: 0, estimated_tokens: 0 };
            m[k].count += 1; m[k].chars += r.chars; m[k].estimated_tokens += r.estimated.tokens;
            return m;
          }, {}),
        },
        compactions: compactions.map((c) => ({ at: c.at, reason: c.reason, position: c.position })),
        compactionCount: compactions.length,
        result: resultPayload,
        contextWindow: resultPayload ? resultPayload.contextWindow : { value: null, source: 'unavailable' },
        flags: {
          // 明示给后来看数据的人：哪些是真值、哪些是估算，避免再被当成一回事
          real: 'totals.* 与 result.usage（provider 返回）',
          estimated: 'request.parts.*.estimated_tokens 与 toolResults.estimated_tokens（字符启发式）',
          warning: 'assistant.message.usage 在 OpenAI shim 下恒为 0，本账本不使用它',
        },
      };
    },

    /** 收尾：写 summary 行 + 关闭注册 */
    close(payload = {}) {
      if (payload && (payload.usage || payload.modelUsage)) ledger.result(payload);
      const s = ledger.summary();
      if (file) safeAppend(file, { v: LEDGER_VERSION, kind: 'summary', at: Date.now(), summary: s });
      closed = true;
      if (sessionId) { live.delete(sessionId); done.set(sessionId, ledger); }
      return s;
    },
    get closed() { return closed; },
  };

  if (sessionId) live.set(sessionId, ledger);
  return ledger;
}

/**
 * 一次请求的静态分项测量（供编排器在开账前算好）。
 *
 * 注意：`systemOther` 是"system 总量 − 规则正文"的**差值**（同一估算器下相减），
 * 因为规则正文在 system 中不是连续的一段（身份 → 规则 → 任务定义 → 动态信息）。
 * 差值只用于归因，不参与任何真实性判断。
 */
export function measureRequestParts({ systemPrompt = '', skillText = '', userInput = '', snapshot = null, toolSchema = null } = {}) {
  const sys = measure(systemPrompt);
  const skill = measure(skillText || '');
  const otherChars = Math.max(0, sys.chars - skill.chars);
  const otherEst = Math.max(0, sys.estTokens - skill.estTokens);
  return {
    skill,
    systemOther: {
      chars: otherChars,
      bytes: Math.max(0, sys.bytes - skill.bytes),
      cjkChars: 0,
      otherChars,
      estTokens: otherEst,
      estimator: ESTIMATOR,
      derived: 'system-total minus skill',
    },
    toolSchema: toolSchema == null ? null : measure(toolSchema),
    userPrompt: userInput ? measure(userInput) : null,
    snapshot: snapshot == null ? null : measure(snapshot),
    // 注意：不要把 systemTotal 放进返回值 —— 它会作为一个"分项"被 openLedger 再计一次，
    // 导致 parts_total 直接翻倍（D02-64 实测踩到：90985 实际应为 47299）。
  };
}
