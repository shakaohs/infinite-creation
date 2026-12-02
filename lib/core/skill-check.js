// 分镜/投喂稿的 Python 机检门禁通道（D02-65 起 fail-closed）。
//
// 无人值守流水线里，LLM 写出的投喂稿由后端 spawn 本地 Python 机检脚本验证（而非让 LLM 执行脚本）。
// 机检脚本随「全流程技能」一起分发（skills/<全流程技能名>/scripts/），按视频模型路由：
//   h3            → forest-laoli-h3/scripts/{h3_lint.py, h3_finalcheck.py}
//   seedance25/20 → short-drama-director/scripts/validate_prompt.py
//
// 本文件在 D02-65 的三处行为变更（都是把"静默放行"改成"明确失败"）：
//   ① 环境不可用（无 Python / 脚本缺失 / 脚本哈希与基线不符 / 缺第三方依赖）→ environment_error，阻断。
//      以前是 SKIP 放行 —— 等于机检在最需要它的时候自动失效。
//   ② 执行异常（启动失败 / 超时 / 退出码 2 / 退出码 3 / 未知退出码）→ execution_error，阻断。
//      以前只有 exitCode===1 才算 FAIL，其余会漏成"通过"。
//   ③ 不再回退到历史目录（storyboard-director / h3-storyboard）的同名脚本：
//      换线后跑到另一套规则上，比不检查更危险。脚本缺失就是 environment_error。
//
// 退出码语义**逐脚本**取自脚本自身说明，不假设统一：
//   h3_lint.py / h3_finalcheck.py : 0=PASS，1=有 FAIL
//   validate_prompt.py            : 0=PASS，1=有 FAIL，2=用法/参数错误，3=非投喂稿件
import fs from 'node:fs';
import path from 'node:path';
import { SKILLS_DIR } from './config.js';
import { logger } from './logger.js';
import {
  checkSkillCheckRuntime, runPython, scriptsOf, skillNameOf, trackOf, ensureSkillCheckRuntime,
} from './skill-check-runtime.js';

// 逻辑线 → 全流程技能名（分镜、提示词、机检必须同源，否则规则和判据会打架）
export const PIPELINE_SKILLS = {
  h3: 'forest-laoli-h3',
  seedance: 'short-drama-director',
};
export function pipelineSkillOf(videoModel) {
  return String(videoModel || 'h3').startsWith('seedance') ? PIPELINE_SKILLS.seedance : PIPELINE_SKILLS.h3;
}

/** 机检判定结果（唯一可用的状态集合） */
export const CHECK_STATUS = Object.freeze({
  PASSED: 'passed',
  QUALITY_FAILED: 'quality_failed',
  ENVIRONMENT_ERROR: 'environment_error',
  EXECUTION_ERROR: 'execution_error',
  WARNING_REVIEW: 'warning_review',
});

/** 每个脚本的真实退出码约定（改脚本时必须同步这里，否则未知码会按执行异常阻断） */
const EXIT_SEMANTICS = {
  'h3_lint.py': { pass: [0], fail: [1] },
  'h3_finalcheck.py': { pass: [0], fail: [1] },
  'validate_prompt.py': { pass: [0], fail: [1], usage: [2], notAFeedDraft: [3] },
};

export function classifyExit(scriptName, r) {
  const sem = EXIT_SEMANTICS[scriptName] || { pass: [0], fail: [1] };
  if (!r || !r.ran) return CHECK_STATUS.EXECUTION_ERROR;
  const code = r.exitCode;
  if (code == null) return CHECK_STATUS.EXECUTION_ERROR;           // 被信号杀死 / 超时
  if ((sem.pass || []).includes(code)) return CHECK_STATUS.PASSED;
  if ((sem.fail || []).includes(code)) return CHECK_STATUS.QUALITY_FAILED;
  if ((sem.usage || []).includes(code)) return CHECK_STATUS.EXECUTION_ERROR;
  if ((sem.notAFeedDraft || []).includes(code)) return CHECK_STATUS.EXECUTION_ERROR;
  return CHECK_STATUS.EXECUTION_ERROR;                             // 未知退出码一律不放行
}

// Seedance 多段稿必须加 --by-segment（脚本说明：整份送检会把三段时长累计成 90s 一段而误判）
function hasMultipleSegments(text) {
  const s = String(text || '');
  const marks = s.match(/段\s*\d+\s*\/\s*\d+/g) || [];
  if (marks.length >= 2) return true;
  const heads = s.match(/=====\s*段\s*\d+/g) || [];
  return heads.length >= 2;
}

/**
 * 跑单个机检脚本。
 * @returns {{name:string,script:string,ran:boolean,exitCode:number|null,status:string,stdout:string,stderr:string,error:string,ms:number,timedOut:boolean}}
 */
export function runSkillCheck(cfg, skillName, scriptName, args, inputText) {
  const env = checkSkillCheckRuntime({ videoModel: skillName === 'short-drama-director' ? 'seedance' : 'h3', cfg });
  if (!env.python.ok) {
    return {
      name: scriptName.replace(/\.py$/, ''), script: scriptName, ran: false, exitCode: null,
      status: CHECK_STATUS.ENVIRONMENT_ERROR, stdout: '', stderr: '', ms: 0, timedOut: false,
      error: '无可用 Python：' + (env.python.error || '未检测到解释器'),
    };
  }
  const scriptPath = path.join(SKILLS_DIR, skillName, 'scripts', scriptName);
  if (!fs.existsSync(scriptPath)) {
    return {
      name: scriptName.replace(/\.py$/, ''), script: scriptName, ran: false, exitCode: null,
      status: CHECK_STATUS.ENVIRONMENT_ERROR, stdout: '', stderr: '', ms: 0, timedOut: false,
      error: '机检脚本不存在：' + scriptPath,
    };
  }
  const r = runPython(env.python.path, scriptPath, args, { inputText, timeoutMs: 60_000 });
  return {
    name: scriptName.replace(/\.py$/, ''), script: scriptName,
    ran: r.ran, exitCode: r.exitCode, status: classifyExit(scriptName, r),
    stdout: r.stdout, stderr: r.stderr, ms: r.ms, timedOut: r.timedOut,
    error: r.timedOut ? '机检脚本超时（60s）' : r.error,
  };
}

// 机检输出摘要：FAIL 行优先、逐条保留，WARN 只留少量样例行。
//
// 两套脚本的输出格式不同，必须都认（实测：只认 Seedance 格式会让 H3 的 FAIL 变成
// "无逐条明细"，模型收到 FAIL 却看不到该改什么）：
//   H3      → `[FAIL] H4  正文含中文` / `[WARN] H7 …` / `[ OK ] …`
//   Seedance→ `[-] FAIL: C1 …` / `[!] WARN: C1b …`
const RE_FAIL_LINE = /^(?:\[-\]\s*FAIL|\[FAIL\])/;
const RE_WARN_LINE = /^(?:\[!\]\s*WARN|\[WARN\])/;
const RE_PASS_LINE = /^(?:\[\+\]|\[ OK \])/;

export function digestCheckOutput(text) {
  const lines = String(text || '').split(/\r?\n/).map((x) => x.trim()).filter(Boolean);
  const fails = lines.filter((x) => RE_FAIL_LINE.test(x));
  const warns = lines.filter((x) => RE_WARN_LINE.test(x));
  const heads = lines.filter((x) => RE_PASS_LINE.test(x)).slice(0, 2);
  const failLines = fails.slice(0, 12).map((x) => (x.length > 320 ? x.slice(0, 320) + '…' : x));
  const warnLines = warns.slice(0, 3).map((x) => (x.length > 140 ? x.slice(0, 140) + '…' : x));
  return [
    ...heads,
    failLines.length ? '【必须修复的 FAIL】\n' + failLines.join('\n') : '【必须修复的 FAIL】无逐条明细（脚本未输出 FAIL 行，见返回码与下方原始输出）',
    fails.length > failLines.length ? '（另有 ' + (fails.length - failLines.length) + ' 条 FAIL 未列出）' : '',
    warnLines.length ? '【WARN · 已记录，按规则审核】\n' + warnLines.join('\n') : '',
  ].filter(Boolean).join('\n').slice(0, 2200);
}

export function countWarns(text) {
  return String(text || '').split(/\r?\n/).filter((x) => RE_WARN_LINE.test(x.trim())).length;
}

/**
 * 绕过开关的护栏（D02-65 §6.5）。
 * 正式生产不得允许绕过机检：必须**双重开关**且非 production 才生效。
 * 单独设 IC_EXPORT_BYPASS_CHECK=1 不再能放行 —— 以前这一条就能让整段稿子带着 FAIL 写库。
 */
export function bypassDecision() {
  if (String(process.env.IC_EXPORT_BYPASS_CHECK || '') !== '1') return { allowed: false, reason: '' };
  if (String(process.env.IC_ALLOW_CHECK_BYPASS || '') !== '1') {
    return {
      allowed: false,
      reason: 'IC_EXPORT_BYPASS_CHECK 已忽略：绕过机检需要 IC_ALLOW_CHECK_BYPASS=1 双重确认，'
        + '且生产环境（NODE_ENV=production）一律禁止',
    };
  }
  if (String(process.env.NODE_ENV || '') === 'production') {
    return { allowed: false, reason: '生产环境禁止绕过机检（IC_EXPORT_BYPASS_CHECK 已忽略）' };
  }
  return { allowed: true, reason: '' };
}

function envDetail(env) {
  const lines = ['机检环境不可用（本次**没有做检查**，不得当作通过）'];
  for (const b of env.blockers || []) lines.push('- [' + b.code + '] ' + b.message);
  if (env.python && env.python.ok) lines.push('（Python：' + env.python.path + ' ' + env.python.version + '，来源 ' + env.python.source + '）');
  return lines.join('\n');
}

/**
 * 按视频模型跑分镜投喂稿的整套机检。
 *
 * @returns {{
 *   ok:boolean, status:string, detail:string,
 *   results:Array, warnings:Array, environment:object|null, bypassRejected?:string
 * }}
 * `ok` 表示「允许继续写入下游」；`status` 表示判定结果。
 * 只有 status=passed / warning_review 时 ok=true —— 环境异常与执行异常一律 ok=false。
 */
export function checkVideoPrompt(cfg, videoModel, shot, promptText) {
  const m = String(videoModel || 'h3');
  const env = checkSkillCheckRuntime({ videoModel: m, cfg });
  if (!env.ok) {
    return {
      ok: false, status: CHECK_STATUS.ENVIRONMENT_ERROR, detail: envDetail(env),
      results: [], warnings: [], environment: env,
    };
  }

  const dur = String(Math.max(1, Math.round(Number(shot?.duration) || 5)));
  const skill = skillNameOf(trackOf(m));
  let results;
  if (trackOf(m) === 'seedance') {
    // 版本按 video_model 锁死（seedance20 → 2.0，其余 2.5），与投喂稿 sys 里的锁卡一致。
    const sdVersion = m === 'seedance20' ? '2.0' : '2.5';
    const args = ['--model', sdVersion];
    if (hasMultipleSegments(promptText)) args.push('--by-segment');
    results = [runSkillCheck(cfg, skill, 'validate_prompt.py', args, promptText)];
  } else {
    results = [
      // --strict-en：把 H4「正文中文」从 WARN 升为 FAIL，镜行正文必须全英文（台词 <d> 除外）。
      runSkillCheck(cfg, skill, 'h3_lint.py', ['--duration', dur, '--strict-en'], promptText),
      runSkillCheck(cfg, skill, 'h3_finalcheck.py', [], promptText),
    ];
  }

  // 交付契约豁免（C31）：老李的 validate_prompt.py 在「像项目文档」的稿上会核销 CT1~CT6 契约
  // （要求同稿附角色四格/场景母版/九宫格/素材接线单）。本框架的资产提示词存在 assets 表里、
  // 参考图编号由工具注入，投喂稿按设计只放七段式正文——这条契约在流水线里恒不成立。
  // 处理：若 FAIL 全部来自 C31 契约，降级为「通过 + 说明」，其余任何 FAIL 仍然拦。
  const c31Only = (r) => {
    if (!r || r.exitCode !== 1) return false;
    const lines = String(r.stdout || '').split(/\r?\n/).map((x) => x.trim()).filter(Boolean);
    const fails = lines.filter((x) => /^\[-\]\s*FAIL/.test(x));
    if (!fails.length) return false;
    return fails.every((x) => /^\[-\]\s*FAIL:\s*(C31|CT\d)/.test(x));
  };
  if (trackOf(m) === 'seedance') {
    results = results.map((r) => (c31Only(r)
      ? {
        ...r, exitCode: 0, status: CHECK_STATUS.PASSED, c31Exempt: true,
        stdout: String(r.stdout || '') + '\n[豁免] C31 交付契约（资产提示词存于项目 assets、编号由工具注入，投喂稿不含资产段）',
      }
      : r));
  }

  const envErrors = results.filter((r) => r.status === CHECK_STATUS.ENVIRONMENT_ERROR);
  const execErrors = results.filter((r) => r.status === CHECK_STATUS.EXECUTION_ERROR);
  const qualityFails = results.filter((r) => r.status === CHECK_STATUS.QUALITY_FAILED);
  const warnCount = results.reduce((n, r) => n + countWarns(r.stdout + '\n' + r.stderr), 0);
  const warnings = results
    .filter((r) => countWarns(r.stdout + '\n' + r.stderr) > 0)
    .map((r) => ({ script: r.script, count: countWarns(r.stdout + '\n' + r.stderr), lines: digestCheckOutput(r.stdout + '\n' + r.stderr) }));

  const detailOf = (list) => list.map((r) => {
    const head = r.name + ' ' + (r.status === CHECK_STATUS.QUALITY_FAILED ? 'FAIL'
      : r.status === CHECK_STATUS.ENVIRONMENT_ERROR ? '环境错误'
        : r.status === CHECK_STATUS.EXECUTION_ERROR ? ('执行异常 exit=' + r.exitCode + (r.timedOut ? ' 超时' : '')) : 'PASS');
    if (r.status === CHECK_STATUS.PASSED) return head;
    return head + '\n' + (r.status === CHECK_STATUS.QUALITY_FAILED
      ? digestCheckOutput(r.stdout + '\n' + r.stderr)
      : String(r.error || (r.stdout + '\n' + r.stderr)).trim().slice(0, 800));
  }).join('\n');

  // 执行异常先于质量失败：脚本没跑对，不能拿它的输出判断稿件好坏
  if (envErrors.length) {
    return {
      ok: false, status: CHECK_STATUS.ENVIRONMENT_ERROR,
      detail: detailOf(envErrors), results, warnings, environment: env,
    };
  }
  if (execErrors.length) {
    return {
      ok: false, status: CHECK_STATUS.EXECUTION_ERROR,
      detail: detailOf(execErrors) + '\n（机检执行异常 ≠ 稿件合格：必须修好执行链路后重跑，不得放行）',
      results, warnings, environment: env,
    };
  }

  const bypass = bypassDecision();
  const bypassRejected = !bypass.allowed && bypass.reason ? bypass.reason : '';
  if (bypassRejected) logger.warn('机检绕过请求被拒绝：' + bypassRejected);

  if (qualityFails.length) {
    if (bypass.allowed) {
      logger.warn('机检存在真实 FAIL，但按开发期 A/B 导出开关放行（禁止用于生产）', { count: qualityFails.length });
      return {
        ok: true, status: CHECK_STATUS.QUALITY_FAILED, bypassed: true,
        detail: detailOf(results), results, warnings, environment: env,
      };
    }
    return {
      ok: false, status: CHECK_STATUS.QUALITY_FAILED,
      detail: detailOf(qualityFails), results, warnings, environment: env,
      ...(bypassRejected ? { bypassRejected } : {}),
    };
  }

  const strictWarn = cfg?.skillCheck?.strictWarn === true;
  const status = warnCount > 0 ? CHECK_STATUS.WARNING_REVIEW : CHECK_STATUS.PASSED;
  return {
    ok: warnCount > 0 ? !strictWarn : true,
    status,
    detail: detailOf(results) + (warnCount ? '\n【WARN】' + warnCount + ' 条，已记录' + (strictWarn ? '；strictWarn 已开启，需人工审核后才放行' : '') : ''),
    results, warnings, environment: env,
    ...(bypassRejected ? { bypassRejected } : {}),
  };
}

export { scriptsOf };

/**
 * 带环境自愈的机检入口（生产调用方用这个，而不是直接 checkVideoPrompt）。
 *
 * 只处理一种自愈场景：**缺少 Python**。此时自动配置一次便携运行时，然后重跑机检。
 * 其余情形（脚本缺失、哈希不符、依赖不齐、执行异常）不做任何"重试修复"——
 * 那些问题装个 Python 解决不了，硬试只会把失败拖长。
 *
 * 自愈仍失败时保持 environment_error 返回，调用方必须阻断。
 */
export async function checkVideoPromptWithEnv({ cfg, videoModel, shot, text, report = null } = {}) {
  const first = checkVideoPrompt(cfg, videoModel, shot, text);
  if (first.status !== CHECK_STATUS.ENVIRONMENT_ERROR) return first;

  const blockers = first.environment?.blockers || [];
  const onlyPython = blockers.length > 0 && blockers.every((b) => b.code === 'PYTHON_UNAVAILABLE');
  if (!onlyPython) return first;

  const rp = typeof report === 'function' ? report : () => {};
  rp({ phase: '机检环境', detail: '缺少 Python，正在自动配置便携运行时（仅一次）' });
  const ensured = await ensureSkillCheckRuntime({ videoModel, cfg, report: rp });
  if (!ensured.ok) {
    return {
      ...first,
      environment: ensured,
      detail: first.detail + '\n\n自动配置 Python 后仍不可用：'
        + (ensured.ensured?.error || (ensured.blockers || []).map((b) => b.message).join('；')),
    };
  }
  const again = checkVideoPrompt(cfg, videoModel, shot, text);
  return { ...again, autoInstalled: true };
}
