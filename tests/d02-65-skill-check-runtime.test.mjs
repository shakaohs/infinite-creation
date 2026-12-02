// D02-65 · 机检环境与 fail-closed 门禁
//
// 这组用例守的是"质量门禁在异常时是否仍然有效"：
//   ① 环境不可用 / 脚本缺失 / 哈希不符 / 依赖不齐 → environment_error，绝不放行
//   ② 超时 / 退出码 2 / 退出码 3 / 未知退出码 → execution_error，绝不当 PASS
//   ③ 只有真实 quality_failed 才允许"带反馈重写"
//   ④ 绕过开关必须双重确认且非生产
//   ⑤ 并发缺环境时只装一次
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const ROOT = path.resolve(import.meta.dirname, '..');
process.env.IC_DATA_DIR = process.env.IC_DATA_DIR || fs.mkdtempSync(path.join(os.tmpdir(), 'ic-d65-'));
delete process.env.DATABASE_URL; delete process.env.IC_DB; delete process.env.IC_DB_SQLITE_PATH;

const rt = await import(pathToFileURL(path.join(ROOT, 'lib/core/skill-check-runtime.js')).href);
const sc = await import(pathToFileURL(path.join(ROOT, 'lib/core/skill-check.js')).href);

const CFG = { subtitle: { pythonPath: '' } };
const MANIFEST = rt.manifestPath();

function withManifest(mutator, fn) {
  const backup = fs.readFileSync(MANIFEST, 'utf8');
  try {
    const j = JSON.parse(backup);
    mutator(j);
    fs.writeFileSync(MANIFEST, JSON.stringify(j, null, 2));
    rt.clearSkillCheckRuntimeCache();
    return fn();
  } finally {
    fs.writeFileSync(MANIFEST, backup);
    rt.clearSkillCheckRuntimeCache();
  }
}

test('E1 本机环境：Python 可用、脚本哈希与基线一致、无第三方依赖', () => {
  const env = rt.checkSkillCheckRuntime({ videoModel: 'h3', cfg: CFG, fresh: true });
  assert.equal(env.ok, true, '阻塞项：' + JSON.stringify(env.blockers));
  assert.equal(env.python.ok, true);
  assert.match(env.python.version, /^3\./);
  assert.equal(env.scripts.length, 2);
  for (const s of env.scripts) {
    assert.equal(s.exists, true);
    assert.equal(s.shaMatch, true, s.name + ' 哈希应与基线一致');
    assert.deepEqual(s.thirdParty, [], s.name + ' 不应依赖第三方包');
  }
});

test('E2 Seedance：同目录本地模块算本地依赖，不误判为第三方', () => {
  const env = rt.checkSkillCheckRuntime({ videoModel: 'seedance25', cfg: CFG, fresh: true });
  assert.equal(env.ok, true, '阻塞项：' + JSON.stringify(env.blockers));
  const s = env.scripts[0];
  assert.equal(s.name, 'validate_prompt.py');
  assert.deepEqual(s.thirdParty, []);
  assert.ok(s.localModules.includes('sd_core'), 'sd_core 应识别为本地模块');
});

test('E3 基线里的哈希被改动 ⇒ SCRIPT_SHA_MISMATCH，且环境判定为不可用', () => {
  const env = withManifest((j) => {
    j.scripts['forest-laoli-h3/scripts/h3_lint.py'] = 'deadbeef'.repeat(8);
  }, () => rt.checkSkillCheckRuntime({ videoModel: 'h3', cfg: CFG, fresh: true }));
  assert.equal(env.ok, false);
  const codes = env.blockers.map((b) => b.code);
  assert.ok(codes.includes('SCRIPT_SHA_MISMATCH'), '实际：' + codes.join(','));
});

test('E4 基线缺登记 ⇒ SCRIPT_NOT_IN_MANIFEST', () => {
  const env = withManifest((j) => {
    delete j.scripts['forest-laoli-h3/scripts/h3_finalcheck.py'];
  }, () => rt.checkSkillCheckRuntime({ videoModel: 'h3', cfg: CFG, fresh: true }));
  assert.equal(env.ok, false);
  assert.ok(env.blockers.some((b) => b.code === 'SCRIPT_NOT_IN_MANIFEST'));
});

test('E5 基线文件缺失 ⇒ MANIFEST_MISSING（没有基线就不许开机检）', () => {
  const backup = fs.readFileSync(MANIFEST, 'utf8');
  let env;
  try {
    fs.rmSync(MANIFEST);
    rt.clearSkillCheckRuntimeCache();
    env = rt.checkSkillCheckRuntime({ videoModel: 'h3', cfg: CFG, fresh: true });
  } finally {
    fs.writeFileSync(MANIFEST, backup);
    rt.clearSkillCheckRuntimeCache();
  }
  assert.equal(env.ok, false);
  assert.ok(env.blockers.some((b) => b.code === 'MANIFEST_MISSING'));
});

test('E6 退出码映射：0=通过，1=质量失败，2/3/未知/空 一律执行异常', () => {
  const C = sc.CHECK_STATUS;
  assert.equal(sc.classifyExit('h3_lint.py', { ran: true, exitCode: 0 }), C.PASSED);
  assert.equal(sc.classifyExit('h3_lint.py', { ran: true, exitCode: 1 }), C.QUALITY_FAILED);
  assert.equal(sc.classifyExit('validate_prompt.py', { ran: true, exitCode: 1 }), C.QUALITY_FAILED);
  assert.equal(sc.classifyExit('validate_prompt.py', { ran: true, exitCode: 2 }), C.EXECUTION_ERROR, '用法错误不是 PASS');
  assert.equal(sc.classifyExit('validate_prompt.py', { ran: true, exitCode: 3 }), C.EXECUTION_ERROR, '非投喂稿不是 PASS');
  assert.equal(sc.classifyExit('h3_lint.py', { ran: true, exitCode: 7 }), C.EXECUTION_ERROR, '未知退出码不许放行');
  assert.equal(sc.classifyExit('h3_lint.py', { ran: true, exitCode: null }), C.EXECUTION_ERROR, '被信号杀死不算通过');
  assert.equal(sc.classifyExit('h3_lint.py', { ran: false, exitCode: 0 }), C.EXECUTION_ERROR, '没跑起来更不算通过');
});

test('E7 超时被识别为执行异常（exitCode=null + timedOut）', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ic-d65-py-'));
  const py = rt.checkSkillCheckRuntime({ videoModel: 'h3', cfg: CFG }).python.path;
  const script = path.join(dir, 'slow.py');
  fs.writeFileSync(script, 'import time' + String.fromCharCode(10) + 'time.sleep(5)' + String.fromCharCode(10), 'utf8');
  const r = rt.runPython(py, script, [], { timeoutMs: 900 });
  assert.equal(r.ran, true, '脚本确实启动了');
  assert.equal(r.timedOut, true);
  assert.equal(r.exitCode, null);
});

test('E8 绕过开关：单独设置无效，必须双重确认且非生产', () => {
  const KEY1 = 'IC_EXPORT_BYPASS_CHECK';
  const KEY2 = 'IC_ALLOW_CHECK_BYPASS';
  const prev = { a: process.env[KEY1], b: process.env[KEY2], c: process.env.NODE_ENV };
  try {
    process.env[KEY1] = '1'; delete process.env[KEY2];
    assert.equal(sc.bypassDecision().allowed, false, '单开关不得放行');

    process.env[KEY2] = '1';
    process.env.NODE_ENV = 'production';
    assert.equal(sc.bypassDecision().allowed, false, '生产环境一律禁止');

    process.env.NODE_ENV = 'development';
    assert.equal(sc.bypassDecision().allowed, true, 'dev + 双开关才允许 A/B 导出');

    delete process.env[KEY1];
    assert.equal(sc.bypassDecision().allowed, false);
  } finally {
    for (const [k, v] of [[KEY1, prev.a], [KEY2, prev.b], ['NODE_ENV', prev.c]]) {
      if (v === undefined) delete process.env[k]; else process.env[k] = v;
    }
  }
});

test('E9 真实机检：H3 空稿必须 quality_failed，且能给出逐条 FAIL', () => {
  const r = sc.checkVideoPrompt(CFG, 'h3', { duration: 5 }, '镜 1 随便一段中文');
  assert.equal(r.ok, false);
  assert.equal(r.status, sc.CHECK_STATUS.QUALITY_FAILED);
  assert.match(r.detail, /\[FAIL\]/, 'H3 的 FAIL 行格式必须被识别（否则模型看不到要改什么）');
});

test('E10 真实机检：Seedance 送错内容（非投喂稿）判执行异常，不得当 PASS', () => {
  const r = sc.checkVideoPrompt(CFG, 'seedance25', { duration: 8 }, '这不是投喂稿，只是普通文字');
  assert.equal(r.ok, false);
  assert.equal(r.status, sc.CHECK_STATUS.EXECUTION_ERROR);
  assert.match(r.detail, /exit=3/);
});

test('E11 FAIL/WARN 行解析兼容两套脚本格式', () => {
  const h3 = '[ OK ]  H1  字段齐全\n[FAIL] H4  正文含中文\n[WARN] H7  语速偏快';
  const sd = '[+] PASS: C1\n[-] FAIL: C5 版本语法\n[!] WARN: C1b 碎段';
  for (const [text, failMark, warnMark] of [[h3, 'H4', 'H7'], [sd, 'C5', 'C1b']]) {
    const d = sc.digestCheckOutput(text);
    assert.match(d, new RegExp(failMark), 'FAIL 应被提取：' + text);
    assert.match(d, new RegExp(warnMark), 'WARN 应被提取：' + text);
    assert.equal(sc.countWarns(text), 1);
  }
});

test('E12 并发缺环境：只执行一次安装，其余等待同一结果', async () => {
  // 真实环境下 Python 可用 ⇒ ensure 直接返回，不会走安装。这里用"伪造 manifest 缺失"逼出失败路径？
  // 不：更好的做法是直接测 installInflight 的合并逻辑——用一个假 install 计数。
  // 该场景需要环境判定为"仅缺 Python"，因此临时把 pythonPath 指到不存在的路径。
  const bad = { subtitle: { pythonPath: path.join(os.tmpdir(), 'definitely-no-python-' + Date.now()) } };
  let calls = 0;
  const fakeInstall = async () => {
    calls += 1;
    await new Promise((r) => setTimeout(r, 120));
    return { ok: true, path: '/fake/python', version: '3.11.0', source: 'bundled', error: '' };
  };
  // 强制过期缓存：不同 pythonPath 天然是新 key
  const [a, b] = await Promise.all([
    rt.ensureSkillCheckRuntime({ videoModel: 'h3', cfg: bad, _install: fakeInstall }),
    rt.ensureSkillCheckRuntime({ videoModel: 'h3', cfg: bad, _install: fakeInstall }),
  ]);
  assert.equal(calls, 1, '并发缺环境时只允许安装一次');
  assert.ok(a && b);
});
