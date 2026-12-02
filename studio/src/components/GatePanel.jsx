import { useCallback, useEffect, useState } from 'react';
import { AlertTriangle, ArrowRight, Check, CornerDownRight, HelpCircle, X } from 'lucide-react';
import { Badge, Button, Input } from './ui.jsx';
import { api } from '../lib/api.js';
import { useToast } from './toast.jsx';

// 生产 Gate 面板（D02-62-R1 §5.2）
//
// 老李 Skill 里"停下来问用户"的规则被后端做成了 Gate。这里是最小可用操作面：
//   waiting_input          按字段填输入框
//   awaiting_confirmation  给按钮选项 + 拒绝
//   needs_repair           列出镜号与问题，可"继续自动修复"或"保留现状"
//   warning                只显示，不要求点继续
// 提交后后端会真正恢复那个 Job（不重放对话，已完成的子任务不重跑）。
const KIND_META = {
  waiting_input: { label: '等待输入', tone: 'info', icon: HelpCircle },
  awaiting_confirmation: { label: '等待确认', tone: 'accent', icon: CornerDownRight },
  needs_repair: { label: '需要修复', tone: 'danger', icon: AlertTriangle },
  warning: { label: '建议', tone: 'neutral', icon: AlertTriangle },
  resolved: { label: '已处理', tone: 'success', icon: Check },
  rejected: { label: '已拒绝', tone: 'neutral', icon: X },
  stale: { label: '已过期', tone: 'neutral', icon: X },
};

export default function GatePanel({ projectId, jobId, status, onDecided }) {
  const toast = useToast();
  const [state, setState] = useState({ loading: true, gates: [], pending: 0, audit: null, error: '' });
  const [values, setValues] = useState({});
  const [busy, setBusy] = useState('');

  const load = useCallback(async () => {
    try {
      const r = await api.get('/api/projects/' + projectId + '/jobs/' + jobId + '/gates');
      setState({ loading: false, gates: r.gates || [], pending: r.pending || 0, audit: r.audit || null, error: '' });
    } catch (e) {
      setState({ loading: false, gates: [], pending: 0, audit: null, error: e.message });
    }
  }, [projectId, jobId]);

  useEffect(() => { load(); }, [load, status]);

  const submit = async (gate, decision) => {
    setBusy(gate.gateId);
    try {
      const r = await api.post(
        '/api/projects/' + projectId + '/jobs/' + jobId + '/gates/' + gate.gateId + '/decision',
        { decision },
      );
      toast?.push?.(r.resumed ? '已提交，流水线从断点继续' : '已提交', 'success');
      await load();
      if (onDecided) onDecided(r);
    } catch (e) {
      toast?.push?.(e.message, 'error');
    } finally {
      setBusy('');
    }
  };

  if (state.loading) return null;
  if (state.error) return <p className="m-0 text-[11px] text-[var(--danger)]">Gate 读取失败：{state.error}</p>;
  // 没有任何 Gate 时，若存在审计结论/修复轮次/位移阻断，也要让人看见（否则"修了几轮、卡在哪"无从判断）
  const audit = state.audit;
  const hasAudit = audit && ((audit.counts && (audit.counts.open || audit.counts.stopped || audit.counts.resolved))
    || (audit.repair && audit.repair.rounds) || (audit.pendingDisplacements || []).length);
  if (!state.gates.length && !hasAudit) return null;

  const pending = state.gates.filter((g) => ['waiting_input', 'awaiting_confirmation', 'needs_repair'].includes(g.status));

  return (
    <div className="flex flex-col gap-2">
      {/* 审计 / 自动修复 / 位移门禁的运行结论（D02-65 R2）：即使没有待处理 Gate 也要可见 */}
      {hasAudit ? (
        <div className="flex flex-col gap-1 rounded-lg border border-[color-mix(in_srgb,var(--fg)_12%,transparent)] bg-[color-mix(in_srgb,var(--fg)_4%,transparent)] p-2">
          <span className="text-[10.5px] font-medium text-[var(--fg-2)]">分镜审计</span>
          <span className="text-[10.5px] text-[var(--fg-3)]">
            待处理 {audit.counts?.open || 0} 条（blocking {audit.counts?.blockingOpen || 0}）
            ｜已修好 {audit.counts?.resolved || 0}
            {audit.counts?.stopped ? '｜已停止 ' + audit.counts.stopped : ''}
            {audit.repair ? '｜修复轮次 ' + (audit.repair.rounds || 0) + (audit.repair.stopReason ? '（' + audit.repair.stopReason + '）' : '') : ''}
          </span>
          {(audit.pendingDisplacements || []).length ? (
            <span className="text-[10.5px] text-[var(--danger)]">
              位移限制未闭合：镜 {(audit.pendingDisplacements || []).map((x) => x.shot_no).join('、')}（不生成提示词、不出片）
            </span>
          ) : null}
          {(audit.findings || []).filter((f) => f.status !== 'resolved').slice(0, 3).map((f) => (
            <span key={f.fingerprint} className="text-[10.5px] text-[var(--fg-3)]">
              · [{f.code}] 镜 {(f.shotNos || []).join('、')}：{f.description}
              <span className="text-[var(--fg-4)]">（修 {f.attemptCount || 0} 次，{f.status}）</span>
            </span>
          ))}
        </div>
      ) : null}
      {state.gates.slice(-3).map((g) => {
        const meta = KIND_META[g.status] || { label: g.status, tone: 'neutral', icon: HelpCircle };
        const Icon = meta.icon;
        const open = ['waiting_input', 'awaiting_confirmation', 'needs_repair'].includes(g.status);
        return (
          <div
            key={g.gateId}
            className="flex flex-col gap-2 rounded-lg border border-[color-mix(in_srgb,var(--accent)_28%,transparent)] bg-[color-mix(in_srgb,var(--accent)_6%,transparent)] p-2.5"
          >
            <div className="flex items-start justify-between gap-2">
              <span className="flex min-w-0 items-center gap-1.5 text-[11px] font-medium text-[var(--fg)]">
                <Icon size={12} className="shrink-0" />
                <span className="truncate">{meta.label} · {g.taskType}</span>
              </span>
              {g.skill ? <span className="shrink-0 text-[10px] text-[var(--fg-4)]">{g.skill}</span> : null}
            </div>
            <p className="m-0 text-[11px] leading-relaxed text-[var(--fg-2)]">{g.reason}</p>
            {g.detail ? <p className="m-0 text-[10.5px] leading-relaxed text-[var(--fg-4)]">{g.detail}</p> : null}
            {g.affectedShotNos && g.affectedShotNos.length ? (
              <p className="m-0 text-[10.5px] text-[var(--fg-3)]">涉及镜号：{g.affectedShotNos.join('、')}</p>
            ) : null}

            {open && g.status === 'waiting_input' ? (
              <div className="flex flex-col gap-1.5">
                {(g.requiredDecision?.fields || []).map((f) => (
                  <label key={f.field} className="flex flex-col gap-1">
                    <span className="text-[10.5px] text-[var(--fg-3)]">
                      {f.field}{f.why ? '：' + f.why : ''}
                      {f.skill ? <span className="text-[var(--fg-4)]">（{f.skill} 要求）</span> : null}
                    </span>
                    <Input
                      value={values[g.gateId + ':' + f.field] || ''}
                      placeholder={f.format || ''}
                      onChange={(e) => setValues((v) => ({ ...v, [g.gateId + ':' + f.field]: e.target.value }))}
                    />
                  </label>
                ))}
                <Button
                  size="sm"
                  disabled={busy === g.gateId}
                  onClick={() => {
                    const vals = {};
                    for (const f of g.requiredDecision?.fields || []) {
                      const v = values[g.gateId + ':' + f.field];
                      if (v != null && String(v).trim() !== '') vals[f.field] = String(v).trim();
                    }
                    submit(g, vals);
                  }}
                >
                  <Check size={12} /> 提交并继续
                </Button>
              </div>
            ) : null}

            {open && g.status === 'awaiting_confirmation' ? (
              <div className="flex flex-wrap gap-1.5">
                {(g.requiredDecision?.options || []).map((opt) => (
                  <Button
                    key={opt}
                    size="sm"
                    variant={opt.includes('不') || opt.includes('保留') ? 'ghost' : 'primary'}
                    disabled={busy === g.gateId}
                    onClick={() => submit(g, { choice: opt })}
                  >
                    {opt}
                  </Button>
                ))}
                <Button
                  size="sm"
                  variant="ghost"
                  disabled={busy === g.gateId}
                  onClick={() => submit(g, { rejected: true, reason: '用户拒绝' })}
                >
                  <X size={12} /> 拒绝
                </Button>
              </div>
            ) : null}

            {open && g.status === 'needs_repair' ? (
              <div className="flex flex-wrap gap-1.5">
                {(g.requiredDecision?.options || ['继续自动修复一次', '保留现状并继续后续阶段']).map((opt) => (
                  <Button key={opt} size="sm" variant="ghost" disabled={busy === g.gateId} onClick={() => submit(g, { choice: opt })}>
                    {opt}
                  </Button>
                ))}
              </div>
            ) : null}

            {g.status === 'warning' ? (
              <Badge tone="neutral">已记录，不影响继续</Badge>
            ) : null}
            {g.status === 'resolved' || g.status === 'rejected' ? (
              <p className="m-0 text-[10.5px] text-[var(--fg-4)]">
                决定：{JSON.stringify(g.decision || {})}
              </p>
            ) : null}
            {g.status === 'stale' ? (
              <p className="m-0 text-[10.5px] text-[var(--fg-4)]">输入已变化，这条决定不再适用（请重跑该子任务）</p>
            ) : null}
          </div>
        );
      })}
      {pending.length > 1 ? (
        <p className="m-0 text-[10.5px] text-[var(--fg-4)]">还有 {pending.length} 个待处理项，逐个提交后才会恢复。</p>
      ) : null}
    </div>
  );
}
