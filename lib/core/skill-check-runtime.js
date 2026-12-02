// D02-65 · P0 机检运行环境（唯一入口）
//
// 解决的问题：机检脚本依赖本机 Python，而 Python 可能不存在、版本不对、脚本缺失、脚本被换过、
// 依赖不齐。此前 `skill-check.js` 遇到这些情况一律"跳过、不阻断"——等于质量门禁在环境异常时自动失效。
// 本模块只负责一件事：**在任何机检之前，把"能不能真跑"判定清楚**，并能自动补齐环境。
//
// 复用而不重建：
//   · Python 探测：`subtitle.js → detectPython()`（custom → bundled → system，含 30s 缓存）
//   · 便携运行时：`subtitle.js → ensurePortablePython()`（官方 SHA256 校验 + 进度 + signal 取消）
// 本模块新增的只有：脚本清单与内容哈希校验、标准库依赖扫描、自检、并发单飞、状态查询。
//
// 三条铁律：
//   ① 环境不确定 = 不可放行。调用方必须把 `ok:false` 当成"这次没检查"，而不是"检查通过"。
//   ② 不装无关依赖：机检脚本只用标准库（已核对 h3_lint/h3_finalcheck/validate_prompt 的 import）。
//      这里只检查、不 pip install；发现第三方 import 直接报 blocker，避免把 Whisper/Torch 拖进机检链路。
//   ③ 并发只装一次：多个 Job 同时缺环境时共享同一个安装 promise，不重复下载/解压。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { SKILLS_DIR, ROOT } from './config.js';
import { logger } from './logger.js';
import { detectPython, ensurePortablePython, bundledPythonPath, clearPythonCache } from './subtitle.js';

export const RUNTIME_VERSION = 1;

/** 机检脚本清单（按赛道）。改名/换线只改这里，与 skill-check 的调用方共用。 */
export const SKILL_CHECK_SCRIPTS = Object.freeze({
  h3: Object.freeze(['h3_lint.py', 'h3_finalcheck.py']),
  seedance: Object.freeze(['validate_prompt.py']),
});

/** 允许出现在机检脚本里的标准库（其余 import 一律视为需要第三方依赖 → 阻断） */
const STDLIB_ALLOW = new Set([
  'argparse', 'json', 're', 'sys', 'os', 'io', 'math', 'copy', 'typing', 'dataclasses',
  'collections', 'itertools', 'functools', 'pathlib', 'textwrap', 'unicodedata', 'hashlib',
  'subprocess', 'tempfile', 'shutil', 'traceback', 'enum', 'abc', 'datetime', 'string',
  'difflib', 'statistics', 'operator', 'glob', 'time', 'random', 'warnings', 'contextlib',
]);

const MANIFEST_REL = path.join('config', 'skill-check-manifest.json');

export function trackOf(videoModel) {
  return /seedance/i.test(String(videoModel || '')) ? 'seedance' : 'h3';
}

export function skillNameOf(track) {
  return track === 'seedance' ? 'short-drama-director' : 'forest-laoli-h3';
}

export function scriptsOf(track) {
  return SKILL_CHECK_SCRIPTS[track] || SKILL_CHECK_SCRIPTS.h3;
}

export function manifestPath() {
  return path.join(ROOT, MANIFEST_REL);
}

export function readManifest() {
  try {
    const raw = fs.readFileSync(manifestPath(), 'utf8');
    const j = JSON.parse(raw);
    if (!j || typeof j !== 'object' || !j.scripts || typeof j.scripts !== 'object') return null;
    return j;
  } catch { return null; }
}

function sha256File(abs) {
  try {
    return crypto.createHash('sha256').update(fs.readFileSync(abs)).digest('hex');
  } catch { return ''; }
}

/**
 * 扫描脚本的 import，返回 { thirdParty, localModules }。
 *
 * 关键区分（实测踩到）：`validate_prompt.py` 会 `import sd_core` / `import audit_contract`，
 * 它们是 **同目录下的本地模块**，不是需要 pip 的第三方包。把本地模块当第三方会让 Seedance
 * 机检在环境检查阶段就被误阻断。判断依据：脚本同目录存在 `<name>.py` 即视为本地模块。
 */
function scanImports(text, scriptDir) {
  const thirdParty = new Set();
  const localModules = new Set();
  const isLocal = (name) => {
    try { return fs.statSync(path.join(scriptDir, name + '.py')).isFile(); } catch { return false; }
  };
  const lines = String(text || '').split(/\r?\n/);
  for (const line of lines) {
    const t = line.trim();
    let m = t.match(/^import\s+([A-Za-z_][\w.]*)/);
    if (m) {
      const root = m[1].split('.')[0];
      if (STDLIB_ALLOW.has(root)) continue;
      if (isLocal(root)) localModules.add(root); else thirdParty.add(root);
      continue;
    }
    m = t.match(/^from\s+([A-Za-z_][\w.]*)\s+import/);
    if (m) {
      const root = m[1].split('.')[0];
      if (!root || t.startsWith('from .')) continue;
      if (STDLIB_ALLOW.has(root)) continue;
      if (isLocal(root)) localModules.add(root); else thirdParty.add(root);
    }
  }
  return { thirdParty: [...thirdParty], localModules: [...localModules] };
}

/**
 * 递归收集一个脚本依赖的**同目录本地模块**（深度上限 3，防循环）。
 * 只认"同目录存在同名 .py"的 import；标准库与第三方已在 scanImports 里分流。
 * @returns {Map<string,string>} name -> absPath
 */
function collectLocalModules(dir, startAbs, maxDepth = 3) {
  const found = new Map();
  const queue = [{ abs: startAbs, depth: 0 }];
  const visited = new Set([path.resolve(startAbs)]);
  while (queue.length) {
    const { abs, depth } = queue.shift();
    if (depth >= maxDepth) continue;
    let text = '';
    try { text = fs.readFileSync(abs, 'utf8'); } catch { continue; }
    for (const name of scanImports(text, dir).localModules) {
      if (found.has(name)) continue;
      const p = path.join(dir, name + '.py');
      found.set(name, p);
      const rp = path.resolve(p);
      if (!visited.has(rp)) {
        visited.add(rp);
        queue.push({ abs: p, depth: depth + 1 });
      }
    }
  }
  return found;
}

/**
 * 检查机检运行环境是否可用。**纯只读**，不安装任何东西。
 *
 * 有 60s 进程内缓存：每次写提示词都要复核，但每镜都重算 3 个脚本的 sha256 是浪费。
 * 缓存只影响"多久发现脚本被换"，不影响判定本身；测试可用 clearSkillCheckRuntimeCache() 清掉。
 *
 * @param {{videoModel?:string, cfg?:object, fresh?:boolean}} p
 * @returns {{
 *   ok:boolean, track:string, skill:string, checkedAt:number,
 *   python:{ok:boolean,path:string,version:string,source:string,error:string},
 *   scripts:Array<{name:string,path:string,exists:boolean,sha256:string,expectedSha:string,shaMatch:boolean,thirdParty:string[],chars:number}>,
 *   blockers:Array<{code:string,message:string,detail?:object}>, warnings:Array<object>
 * }}
 */
export function checkSkillCheckRuntime({ videoModel = 'h3', cfg = null, fresh = false } = {}) {
  const track = trackOf(videoModel);
  const pyPref = String(cfg?.subtitle?.pythonPath || '');
  const cacheKey = track + '|' + pyPref;
  if (!fresh) {
    const hit = checkCache.get(cacheKey);
    if (hit && Date.now() - hit.at < CHECK_CACHE_TTL_MS) return hit.value;
  }
  const value = computeCheck(track, cfg);
  checkCache.set(cacheKey, { at: Date.now(), value });
  return value;
}

const CHECK_CACHE_TTL_MS = 60_000;
const checkCache = new Map();
export function clearSkillCheckRuntimeCache() { checkCache.clear(); }

function computeCheck(track, cfg) {
  const skill = skillNameOf(track);
  const blockers = [];
  const warnings = [];

  // ① Python：用户配置优先，但**配置失效时要能独立回退**。
  // 以前的坑：detectPython(preferred) 在"指定路径不可用"时直接返回 ok:false，
  // 于是自动装好了便携运行时仍然被那条失效路径挡死，用户只能手改配置才能恢复。
  // 现在：先按用户配置探测 → 失败则记录原因 → 再按默认顺序（bundled → system）探测，
  // **不修改也不覆盖用户配置**，只在结果里标明"配置失效、已回退"。
  const pyPref = String(cfg?.subtitle?.pythonPath || '').trim();
  let python = detectPython(pyPref);
  let customInvalid = '';
  if (!python.ok && pyPref) {
    customInvalid = python.error || ('指定的 Python 不可用：' + pyPref);
    python = detectPython('');
    if (python.ok) {
      warnings.push({
        code: 'PYTHON_CUSTOM_INVALID_FALLBACK',
        message: '用户配置的 Python 不可用，已回退到 ' + python.source + '（' + python.path + '）。'
          + '配置未被修改；如需继续使用自定义解释器，请在设置里修正路径。',
        detail: { configured: pyPref, reason: customInvalid, fallbackSource: python.source },
      });
    }
  }
  if (!python.ok) {
    blockers.push({
      code: 'PYTHON_UNAVAILABLE',
      message: '没有可用的 Python 3.9+：' + (python.error || '未检测到解释器')
        + (customInvalid ? '（用户配置的 ' + pyPref + ' 也不可用：' + customInvalid + '）' : ''),
      detail: { platform: process.platform, arch: process.arch, bundledPath: bundledPythonPath(), customInvalid },
    });
  }

  const manifest = readManifest();
  if (!manifest) {
    blockers.push({
      code: 'MANIFEST_MISSING',
      message: '缺少机检脚本基线：' + MANIFEST_REL + '（没有基线就无法确认脚本是否被替换；'
        + '运行 npm run skill-check:manifest 生成后提交）',
    });
  }

  const scripts = scriptsOf(track).map((name) => {
    const abs = path.join(SKILLS_DIR, skill, 'scripts', name);
    const exists = (() => { try { return fs.statSync(abs).isFile(); } catch { return false; } })();
    const rec = { name, path: abs, exists, sha256: '', expectedSha: '', shaMatch: false, thirdParty: [], chars: 0 };
    if (!exists) {
      blockers.push({ code: 'SCRIPT_MISSING', message: '机检脚本不存在：' + skill + '/scripts/' + name, detail: { path: abs } });
      return rec;
    }
    const text = (() => { try { return fs.readFileSync(abs, 'utf8'); } catch { return ''; } })();
    rec.chars = text.length;
    rec.sha256 = sha256File(abs);
    const scan = scanImports(text, path.dirname(abs));
    rec.thirdParty = scan.thirdParty;
    rec.localModules = scan.localModules;
    if (rec.thirdParty.length) {
      blockers.push({
        code: 'SCRIPT_NEEDS_THIRD_PARTY',
        message: '机检脚本 ' + name + ' 依赖非标准库、且非本目录的模块：' + rec.thirdParty.join('、')
          + '（机检链路不安装第三方包，请确认脚本版本或改为标准库实现）',
        detail: { modules: rec.thirdParty },
      });
    }
    // 本地模块必须真实存在、并且**纳入 SHA 基线**（D02-65 收尾项 4）。
    // 只校验主入口是不够的：`validate_prompt.py` 的判据大量来自 `sd_core.py` / `audit_contract.py`，
    // 换掉其中一个就能悄悄改变判定口径。这里递归收集（深度 3，防环），逐个比对。
    const dir = path.dirname(abs);
    const localModules = collectLocalModules(dir, abs);
    rec.localModules = [...localModules.keys()];
    rec.localModuleFiles = [];
    for (const [modName, modAbs] of localModules) {
      const modKey = skill + '/scripts/' + modName + '.py';
      const modExists = (() => { try { return fs.statSync(modAbs).isFile(); } catch { return false; } })();
      const modSha = modExists ? sha256File(modAbs) : '';
      const modExpected = manifest && manifest.scripts ? String(manifest.scripts[modKey] || '') : '';
      const modMatch = !!modExpected && modExpected === modSha;
      rec.localModuleFiles.push({ name: modName, path: modAbs, exists: modExists, sha256: modSha, expectedSha: modExpected, shaMatch: modMatch });
      if (!modExists) {
        blockers.push({
          code: 'SCRIPT_LOCAL_MODULE_MISSING',
          message: '机检脚本 ' + name + ' 依赖的同目录模块缺失：' + modKey,
          detail: { modules: [modName], dir },
        });
        continue;
      }
      if (manifest && !modExpected) {
        blockers.push({
          code: 'LOCAL_MODULE_NOT_IN_MANIFEST',
          message: '机检辅助模块 ' + modKey + ' 没有登记在基线里（辅助模块同样能改变判定口径，必须先登记）',
        });
      } else if (manifest && modExpected && !modMatch) {
        blockers.push({
          code: 'LOCAL_MODULE_SHA_MISMATCH',
          message: '机检辅助模块内容与基线不一致：' + modKey
            + '（实际 ' + modSha.slice(0, 16) + '，基线 ' + modExpected.slice(0, 16) + '）。'
            + '辅助模块会直接改变判据，不允许绕过基线更新',
          detail: { path: modAbs },
        });
      }
    }
    const key = skill + '/scripts/' + name;
    const expected = manifest && manifest.scripts ? String(manifest.scripts[key] || '') : '';
    rec.expectedSha = expected;
    rec.shaMatch = !!expected && expected === rec.sha256;
    if (manifest && !expected) {
      blockers.push({
        code: 'SCRIPT_NOT_IN_MANIFEST',
        message: '脚本 ' + key + ' 没有登记在基线里（新脚本必须先登记再启用）',
      });
    } else if (manifest && expected && !rec.shaMatch) {
      blockers.push({
        code: 'SCRIPT_SHA_MISMATCH',
        message: '机检脚本内容与基线不一致：' + key
          + '（实际 ' + rec.sha256.slice(0, 16) + '，基线 ' + expected.slice(0, 16) + '）。'
          + '若是有意升级脚本，请重新生成基线并提交；否则说明脚本被替换/篡改',
        detail: { path: abs },
      });
    }
    return rec;
  });

  return {
    ok: blockers.length === 0,
    track, skill, checkedAt: Date.now(),
    python: { ok: !!python.ok, path: python.path || '', version: python.version || '', source: python.source || 'none', error: python.error || '' },
    scripts,
    blockers,
    warnings,
  };
}

// ── 并发单飞：同一时刻只允许一次环境安装 ────────────────────────────────
const installInflight = new Map();   // key -> Promise
let lastInstall = null;              // { at, ok, error, ms }

/**
 * 并发单飞（可独立测试的纯逻辑）：同一个 key 的并发调用共享一次执行。
 * @returns {Promise<{value:any, waited:boolean}>}
 */
export function singleFlight(key, fn) {
  const k = String(key);
  const running = installInflight.get(k);
  if (running) return running.then((value) => ({ value, waited: true }));
  const p = Promise.resolve().then(fn).finally(() => installInflight.delete(k));
  installInflight.set(k, p);
  return p.then((value) => ({ value, waited: false }));
}

/**
 * 确保环境可用；不可用则自动配置便携 Python（复用 subtitle 的实现，含 SHA256 校验）。
 * 多个 Job 同时调用时共享同一个安装结果，不重复下载。
 *
 * @param {{videoModel?:string, cfg?:object, report?:Function, signal?:AbortSignal, _install?:Function}} p
 * @returns {Promise<object>} 与 checkSkillCheckRuntime 同结构，并附 ensured:{didInstall,waited,error}
 */
export async function ensureSkillCheckRuntime({ videoModel = 'h3', cfg = null, report = null, signal = null, _install = null } = {}) {
  const before = checkSkillCheckRuntime({ videoModel, cfg, fresh: true });
  if (before.ok) return { ...before, ensured: { didInstall: false, waited: false, error: '' } };

  const onlyPythonMissing = before.blockers.every((b) => b.code === 'PYTHON_UNAVAILABLE');
  if (!onlyPythonMissing) {
    // 脚本缺失/哈希不符/依赖不齐：装 Python 解决不了，直接返回（绝不用"装个环境"掩盖脚本问题）
    return { ...before, ensured: { didInstall: false, waited: false, error: '阻塞项不是 Python 环境，自动安装不适用' } };
  }

  const key = process.platform + '|' + process.arch;
  const rp = typeof report === 'function' ? report : () => {};
  const startedAt = Date.now();

  let waited = false;
  try {
    const r = await singleFlight(key, async () => {
      rp({ percent: 2, detail: '未检测到 Python，正在准备便携运行时…' });
      const install = typeof _install === 'function' ? _install : ensurePortablePython;
      const out = await install({ report: rp, signal });
      lastInstall = { at: Date.now(), ok: true, error: '', ms: Date.now() - startedAt };
      return out;
    });
    waited = r.waited;
    if (waited) logger.info('机检环境：复用了同一安装结果', { key });
    clearPythonCache();
  } catch (e) {
    lastInstall = { at: Date.now(), ok: false, error: e && e.message ? e.message : String(e), ms: Date.now() - startedAt };
    const afterFail = checkSkillCheckRuntime({ videoModel, cfg, fresh: true });
    return {
      ...afterFail,
      ensured: { didInstall: !waited, waited, error: e && e.message ? e.message : String(e) },
    };
  }

  const after = checkSkillCheckRuntime({ videoModel, cfg, fresh: true });
  return { ...after, ensured: { didInstall: !waited, waited, error: '' } };
}

/** 供 Studio / 诊断用：最近一次安装与当前平台信息（不触发任何动作） */
export function getSkillCheckRuntimeStatus() {
  const bin = bundledPythonPath();
  return {
    version: RUNTIME_VERSION,
    platform: process.platform,
    arch: process.arch,
    bundled: { path: bin, exists: fs.existsSync(bin) },
    installInflight: installInflight.size > 0,
    lastInstall,
    manifest: manifestPath(),
    manifestExists: fs.existsSync(manifestPath()),
  };
}

// ── 统一的 Python 执行入口（skill-check.js 与自检共用）────────────────────
/**
 * 跑一个 Python 脚本：inputText 写临时文件作为第一个位置参数，args 追加其后。
 * **不解释退出码**——退出码语义由各脚本自己约定，调用方按真实约定映射。
 */
export function runPython(pyPath, scriptPath, args = [], { inputText = null, timeoutMs = 30_000 } = {}) {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ic-check-'));
  const tmp = path.join(tmpDir, 'input.md');
  try {
    if (inputText != null) fs.writeFileSync(tmp, String(inputText), 'utf8');
    // Windows 下 detectPython 可能返回 .cmd/.bat 包装，Node 22 直接 spawn 会 EINVAL，必须 shell:true。
    const isCmd = /\.cmd$/i.test(pyPath) || /\.bat$/i.test(pyPath);
    const q = (s) => '"' + String(s) + '"';
    const argv = isCmd
      ? [q(pyPath), q(scriptPath), ...(inputText != null ? [q(tmp)] : []), ...(args || []).map(q)]
      : [pyPath, scriptPath, ...(inputText != null ? [tmp] : []), ...(args || [])];
    const startedAt = Date.now();
    const r = spawnSync(argv[0], argv.slice(1), {
      encoding: 'utf8', windowsHide: true, timeout: timeoutMs, maxBuffer: 10 * 1024 * 1024, shell: isCmd,
    });
    const ms = Date.now() - startedAt;
    const timedOut = !!(r.error && (r.error.code === 'ETIMEDOUT' || /timed?\s?out/i.test(String(r.error.message))));
    // 超时 ≠ 没启动：进程确实跑过，只是被 kill 了。`ran` 只表示"解释器起得来"，
    // 判定交给调用方（exitCode=null + timedOut 一律 execution_error，不当 PASS）。
    return {
      ran: !r.error || timedOut,
      exitCode: r.status == null ? null : r.status,
      signal: r.signal || '',
      stdout: r.stdout || '',
      stderr: r.stderr || '',
      timedOut,
      ms,
      error: r.error ? String(r.error.message || r.error) : '',
    };
  } finally {
    try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch { /* 忽略 */ }
  }
}

/** h3_lint 的最小可解析样例：只要有段落与镜头行，脚本就会跑判据并给出 FAIL 计数行 */
const H3_SELFTEST_INPUT = [
  '===== 段 1/1 =====',
  '镜 1（0.0-4.0s）｜中近景｜固定机位',
  '<Subject 1> stands by the door, facing right.',
  '',
].join('\n');

/**
 * 脚本自检：真实执行一次，确认"脚本本身能跑、能给出可解析结论"。
 * 注意：自检**不要求稿件 PASS**，只要求脚本能正常运行并输出判据结果。
 *
 * @returns {{ok:boolean, detail:string, results:Array}}
 */
export function runSkillCheckSelfTest({ videoModel = 'h3', cfg = null } = {}) {
  const env = checkSkillCheckRuntime({ videoModel, cfg, fresh: true });
  if (!env.python.ok) {
    return { ok: false, detail: '自检未执行：' + (env.blockers[0]?.message || 'Python 不可用'), results: [], environment: env };
  }
  const results = [];
  const skill = env.skill;

  if (env.track === 'seedance') {
    const script = path.join(SKILLS_DIR, skill, 'scripts', 'validate_prompt.py');
    const r = runPython(env.python.path, script, ['--self-test'], { inputText: null, timeoutMs: 60_000 });
    // 约定：0 = 自检通过；非 0 = 脚本自身判据不成立
    const ok = r.ran && r.exitCode === 0;
    results.push({ name: 'sd_validate --self-test', ok, exitCode: r.exitCode, ms: r.ms, timedOut: r.timedOut, error: r.error });
    return {
      ok, results, environment: env,
      detail: ok ? 'Seedance 机检脚本自检通过（--self-test exit 0）'
        : 'Seedance 机检脚本自检失败（exit=' + r.exitCode + (r.timedOut ? ' 超时' : '') + '）：'
          + ((r.stdout + '\n' + r.stderr).trim().slice(0, 400) || r.error),
    };
  }

  // H3：两个脚本各跑一次最小样例，要求"能执行 + 输出含 FAIL 计数行"（说明判据真的跑了）
  for (const name of scriptsOf('h3')) {
    const script = path.join(SKILLS_DIR, skill, 'scripts', name);
    const args = name === 'h3_lint.py' ? ['--duration', '5', '--strict-en'] : [];
    const r = runPython(env.python.path, script, args, { inputText: H3_SELFTEST_INPUT, timeoutMs: 60_000 });
    const hasVerdict = /FAIL\s*\d+|——\s*FAIL/i.test(r.stdout + r.stderr);
    const ok = r.ran && !r.timedOut && (r.exitCode === 0 || r.exitCode === 1) && hasVerdict;
    results.push({ name, ok, exitCode: r.exitCode, ms: r.ms, timedOut: r.timedOut, hasVerdict, error: r.error });
  }
  const ok = results.every((x) => x.ok);
  return {
    ok, results, environment: env,
    detail: ok ? 'H3 机检脚本自检通过（' + results.map((x) => x.name + ' exit=' + x.exitCode).join('，') + '）'
      : 'H3 机检脚本自检失败：' + results.filter((x) => !x.ok)
        .map((x) => x.name + '（exit=' + x.exitCode + (x.timedOut ? ' 超时' : '') + (x.hasVerdict ? '' : ' 无可解析结论') + '）').join('，'),
  };
}

/**
 * 生成脚本基线（人工动作）：把当前脚本的真实 sha256 写进 manifest。
 * 只有"确实升级了脚本"时才应该重跑它，并把 manifest 一起提交。
 */
export function writeManifest({ videoModel = null } = {}) {
  const tracks = videoModel ? [trackOf(videoModel)] : ['h3', 'seedance'];
  const prev = readManifest() || { version: 1, scripts: {} };
  const scripts = { ...(prev.scripts || {}) };
  for (const track of tracks) {
    const skill = skillNameOf(track);
    for (const name of scriptsOf(track)) {
      const abs = path.join(SKILLS_DIR, skill, 'scripts', name);
      const sha = sha256File(abs);
      if (!sha) continue;
      scripts[skill + '/scripts/' + name] = sha;
      // 辅助模块一并登记：它们参与判据，不能游离在基线之外
      for (const [modName, modAbs] of collectLocalModules(path.dirname(abs), abs)) {
        const modSha = sha256File(modAbs);
        if (modSha) scripts[skill + '/scripts/' + modName + '.py'] = modSha;
      }
    }
  }
  const out = { version: 1, generatedAt: new Date().toISOString(), scripts };
  fs.mkdirSync(path.dirname(manifestPath()), { recursive: true });
  fs.writeFileSync(manifestPath(), JSON.stringify(out, null, 2) + String.fromCharCode(10));
  return out;
}
