// 审计 findings 的结构化登记（D02-65 R2 任务 D）
//
// 三件事必须在这里说清，否则"自动修复"会变成"无限重写"：
//   ① **指纹稳定**：只由「章节 + 规则/错误码 + 镜号集合 + 严重级别」决定。
//      不含 description —— 模型只要换个说法就变成"新问题"，那就永远绕得过无进展检测。
//   ② **次数持久化**：写在 `jobs.checkpoint.findings` 里，Job 重建 / Session 更换 / 进程重启都不清零。
//   ③ **状态可读**：open / resolved / unresolved_stopped 三态，Studio 与 Gate 都按它显示。
import crypto from 'node:crypto';
import { Jobs } from '../core/index.js';

const sha = (s) => crypto.createHash('sha256').update(String(s || '')).digest('hex');

/** 一个 finding 的稳定身份（故意不含自然语言描述） */
export function findingFingerprint(chapterId, f) {
  const nos = (Array.isArray(f?.shotNos) ? f.shotNos : [])
    .map((n) => Number(n)).filter((n) => Number.isFinite(n)).sort((a, b) => a - b);
  const sev = String(f?.severity) === 'blocking' ? 'blocking' : 'warning';
  return 'f_' + sha([String(chapterId || ''), String(f?.code || 'CONTINUITY'), nos.join(','), sev].join('|')).slice(0, 20);
}

function readCp(jobId) {
  try { return Jobs.get(jobId)?.checkpoint || {}; } catch { return {}; }
}

/**
 * 把这一轮的 findings 合并进登记表。
 * 同一 fingerprint 不清零 attemptCount；本轮未出现的 open 项标为 resolved（有依据的解除）。
 *
 * @returns {{findings:Array<object>, counts:object}} findings 已带 fingerprint/status/attemptCount
 */
export function registerFindings(jobId, chapterId, findings, { parsed = true, parseError = '' } = {}) {
  const cp = readCp(jobId);
  const reg = { ...(cp.findings || {}) };
  const now = Date.now();
  const incoming = [];
  const seen = new Set();

  for (const f of Array.isArray(findings) ? findings : []) {
    const fp = findingFingerprint(chapterId, f);
    seen.add(fp);
    const prev = reg[fp] || {};
    const item = {
      fingerprint: fp,
      code: String(f.code || 'CONTINUITY'),
      severity: String(f.severity) === 'blocking' ? 'blocking' : 'warning',
      shotNos: (Array.isArray(f.shotNos) ? f.shotNos : []).map(Number).filter((n) => Number.isFinite(n)),
      description: String(f.description || ''),
      expectedFix: String(f.expectedFix || ''),
      status: 'open',
      attemptCount: Number(prev.attemptCount || 0),
      firstSeenAt: Number(prev.firstSeenAt || now),
      lastSeenAt: now,
    };
    reg[fp] = item;
    incoming.push(item);
  }

  // 本轮没再出现 = 已解决（不是"没查"，因为只有 parsed 才走到这里）
  if (parsed) {
    for (const [fp, item] of Object.entries(reg)) {
      if (seen.has(fp)) continue;
      if (item.status === 'open') {
        reg[fp] = { ...item, status: 'resolved', resolvedAt: now };
      }
    }
  }

  const open = Object.values(reg).filter((x) => x.status === 'open');
  const payload = { ...cp, findings: reg, findingsMeta: { at: now, parsed: !!parsed, parseError: parseError || '' } };
  try { Jobs.update(jobId, { checkpoint: payload }); } catch { /* 观察失败不中断主流程 */ }

  return {
    findings: incoming,
    counts: {
      total: Object.keys(reg).length,
      open: open.length,
      blockingOpen: open.filter((x) => x.severity === 'blocking').length,
      resolved: Object.values(reg).filter((x) => x.status === 'resolved').length,
      stopped: Object.values(reg).filter((x) => x.status === 'unresolved_stopped').length,
    },
  };
}

/** 本轮实际发起修复时，给参与的 fingerprint 累加次数（持久化，重启不清零） */
export function bumpAttempts(jobId, fingerprints) {
  const cp = readCp(jobId);
  const reg = { ...(cp.findings || {}) };
  const now = Date.now();
  for (const fp of fingerprints || []) {
    if (!reg[fp]) continue;
    reg[fp] = { ...reg[fp], attemptCount: Number(reg[fp].attemptCount || 0) + 1, lastAttemptAt: now };
  }
  try { Jobs.update(jobId, { checkpoint: { ...cp, findings: reg } }); } catch { /* noop */ }
  return fingerprints.length;
}

/** 停止自动修复：把仍是 blocking 的项标成 unresolved_stopped，并写清停止原因 */
export function markStopped(jobId, fingerprints, stopReason) {
  const cp = readCp(jobId);
  const reg = { ...(cp.findings || {}) };
  const now = Date.now();
  for (const fp of fingerprints || []) {
    if (!reg[fp]) continue;
    reg[fp] = { ...reg[fp], status: 'unresolved_stopped', stopReason: String(stopReason || ''), stoppedAt: now };
  }
  try { Jobs.update(jobId, { checkpoint: { ...cp, findings: reg } }); } catch { /* noop */ }
}

/** 读当前登记表（Studio / 恢复入口用） */
export function readFindings(jobId) {
  const cp = readCp(jobId);
  return { findings: Object.values(cp.findings || {}), meta: cp.findingsMeta || null, repair: cp.repair || null };
}
