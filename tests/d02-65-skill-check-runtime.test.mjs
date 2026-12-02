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

test('E8 绕过开关：只允许隔离测试环境（NODE_ENV=test + 非生产数据目录）', () => {
  const base = { IC_EXPORT_BYPASS_CHECK: '1', IC_ALLOW_CHECK_BYPASS: '1', NODE_ENV: 'test', IC_DATA_DIR: '/tmp/ic-isolated' };
  // 单开关
  assert.equal(sc.bypassDecision({ env: { ...base, IC_ALLOW_CHECK_BYPASS: '' } }).allowed, false);
  // development（普通开发环境）不得绕过
  assert.equal(sc.bypassDecision({ env: { ...base, NODE_ENV: 'development' } }).allowed, false);
  assert.equal(sc.bypassDecision({ env: { ...base, NODE_ENV: 'production' } }).allowed, false);
  // 未设置 IC_DATA_DIR
  assert.equal(sc.bypassDecision({ env: { ...base, IC_DATA_DIR: '' } }).allowed, false);
  // 指向生产 data 目录
  const prod = sc.bypassDecision({ env: { ...base, IC_DATA_DIR: path.join(ROOT, 'data') } });
  assert.equal(prod.allowed, false);
  assert.match(prod.reason, /生产数据目录/);
  // 隔离目录 + test + 双开关 ⇒ 才允许
  assert.equal(sc.bypassDecision({ env: base }).allowed, true);
});

test('E8b 绕过环境变量被拒时，机检不得静默放行（真实调用链）', () => {
  const prev = { ...process.env };
  try {
    process.env.IC_EXPORT_BYPASS_CHECK = '1';
    process.env.IC_ALLOW_CHECK_BYPASS = '1';
    process.env.NODE_ENV = 'development';
    const r = sc.checkVideoPrompt(CFG, 'h3', { duration: 5 }, '镜 1 随便一段中文');
    assert.equal(r.ok, false, 'development 下不得因 bypass 变量而放行');
    assert.equal(r.status, sc.CHECK_STATUS.QUALITY_FAILED);
    assert.ok(r.bypassRejected, '必须把"开关被拒"告知调用方，不能静默');
  } finally {
    for (const k of ['IC_EXPORT_BYPASS_CHECK', 'IC_ALLOW_CHECK_BYPASS', 'NODE_ENV']) {
      if (prev[k] === undefined) delete process.env[k]; else process.env[k] = prev[k];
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

test('E12 并发单飞：同 key 的并发调用只执行一次，其余等待同一结果', async () => {
  // 直接测单飞原语（ensureSkillCheckRuntime 在"用户配置失效"已能回退，不再必然进入安装分支）
  let calls = 0;
  const fn = async () => {
    calls += 1;
    await new Promise((r) => setTimeout(r, 120));
    return 'installed';
  };
  const key = 'test-' + Date.now();
  const [a, b, c] = await Promise.all([
    rt.singleFlight(key, fn), rt.singleFlight(key, fn), rt.singleFlight(key, fn),
  ]);
  assert.equal(calls, 1, '并发只允许执行一次');
  assert.equal(a.value, 'installed');
  assert.equal(a.waited, false, '第一个执行者不算等待');
  assert.equal(b.waited, true);
  assert.equal(c.waited, true);
});

test('E13 用户配置的 Python 失效：自动回退到可用解释器，且不修改配置', () => {
  const brokenPath = path.join(os.tmpdir(), 'no-such-python-' + Date.now(), 'python');
  const cfg = { subtitle: { pythonPath: brokenPath } };
  const env = rt.checkSkillCheckRuntime({ videoModel: 'h3', cfg, fresh: true });

  assert.equal(env.ok, true, '配置失效不应把整个环境判死：' + JSON.stringify(env.blockers));
  assert.equal(env.python.ok, true);
  assert.notEqual(env.python.source, 'custom', '不应仍报 custom（那是失效路径）');
  assert.ok(['bundled', 'system'].includes(env.python.source), '实际回退来源：' + env.python.source);
  const warn = env.warnings.find((w) => w.code === 'PYTHON_CUSTOM_INVALID_FALLBACK');
  assert.ok(warn, '必须显式告知"配置失效、已回退"');
  assert.equal(warn.detail.configured, brokenPath);
  // 不改配置（这里只能间接证明：传入的 cfg 对象未被写回）
  assert.equal(cfg.subtitle.pythonPath, brokenPath, '不得覆盖用户配置');
});

test('E14 辅助模块纳入 SHA 基线：改 sd_core.py 的基线值必须阻断', () => {
  const env = withManifest((j) => {
    j.scripts['short-drama-director/scripts/sd_core.py'] = 'deadbeef'.repeat(8);
  }, () => rt.checkSkillCheckRuntime({ videoModel: 'seedance25', cfg: CFG, fresh: true }));
  assert.equal(env.ok, false);
  const codes = env.blockers.map((b) => b.code);
  assert.ok(codes.includes('LOCAL_MODULE_SHA_MISMATCH'), '实际：' + codes.join(','));
});

test('E14b 辅助模块也必须登记：从基线删掉 audit_contract.py 必须阻断', () => {
  const env = withManifest((j) => {
    delete j.scripts['short-drama-director/scripts/audit_contract.py'];
  }, () => rt.checkSkillCheckRuntime({ videoModel: 'seedance25', cfg: CFG, fresh: true }));
  assert.equal(env.ok, false);
  assert.ok(env.blockers.some((b) => b.code === 'LOCAL_MODULE_NOT_IN_MANIFEST'),
    '实际：' + env.blockers.map((b) => b.code).join(','));
});

test('E15 WARN 默认阻断；白名单/整体 allow 才放行', () => {
  const blocked = sc.decideWarnPolicy({ codes: ['C1b'], cfg: {} });
  assert.equal(blocked.allow, false, '默认不得放行 WARN');
  assert.match(blocked.reason, /C1b/);

  const allowOne = sc.decideWarnPolicy({ codes: ['C1b'], cfg: { skillCheck: { warnAllowCodes: ['C1b'] } } });
  assert.equal(allowOne.allow, true);

  const mixed = sc.decideWarnPolicy({ codes: ['C1b', 'H7'], cfg: { skillCheck: { warnAllowCodes: ['C1b'] } } });
  assert.equal(mixed.allow, false, '白名单外的 WARN 不得搭便车');

  const noCode = sc.decideWarnPolicy({ codes: ['(no-code)'], cfg: { skillCheck: { warnAllowCodes: ['C1b'] } } });
  assert.equal(noCode.allow, false, '无码 WARN 不得自动放行');

  const all = sc.decideWarnPolicy({ codes: ['H7'], cfg: { skillCheck: { warnPolicy: 'allow' } } });
  assert.equal(all.allow, true, '显式 allow 才整体放行');

  assert.deepEqual(sc.warnCodesOf('[!] WARN: C1b 碎段\n[WARN] H7 语速'), ['C1b', 'H7']);
});

test('E16 C31 豁免只认已批准编号，不得用 CT\\d 通配未来规则', () => {
  assert.equal(sc.isC31OnlyFails(['[-] FAIL: C31 缺契约', '[-] FAIL: CT1 缺四格']), true);
  assert.equal(sc.isC31OnlyFails(['[-] FAIL: CT7 未来新规则']), false, '未批准编号不得豁免');
  assert.equal(sc.isC31OnlyFails(['[-] FAIL: C31 缺契约', '[-] FAIL: C5 版本语法']), false, '混入普通 FAIL 不得豁免');
  assert.equal(sc.isC31OnlyFails([]), false);
  assert.ok(sc.C31_APPROVED_CODES.includes('CT6'));
  assert.ok(!sc.C31_APPROVED_CODES.includes('CT7'));
});
