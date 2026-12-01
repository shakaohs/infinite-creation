// 导演分镜工作台（D02-58 §3.2）
//
// 这份页面的创作主体是 **`story_shots`（Shot）**，不是 legacy `shots`（RenderUnit）。
// 三个身份在这里是分开显示的：
//   · 镜（本页编辑的对象）—— `story_shots` 一行，人写的内容
//   · 生成段（右上角「段」标签）—— `shots` 一行，由投影派生，人只能看不能直接写
//   · 候选（段上的视频数）—— `shot_videos`，删除时受候选保护约束
//
// 所有写入都走一个接口：PATCH /api/projects/:id/storyboard/shots/:sid
// （内容 → 资产 → 站位 → 动作 → 重投影，同一事务；见 lib/core/render/story-shot-edit.js）
import { useCallback, useEffect, useMemo, useState } from 'react';
import clsx from 'clsx';
import {
  AlertTriangle, ArrowDown, ArrowUp, Clapperboard, Film, Layers, Plus, RefreshCw,
  Save, Sparkles, Trash2, Wand2, X,
} from 'lucide-react';
import { api } from '../lib/api.js';
import { Button, EmptyState, Field, Input, Select, Spinner, Textarea } from '../components/ui.jsx';
import { Modal } from '../components/overlays.jsx';
import PageHeader from '../components/PageHeader.jsx';
import { useToast } from '../components/toast.jsx';

const SHOT_SIZES = [
  ['extreme_wide', '大远景'], ['wide', '远景'], ['full', '全景'], ['medium_full', '中全景'],
  ['medium', '中景'], ['medium_close', '中近景'], ['close', '近景'], ['close_up', '特写'], ['extreme_close', '大特写'],
];
const CAM_DIRECTIONS = [['front', '正面'], ['three_quarter', '三四侧'], ['profile', '侧面'], ['over_shoulder', '过肩'], ['pov', '主观']];
const CAM_HEIGHTS = [['eye', '平视'], ['slight_low', '微仰'], ['slight_high', '微俯'], ['low', '仰拍'], ['high', '俯拍'], ['extreme_low', '大仰'], ['extreme_high', '大俯'], ['bird_eye', '鸟瞰']];
const MOVEMENTS = [
  ['static', '固定'], ['pan_left', '左摇'], ['pan_right', '右摇'], ['truck_left', '左移'], ['truck_right', '右移'],
  ['pedestal_up', '升'], ['pedestal_down', '降'], ['dolly_in', '推'], ['dolly_out', '拉'], ['tracking', '跟'],
  ['crane', '摇臂'], ['arc', '环绕'], ['jib', '升降臂'], ['zoom_in', '变焦推'], ['zoom_out', '变焦拉'],
  ['snap_zoom', '急推'], ['dolly_zoom', '移焦变焦'], ['handheld_light', '轻手持'], ['handheld', '手持'],
  ['handheld_shaky', '晃手持'], ['snorricam', '贴身机位'], ['long_take', '长镜头'],
];
const PURPOSES = [['establish', '建立'], ['advance', '推进'], ['react', '反应'], ['reveal', '揭示'], ['turn', '转折'], ['close', '收束'], ['insert', '插入']];
const SPEED_RAMPS = [['none', '无'], ['slow_in', '慢入'], ['slow_out', '慢出'], ['hold', '定格'], ['ramp', '变速']];
const POSTURES = [['standing', '站'], ['sitting', '坐'], ['sitting_supported', '倚坐'], ['crouch', '蹲'], ['kneel', '跪'], ['lying', '躺'], ['lean', '倚'], ['walking', '行走']];
const ACTION_TYPES = [['locomotion', '位移'], ['manipulation', '操作'], ['combat', '打斗'], ['expression', '表情'], ['reaction', '反应'], ['environment', '环境']];
const TIERS = [['T1', 'T1 主'], ['T2', 'T2 次'], ['T3', 'T3 微']];
// 场景（scene）不在这里：一场戏只有一个场景，按场次绑定（见下方「本场次场景」）。
const ROLES = [['character', '人物'], ['prop', '道具'], ['costume', '服装'], ['age', '年龄'], ['voice', '音色']];

const labelOf = (pairs, v) => (pairs.find(([k]) => k === v) || [, v || '—'])[1];
const num = (v, d = 0) => (v === '' || v === null || v === undefined || Number.isNaN(Number(v)) ? d : Number(v));

function L({ label, hint, children }) {
  return (
    <label className="flex flex-col gap-1">
      <span className="text-[10.5px] font-medium uppercase tracking-wide text-[var(--fg-4)]">{label}</span>
      {children}
      {hint ? <span className="text-[10.5px] leading-relaxed text-[var(--fg-4)]">{hint}</span> : null}
    </label>
  );
}

function Chip({ active, onClick, children }) {
  return (
    <button
      type="button"
      onClick={onClick}
      className={clsx(
        'rounded-full border px-2 py-0.5 text-[11px] transition-colors',
        active
          ? 'border-[color-mix(in_srgb,var(--accent)_45%,transparent)] bg-[color-mix(in_srgb,var(--accent)_14%,transparent)] text-[var(--accent)]'
          : 'border-[var(--line)] text-[var(--fg-3)] hover:border-[var(--line-strong)] hover:text-[var(--fg)]',
      )}
    >
      {children}
    </button>
  );
}

export default function DirectorStoryboardPage({ projectId, chapters = [], onRefresh, readOnly = false }) {
  const toast = useToast();
  const [view, setView] = useState(null);
  const [assets, setAssets] = useState([]);
  const [loading, setLoading] = useState(true);
  const [err, setErr] = useState('');
  const [busy, setBusy] = useState('');
  const [chapterId, setChapterId] = useState('');
  const [sceneUid, setSceneUid] = useState('');
  const [selectedId, setSelectedId] = useState('');
  const [draft, setDraft] = useState(null);
  const [createOpen, setCreateOpen] = useState(false);
  const [createForm, setCreateForm] = useState({ sceneMode: '__new', sceneKey: '', visual: '', duration: 5, shot_size: 'medium', cam_direction: 'front', movement: 'static', purpose: 'advance' });
  const [compileOpen, setCompileOpen] = useState(false);
  const [compileTrack, setCompileTrack] = useState('h3');
  const [compile, setCompile] = useState(null);
  const [unresolvedOpen, setUnresolvedOpen] = useState(false);

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const [v, a] = await Promise.all([
        api.get('/api/projects/' + projectId + '/storyboard'),
        api.get('/api/projects/' + projectId + '/assets').catch(() => []),
      ]);
      setView(v);
      setAssets(Array.isArray(a) ? a : []);
      setErr('');
      setChapterId((cur) => {
        if (cur && v.chapters.some((c) => c.id === cur)) return cur;
        const withShots = v.chapters.find((c) => c.shotCount > 0);
        return (withShots || v.chapters[0] || {}).id || '';
      });
    } catch (e) {
      setErr(e.message || '加载失败');
    } finally {
      setLoading(false);
    }
  }, [projectId]);

  useEffect(() => { load(); }, [load]);

  const shots = view?.shots || [];
  const chapterShots = useMemo(
    () => shots.filter((s) => s.chapter_id === chapterId && (!sceneUid || s.scene_uid === sceneUid)),
    [shots, chapterId, sceneUid],
  );
  const chapterScenes = useMemo(
    () => (view?.scenes || []).filter((s) => s.chapter_id === chapterId),
    [view, chapterId],
  );
  const current = chapterShots.find((s) => s.id === selectedId) || null;

  useEffect(() => {
    if (!chapterShots.length) { setSelectedId(''); return; }
    if (!chapterShots.some((s) => s.id === selectedId)) setSelectedId(chapterShots[0].id);
  }, [chapterShots, selectedId]);

  // 选中镜 → 生成草稿（内容 + 资产分组 + 站位 + 动作）
  useEffect(() => {
    if (!current) { setDraft(null); return; }
    const byRole = {};
    for (const [role] of ROLES) byRole[role] = [...(current.assets_by_role?.[role] || [])];
    setDraft({
      content: {
        visual_content: current.visual_content,
        composition: current.composition,
        lighting: current.lighting,
        shot_size: current.shot_size || 'medium',
        cam_direction: current.cam_direction || 'front',
        cam_height: current.cam_height || 'eye',
        lens_mm: current.lens_mm || 0,
        movement: current.movement || 'static',
        movement_amp: current.movement_amp || 'none',
        speed_ramp: current.speed_ramp || 'none',
        composition_rule: current.composition_rule,
        cam_note: current.cam_note,
        dialogue: current.dialogue,
        narration: current.narration,
        sfx: current.sfx,
        music_cue: current.music_cue,
        story_duration: current.story_duration || 5,
        purpose: current.purpose || 'advance',
        dramatic_value: current.dramatic_value || 0,
        info_delta: current.info_delta,
        is_cut_point: !!current.is_cut_point,
      },
      assets: byRole,
      blockings: (current.blockings || []).map((b) => ({
        character_id: b.character_id,
        position_abs: b.position_abs || '',
        facing: b.facing || '',
        gaze_target: b.gaze_target || '',
        posture: b.posture || 'standing',
        in_frame: Number(b.in_frame ?? 1),
        distance_to_camera: b.distance_to_camera ?? '',
      })),
      actions: (current.actions || []).map((a) => ({
        id: a.id, actor_id: a.actor_id || '', action_type: a.action_type || 'manipulation',
        tier: a.tier || 'T1', t_from: Number(a.t_from || 0), t_to: Number(a.t_to || 0),
        follow_through: a.follow_through || '', recovery: a.recovery || '',
      })),
    });
  }, [current?.id]);  // eslint-disable-line react-hooks/exhaustive-deps

  const setContent = (k, v) => setDraft((d) => (d ? { ...d, content: { ...d.content, [k]: v } } : d));
  const toggleRole = (role, assetId) => setDraft((d) => {
    if (!d) return d;
    const cur = new Set(d.assets[role] || []);
    if (cur.has(assetId)) cur.delete(assetId); else cur.add(assetId);
    return { ...d, assets: { ...d.assets, [role]: [...cur] } };
  });
  const setBlocking = (idx, k, v) => setDraft((d) => {
    if (!d) return d;
    const rows = d.blockings.map((r, i) => (i === idx ? { ...r, [k]: v } : r));
    return { ...d, blockings: rows };
  });
  const setAction = (idx, k, v) => setDraft((d) => {
    if (!d) return d;
    const rows = d.actions.map((r, i) => (i === idx ? { ...r, [k]: v } : r));
    return { ...d, actions: rows };
  });

  const assetsOf = (role) => assets.filter((a) => a.category === role);
  const assetName = (id) => (assets.find((a) => a.id === id) || {}).name || String(id).slice(0, 8);

  async function save() {
    if (!current || !draft) return;
    setBusy('save');
    try {
      const assetsPayload = [];
      for (const [role] of ROLES) {
        (draft.assets[role] || []).forEach((id, i) => assetsPayload.push({ role, asset_id: id, order_no: i + 1 }));
      }
      const body = {
        content: { ...draft.content, story_duration: num(draft.content.story_duration, 5) },
        assets: assetsPayload,
        blockings: draft.blockings.filter((b) => b.character_id).map((b) => ({
          character_id: b.character_id,
          position_abs: b.position_abs,
          facing: b.facing,
          gaze_target: b.gaze_target,
          posture: b.posture || 'standing',
          in_frame: Number(b.in_frame) ? 1 : 0,
          distance_to_camera: b.distance_to_camera === '' ? null : Number(b.distance_to_camera),
        })),
        actions: draft.actions.map((a) => ({
          ...(a.id ? { id: a.id } : {}),
          actor_id: a.actor_id,
          action_type: a.action_type,
          tier: a.tier,
          t_from: num(a.t_from),
          t_to: num(a.t_to),
          follow_through: a.follow_through,
          recovery: a.recovery,
        })),
      };
      const r = await api.patch('/api/projects/' + projectId + '/storyboard/shots/' + current.id, body);
      toast.success('已保存：镜 ' + current.shot_no + (r.segment_id ? '，段 ' + String(r.segment_id).slice(0, 10) : ''));
      await load();
      if (onRefresh) onRefresh();
    } catch (e) {
      toast.error(e.message);
    } finally {
      setBusy('');
    }
  }

  async function remove() {
    if (!current) return;
    if (!(await toast.confirm('删除镜 ' + current.shot_no + '？会整章重新编号并重投影。', { danger: true }))) return;
    setBusy('del');
    try {
      await api.del('/api/projects/' + projectId + '/storyboard/shots/' + current.id);
      toast.success('已删除');
      await load();
      if (onRefresh) onRefresh();
    } catch (e) {
      toast.error(e.message);
    } finally {
      setBusy('');
    }
  }

  async function move(dir) {
    const ids = chapterShots.map((s) => s.id);
    const i = ids.indexOf(current.id);
    const j = i + dir;
    if (i < 0 || j < 0 || j >= ids.length) return;
    [ids[i], ids[j]] = [ids[j], ids[i]];
    setBusy('order');
    try {
      await api.post('/api/projects/' + projectId + '/storyboard/reorder', { chapterId, orderedIds: ids });
      await load();
      if (onRefresh) onRefresh();
    } catch (e) {
      toast.error(e.message);
    } finally {
      setBusy('');
    }
  }

  async function createShot() {
    const ch = (view?.chapters || []).find((c) => c.id === chapterId);
    if (!ch) return;
    const isNewScene = createForm.sceneMode === '__new';
    const sceneKey = isNewScene ? String(createForm.sceneKey || '').trim() : createForm.sceneMode;
    if (isNewScene && !sceneKey) { toast.error('新场次要有名字，例如 S03'); return; }
    const scene = chapterScenes.find((s) => s.scene_key === sceneKey);
    const sceneUid = scene?.scene_uid || ('sc_' + String(chapterId).slice(0, 8) + '_' + sceneKey);
    setBusy('create');
    try {
      const r = await api.post('/api/projects/' + projectId + '/shots', {
        chapter: ch.title,
        scene_name: sceneKey,
        scene_uid: sceneUid,
        visual: createForm.visual || '（待填画面描述）',
        duration: num(createForm.duration, 5),
        story: {
          shot_size: createForm.shot_size,
          cam_direction: createForm.cam_direction,
          movement: createForm.movement,
          purpose: createForm.purpose,
        },
      });
      setCreateOpen(false);
      setCreateForm((f) => ({ ...f, visual: '' }));
      await load();
      if (r.story_shot_id) setSelectedId(r.story_shot_id);
      toast.success('已新建镜');
      if (onRefresh) onRefresh();
    } catch (e) {
      toast.error(e.message);
    } finally {
      setBusy('');
    }
  }

  async function setSceneAssetFor(assetId) {
    if (!current) return;
    setBusy('scene');
    try {
      await api.post('/api/projects/' + projectId + '/storyboard/scene-asset', {
        chapterId,
        sceneUid: current.scene_uid,
        sceneKey: current.scene_key,
        assetId,
      });
      await load();
      toast.success(assetId ? '本场次场景已绑定（同场次全部镜已同步）' : '已解除本场次场景');
      if (onRefresh) onRefresh();
    } catch (e) {
      toast.error(e.message);
    } finally {
      setBusy('');
    }
  }

  async function insertBefore() {
    if (!current) return;
    const ch = (view?.chapters || []).find((c) => c.id === chapterId);
    setBusy('insert');
    try {
      const r = await api.post('/api/projects/' + projectId + '/shots?insert_at=' + current.shot_no, {
        chapter: ch.title,
        scene_name: current.scene_key,
        scene_uid: current.scene_uid,
        visual: '（新插入的镜）',
        duration: 5,
        story: { shot_size: current.shot_size || 'medium', cam_direction: current.cam_direction || 'front', movement: 'static' },
      });
      await load();
      if (r.story_shot_id) setSelectedId(r.story_shot_id);
      toast.success('已在第 ' + current.shot_no + ' 位插入');
      if (onRefresh) onRefresh();
    } catch (e) {
      toast.error(e.message);
    } finally {
      setBusy('');
    }
  }

  async function runCompile(track) {
    setCompileTrack(track);
    setCompileOpen(true);
    setCompile(null);
    try {
      const r = await api.get('/api/projects/' + projectId + '/storyboard/compile?track=' + track);
      setCompile(r);
    } catch (e) {
      toast.error(e.message);
    }
  }

  if (loading && !view) {
    return <div className="panel flex items-center justify-center gap-3 px-6 py-16"><Spinner size={18} /><span className="text-[12px] text-[var(--fg-3)]">导演工作台加载中…</span></div>;
  }
  if (err) {
    return <div className="panel flex flex-col gap-3 px-6 py-10"><p className="m-0 text-[12.5px] text-[var(--fg-3)]">加载失败：{err}</p><div><Button variant="secondary" onClick={load}>重试</Button></div></div>;
  }

  const structured = !!view?.structured;
  const unresolved = view?.unresolved;

  return (
    <div className="flex flex-col gap-4">
      <PageHeader
        eyebrow="Director Storyboard"
        title="导演分镜工作台"
        badge={structured ? '结构化' : '旧链路'}
        description="创作主体是 Shot（story_shots 一行）；生成段（shots）与候选（shot_videos）由投影和生成派生，这里只读不直接写。"
        actions={
          <>
            <Button variant="ghost" size="sm" onClick={load} disabled={busy === 'load'}>
              <RefreshCw size={14} /> 刷新
            </Button>
            <Button variant="ghost" size="sm" onClick={() => setUnresolvedOpen(true)}>
              <AlertTriangle size={14} /> 未决段 {unresolved ? (unresolved.items.length) : ''}
            </Button>
            <Button variant="secondary" size="sm" onClick={() => runCompile('h3')}>
              <Wand2 size={14} /> 编译 H3
            </Button>
            <Button variant="secondary" size="sm" onClick={() => runCompile('seedance')}>
              <Sparkles size={14} /> 编译 Seedance
            </Button>
          </>
        }
      />

      {!structured ? (
        <div className="panel flex flex-wrap items-center justify-between gap-3 border-[color-mix(in_srgb,var(--warn,#f5a524)_35%,transparent)] px-4 py-3">
          <p className="m-0 max-w-3xl text-[12px] leading-relaxed text-[var(--fg-2)]">
            这个项目是旧链路（<code className="text-[var(--fg)]">structured_spec=0</code>）：镜头存在 legacy <code className="text-[var(--fg)]">shots</code> 表里，
            没有 Shot / RenderUnit 的身份分离。切换到结构化模式后才能用这份工作台；<b>切换只改行为，不删任何已有数据</b>。
          </p>
          <Button
            variant="primary"
            size="sm"
            onClick={async () => {
              try {
                await api.post('/api/projects/' + projectId + '/structured-spec', { on: true });
                toast.success('已切换为结构化项目');
                await load();
                if (onRefresh) onRefresh();
              } catch (e) { toast.error(e.message); }
            }}
          >
            切换为结构化项目
          </Button>
        </div>
      ) : null}

      <div className="grid gap-4 lg:grid-cols-[164px_236px_minmax(0,1fr)]">
        {/* 左：章节 / 场次 */}
        <aside className="flex h-fit flex-col gap-3 lg:sticky lg:top-[74px] lg:max-h-[calc(100vh-96px)] lg:overflow-y-auto">
          <div className="panel p-2">
            <p className="section-label px-2 pb-1.5 pt-1">章节</p>
            {(view?.chapters || []).map((c) => {
              const active = c.id === chapterId;
              return (
                <button
                  key={c.id}
                  type="button"
                  onClick={() => { setChapterId(c.id); setSceneUid(''); }}
                  data-active={active}
                  className="nav-item"
                >
                  <span className="flex-1 truncate text-left">{c.title}</span>
                  <span className="font-mono text-[10px] text-[var(--fg-4)]">{c.shotCount}</span>
                </button>
              );
            })}
            {!(view?.chapters || []).length ? <p className="m-0 px-2 py-3 text-[11.5px] text-[var(--fg-4)]">还没有章节，先去「章节管理」建一章。</p> : null}
          </div>
          <div className="panel p-2">
            <p className="section-label px-2 pb-1.5 pt-1">场次</p>
            <button type="button" onClick={() => setSceneUid('')} data-active={sceneUid === ''} className="nav-item">
              <span className="flex-1 text-left">全部场次</span>
              <span className="font-mono text-[10px] text-[var(--fg-4)]">{chapterShots.length}</span>
            </button>
            {chapterScenes.map((s) => (
              <button
                key={s.scene_uid || s.scene_key}
                type="button"
                onClick={() => setSceneUid(s.scene_uid)}
                data-active={sceneUid === s.scene_uid}
                className="nav-item"
              >
                <span className="flex-1 truncate text-left">{s.scene_key}</span>
                <span className="font-mono text-[10px] text-[var(--fg-4)]">{s.shotCount}</span>
              </button>
            ))}
          </div>
          <div className="panel flex flex-col gap-1.5 p-3.5 text-[11px] text-[var(--fg-3)]">
            <div className="flex items-center justify-between"><span>镜总数</span><span className="font-mono text-[var(--fg-2)]">{view?.counts?.shots ?? 0}</span></div>
            <div className="flex items-center justify-between"><span>缺画面描述</span><span className="font-mono text-[var(--fg-2)]">{view?.counts?.missing_visual ?? 0}</span></div>
            <div className="flex items-center justify-between"><span>未绑人物</span><span className="font-mono text-[var(--fg-2)]">{view?.counts?.no_character ?? 0}</span></div>
            <div className="flex items-center justify-between"><span>未决/冲突段</span><span className="font-mono text-[var(--fg-2)]">{unresolved?.items?.length ?? 0}</span></div>
          </div>
        </aside>

        {/* 中：镜列表 */}
        <section className="flex flex-col gap-2 lg:sticky lg:top-[74px] lg:self-start">
          <div className="flex items-center gap-1.5">
            <Button variant="secondary" size="sm" className="flex-1" onClick={() => setCreateOpen(true)} disabled={!chapterId || readOnly}>
              <Plus size={14} /> 新建镜
            </Button>
            <Button variant="ghost" size="sm" onClick={insertBefore} disabled={!current || readOnly}>
              <Plus size={13} /> 在此插入
            </Button>
          </div>
          <div className="panel max-h-[calc(100vh-300px)] min-h-[320px] overflow-y-auto p-1.5">
            {chapterShots.map((s) => {
              const active = s.id === selectedId;
              return (
                <button
                  key={s.id}
                  type="button"
                  onClick={() => setSelectedId(s.id)}
                  className={clsx(
                    'mb-1 flex w-full flex-col gap-1 rounded-lg border px-2.5 py-2 text-left transition-colors',
                    active ? 'border-[color-mix(in_srgb,var(--accent)_45%,transparent)] bg-[color-mix(in_srgb,var(--accent)_8%,transparent)]' : 'border-transparent hover:bg-white/[0.04]',
                  )}
                >
                  <div className="flex items-center gap-1.5">
                    <span className="font-mono text-[11px] text-[var(--fg-4)]">#{s.shot_no}</span>
                    <span className="truncate text-[12px] font-medium text-[var(--fg)]">{s.visual_content || '（无画面描述）'}</span>
                  </div>
                  <div className="flex flex-wrap items-center gap-1 text-[10px] text-[var(--fg-4)]">
                    <span>{s.scene_key}</span>
                    <span>·</span>
                    <span>{labelOf(SHOT_SIZES, s.shot_size)}</span>
                    <span>·</span>
                    <span>{s.story_duration || 0}s</span>
                    {s.movement && s.movement !== 'static' ? <><span>·</span><span>{labelOf(MOVEMENTS, s.movement)}</span></> : null}
                    {s.segment ? (
                      <span className={clsx('ml-auto rounded px-1', s.segment.candidates ? 'bg-[color-mix(in_srgb,var(--accent)_16%,transparent)] text-[var(--accent)]' : 'text-[var(--fg-4)]')}>
                        段{s.segment.idx ?? '?'}{s.segment.candidates ? ' · 候选' + s.segment.candidates : ''}
                      </span>
                    ) : <span className="ml-auto text-[var(--fg-4)]">无段</span>}
                  </div>
                </button>
              );
            })}
            {!chapterShots.length ? (
              <div className="px-2 py-8 text-center text-[11.5px] text-[var(--fg-4)]">这一章还没有镜。点「新建镜」开始。</div>
            ) : null}
          </div>
        </section>

        {/* 右：镜编辑器 */}
        <section className="min-w-0">
          {!current || !draft ? (
            <div className="panel flex items-center justify-center px-6 py-16">
              <EmptyState icon={Clapperboard} title="选一个镜开始设计" description="左侧选章节与场次，中间点一个镜；这里会出现景别 / 机位 / 运镜 / 台词 / 站位 / 动作。" />
            </div>
          ) : (
            <div className="flex flex-col gap-3">
              <div className="panel flex flex-wrap items-center gap-2 px-3.5 py-2.5">
                <span className="font-mono text-[11px] text-[var(--fg-4)]">#{current.shot_no}</span>
                <span className="text-[12px] text-[var(--fg-2)]">{current.scene_key}</span>
                {current.segment ? (
                  <span className="inline-flex items-center gap-1 rounded-full border border-[var(--line)] px-2 py-0.5 text-[10.5px] text-[var(--fg-3)]">
                    <Layers size={11} /> 段 {String(current.segment.id).slice(0, 10)} · idx {current.segment.idx ?? '—'}
                    {current.segment.candidates ? ' · 候选 ' + current.segment.candidates : ''}
                  </span>
                ) : <span className="text-[10.5px] text-[var(--fg-4)]">未投影出段</span>}
                <div className="ml-auto flex items-center gap-1">
                  <Button variant="ghost" size="iconSm" title="上移" onClick={() => move(-1)} disabled={readOnly || busy === 'order'}><ArrowUp size={13} /></Button>
                  <Button variant="ghost" size="iconSm" title="下移" onClick={() => move(1)} disabled={readOnly || busy === 'order'}><ArrowDown size={13} /></Button>
                  <Button variant="ghost" size="iconSm" title="删除" onClick={remove} disabled={readOnly || busy === 'del'}><Trash2 size={13} /></Button>
                  <Button variant="primary" size="sm" onClick={save} disabled={readOnly || busy === 'save'}>
                    {busy === 'save' ? <Spinner size={13} /> : <Save size={13} />} 保存
                  </Button>
                </div>
              </div>

              <div className="panel flex flex-wrap items-center gap-2.5 px-3.5 py-2.5">
                <span className="section-label m-0">本场次场景</span>
                <Select
                  size="sm"
                  className="w-52"
                  value={current.scene_id || ''}
                  onChange={setSceneAssetFor}
                  disabled={readOnly || busy === 'scene'}
                  items={[{ value: '', label: '（未绑定场景资产）' }, ...assetsOf('scene').map((a) => ({ value: a.id, label: a.name }))]}
                />
                <span className="text-[10.5px] leading-relaxed text-[var(--fg-4)]">
                  一场戏只有一个场景：绑定会写场次基线（scene_states）并同步本场次 {chapterShots.filter((s) => s.scene_uid === current.scene_uid).length} 个镜
                </span>
              </div>

              {/* 右栏按「窄列」设计：所有子网格最多两列，避免控件被压成空括号 */}
              <div className="flex flex-col gap-3">
                <div className="panel flex flex-col gap-3 p-3.5">
                  <p className="section-label m-0">镜头</p>
                  <Field label="画面描述（这一镜拍什么）">
                    <Textarea rows={3} value={draft.content.visual_content} onChange={(e) => setContent('visual_content', e.target.value)} placeholder="谁、在哪、做什么、朝向哪；景别单独选，不要写在这里" />
                  </Field>
                  <div className="grid grid-cols-2 gap-2.5">
                    <L label="景别"><Select size="sm" value={draft.content.shot_size} onChange={(v) => setContent('shot_size', v)} items={SHOT_SIZES.map(([value, label]) => ({ value, label }))} /></L>
                    <L label="运镜"><Select size="sm" value={draft.content.movement} onChange={(v) => setContent('movement', v)} items={MOVEMENTS.map(([value, label]) => ({ value, label }))} /></L>
                    <L label="机位方向"><Select size="sm" value={draft.content.cam_direction} onChange={(v) => setContent('cam_direction', v)} items={CAM_DIRECTIONS.map(([value, label]) => ({ value, label }))} /></L>
                    <L label="机位高度"><Select size="sm" value={draft.content.cam_height} onChange={(v) => setContent('cam_height', v)} items={CAM_HEIGHTS.map(([value, label]) => ({ value, label }))} /></L>
                    <L label="焦距 mm"><Input type="number" value={draft.content.lens_mm} onChange={(e) => setContent('lens_mm', e.target.value)} /></L>
                    <L label="时长（秒）"><Input type="number" step="0.5" value={draft.content.story_duration} onChange={(e) => setContent('story_duration', e.target.value)} /></L>
                    <L label="目的"><Select size="sm" value={draft.content.purpose} onChange={(v) => setContent('purpose', v)} items={PURPOSES.map(([value, label]) => ({ value, label }))} /></L>
                    <L label="变速"><Select size="sm" value={draft.content.speed_ramp} onChange={(v) => setContent('speed_ramp', v)} items={SPEED_RAMPS.map(([value, label]) => ({ value, label }))} /></L>
                  </div>
                  <Field label="光位"><Input value={draft.content.lighting} onChange={(e) => setContent('lighting', e.target.value)} placeholder="如：侧逆光，窗在右后" /></Field>
                  <Field label="构图"><Input value={draft.content.composition} onChange={(e) => setContent('composition', e.target.value)} placeholder="如：左三分，人物占画面左 1/3" /></Field>
                  <Field label="构图规则"><Input value={draft.content.composition_rule} onChange={(e) => setContent('composition_rule', e.target.value)} placeholder="如：低机位压迫式构图" /></Field>
                  <Field label="运镜说明"><Input value={draft.content.cam_note} onChange={(e) => setContent('cam_note', e.target.value)} placeholder="一句话，给提示词用" /></Field>
                  <label className="flex items-center gap-2 text-[11.5px] text-[var(--fg-3)]">
                    <input type="checkbox" checked={!!draft.content.is_cut_point} onChange={(e) => setContent('is_cut_point', e.target.checked)} />
                    这是切点（可与下一镜硬切，不做衔接）
                  </label>
                </div>

                <div className="panel flex flex-col gap-2.5 p-3.5">
                  <p className="section-label m-0">台词 / 旁白 / 声音</p>
                  <Field label="台词（保留原话，不改写）"><Textarea rows={2} value={draft.content.dialogue} onChange={(e) => setContent('dialogue', e.target.value)} /></Field>
                  <Field label="旁白"><Textarea rows={2} value={draft.content.narration} onChange={(e) => setContent('narration', e.target.value)} /></Field>
                  <div className="grid grid-cols-2 gap-2.5">
                    <L label="音效"><Input value={draft.content.sfx} onChange={(e) => setContent('sfx', e.target.value)} /></L>
                    <L label="配乐提示"><Input value={draft.content.music_cue} onChange={(e) => setContent('music_cue', e.target.value)} /></L>
                  </div>
                </div>

                <div className="panel flex flex-col gap-2 p-3.5">
                  <p className="section-label m-0">资产绑定</p>
                  <span className="text-[10.5px] leading-relaxed text-[var(--fg-4)]">写 shot_assets（A3）；场景在上一行按场次绑定，不在这里</span>
                  {ROLES.map(([role, roleLabel]) => {
                    const list = assetsOf(role);
                    return (
                      <div key={role} className="flex flex-col gap-1">
                        <span className="text-[10.5px] text-[var(--fg-4)]">{roleLabel}</span>
                        <div className="flex flex-wrap gap-1.5">
                          {list.length ? list.map((a) => (
                            <Chip key={a.id} active={(draft.assets[role] || []).includes(a.id)} onClick={() => toggleRole(role, a.id)}>{a.name}</Chip>
                          )) : <span className="text-[10.5px] text-[var(--fg-4)]">素材库没有{roleLabel}</span>}
                        </div>
                      </div>
                    );
                  })}
                </div>

                <div className="panel flex flex-col gap-2 p-3.5">
                  <p className="section-label m-0">人物站位</p>
                  <span className="text-[10.5px] text-[var(--fg-4)]">写 shot_blockings（A4）；每绑定一个人物一行</span>
                  {(draft.assets.character || []).length ? (draft.assets.character || []).map((cid) => {
                    const row = draft.blockings.find((b) => b.character_id === cid) || { character_id: cid, position_abs: '', facing: '', gaze_target: '', posture: 'standing', in_frame: 1, distance_to_camera: '' };
                    const ri = draft.blockings.findIndex((b) => b.character_id === cid);
                    const set = (k, v) => {
                      if (ri >= 0) setBlocking(ri, k, v);
                      else setDraft((d) => (d ? { ...d, blockings: [...d.blockings, { ...row, [k]: v }] } : d));
                    };
                    return (
                      <div key={cid} className="flex flex-col gap-2 rounded-lg border border-[var(--line)] p-2">
                        <div className="flex items-center justify-between">
                          <span className="truncate text-[11.5px] font-medium text-[var(--fg)]">{assetName(cid)}</span>
                          <label className="flex items-center gap-1 text-[10.5px] text-[var(--fg-4)]">
                            <input type="checkbox" checked={Number(row.in_frame ?? 1) === 1} onChange={(e) => set('in_frame', e.target.checked ? 1 : 0)} />
                            在画内
                          </label>
                        </div>
                        <div className="grid grid-cols-2 gap-2">
                          <L label="位置"><Input value={row.position_abs} onChange={(e) => set('position_abs', e.target.value)} placeholder="左三分之一" /></L>
                          <L label="朝向"><Input value={row.facing} onChange={(e) => set('facing', e.target.value)} placeholder="朝画面右侧" /></L>
                          <L label="视线"><Input value={row.gaze_target} onChange={(e) => set('gaze_target', e.target.value)} placeholder="门外" /></L>
                          <L label="体态"><Select size="sm" value={row.posture} onChange={(v) => set('posture', v)} items={POSTURES.map(([value, label]) => ({ value, label }))} /></L>
                        </div>
                      </div>
                    );
                  }) : <p className="m-0 text-[11.5px] text-[var(--fg-4)]">先在上面绑定人物，这里才会出现站位行。</p>}
                </div>

                <div className="panel flex flex-col gap-2 p-3.5">
                  <div className="flex items-center justify-between">
                    <p className="section-label m-0">动作（含时间）</p>
                    <Button
                      variant="ghost" size="sm"
                      onClick={() => setDraft((d) => (d ? { ...d, actions: [...d.actions, { actor_id: (d.assets.character || [])[0] || '', action_type: 'manipulation', tier: 'T1', t_from: 0, t_to: num(d.content.story_duration, 5), follow_through: '', recovery: '' }] } : d))}
                    >
                      <Plus size={12} /> 加一条
                    </Button>
                  </div>
                  {draft.actions.length ? draft.actions.map((a, i) => (
                    <div key={a.id || 'new' + i} className="flex flex-col gap-2 rounded-lg border border-[var(--line)] p-2">
                      <div className="flex items-center justify-between">
                        <span className="text-[10.5px] text-[var(--fg-4)]">动作 {i + 1}{a.id ? '' : '（未保存）'}</span>
                        <Button variant="ghost" size="iconSm" title="删除这条动作" onClick={() => setDraft((d) => ({ ...d, actions: d.actions.filter((_, j) => j !== i) }))}><X size={12} /></Button>
                      </div>
                      <div className="grid grid-cols-2 gap-2">
                        <L label="主体">
                          <Select
                            size="sm"
                            value={a.actor_id}
                            onChange={(v) => setAction(i, 'actor_id', v)}
                            items={[{ value: '', label: '（无主体）' }, ...(draft.assets.character || []).map((id) => ({ value: id, label: assetName(id) }))]}
                          />
                        </L>
                        <L label="类型"><Select size="sm" value={a.action_type} onChange={(v) => setAction(i, 'action_type', v)} items={ACTION_TYPES.map(([value, label]) => ({ value, label }))} /></L>
                        <L label="层级"><Select size="sm" value={a.tier} onChange={(v) => setAction(i, 'tier', v)} items={TIERS.map(([value, label]) => ({ value, label }))} /></L>
                        <L label="起（秒）"><Input type="number" step="0.1" value={a.t_from} onChange={(e) => setAction(i, 't_from', e.target.value)} /></L>
                        <L label="止（秒）"><Input type="number" step="0.1" value={a.t_to} onChange={(e) => setAction(i, 't_to', e.target.value)} /></L>
                        <L label="跟随"><Input value={a.follow_through} onChange={(e) => setAction(i, 'follow_through', e.target.value)} /></L>
                      </div>
                      <L label="收势"><Input value={a.recovery} onChange={(e) => setAction(i, 'recovery', e.target.value)} /></L>
                    </div>
                  )) : <p className="m-0 text-[11.5px] text-[var(--fg-4)]">还没有动作行。加一条，写清起止时间与主体。</p>}
                </div>
              </div>
            </div>
          )}
        </section>
      </div>

      {/* 新建镜 */}
      <Modal
        open={createOpen}
        onOpenChange={setCreateOpen}
        title="新建镜"
        description="新建后可直接在右侧继续设计景别/机位/运镜；创建与投影在同一事务内完成。"
        footer={
          <>
            <Button variant="ghost" onClick={() => setCreateOpen(false)}>取消</Button>
            <Button variant="primary" onClick={createShot} disabled={busy === 'create'}>{busy === 'create' ? <Spinner size={13} /> : <Plus size={13} />} 创建</Button>
          </>
        }
      >
        <div className="flex flex-col gap-3">
          <Field label="场次">
            <Select
              value={createForm.sceneMode}
              onChange={(v) => setCreateForm((f) => ({ ...f, sceneMode: v }))}
              items={[
                ...chapterScenes.map((s) => ({ value: s.scene_key, label: s.scene_key + '（已有 ' + s.shotCount + ' 镜）' })),
                { value: '__new', label: '＋ 新场次' },
              ]}
            />
          </Field>
          {createForm.sceneMode === '__new' ? (
            <Field label="新场次名" hint="例如 S03；场次身份由系统生成，改名不影响已有镜">
              <Input value={createForm.sceneKey} onChange={(e) => setCreateForm((f) => ({ ...f, sceneKey: e.target.value }))} placeholder="S03" />
            </Field>
          ) : null}
          <Field label="画面描述">
            <Textarea rows={3} value={createForm.visual} onChange={(e) => setCreateForm((f) => ({ ...f, visual: e.target.value }))} />
          </Field>
          <div className="grid grid-cols-2 gap-2.5">
            <L label="景别"><Select size="sm" value={createForm.shot_size} onChange={(v) => setCreateForm((f) => ({ ...f, shot_size: v }))} items={SHOT_SIZES.map(([value, label]) => ({ value, label }))} /></L>
            <L label="机位方向"><Select size="sm" value={createForm.cam_direction} onChange={(v) => setCreateForm((f) => ({ ...f, cam_direction: v }))} items={CAM_DIRECTIONS.map(([value, label]) => ({ value, label }))} /></L>
            <L label="运镜"><Select size="sm" value={createForm.movement} onChange={(v) => setCreateForm((f) => ({ ...f, movement: v }))} items={MOVEMENTS.map(([value, label]) => ({ value, label }))} /></L>
            <L label="时长（秒）"><Input type="number" step="0.5" value={createForm.duration} onChange={(e) => setCreateForm((f) => ({ ...f, duration: e.target.value }))} /></L>
          </div>
        </div>
      </Modal>

      {/* 编译 */}
      <Modal
        open={compileOpen}
        onOpenChange={setCompileOpen}
        size="xl"
        title={'编译预览 · ' + (compileTrack === 'h3' ? 'MiniMax H3' : 'Seedance')}
        description="只读编译：把导演分镜按模型上限切成生成单元并产出提示词包草稿。不写任务、不提交模型。"
      >
        {!compile ? <div className="flex items-center gap-2 py-8"><Spinner size={16} /><span className="text-[12px] text-[var(--fg-3)]">编译中…</span></div> : (
          <div className="flex flex-col gap-3">
            <div className={clsx('rounded-xl border px-3 py-2.5 text-[12px] leading-relaxed',
              compile.status.configured
                ? 'border-[var(--line)] bg-white/[0.02] text-[var(--fg-2)]'
                : 'border-[color-mix(in_srgb,var(--warn,#f5a524)_40%,transparent)] bg-[color-mix(in_srgb,var(--warn,#f5a524)_8%,transparent)] text-[var(--fg-2)]')}>
              <b>{compile.status.configured ? '模型已配置' : '模型未配置'}</b> · {compile.status.detail}
            </div>
            <div className="flex flex-wrap gap-3 text-[11.5px] text-[var(--fg-3)]">
              <span>单元 {compile.summary.units}</span>
              <span>镜 {compile.summary.shots}</span>
              <span>总时长 {compile.summary.duration}s</span>
              <span>上限 {compile.max_seconds}s/段</span>
              <span className={compile.summary.warnings ? 'text-[var(--accent)]' : ''}>告警 {compile.summary.warnings}</span>
            </div>
            <div className="flex max-h-[52vh] flex-col gap-2 overflow-y-auto pr-1">
              {compile.units.map((u) => (
                <div key={u.unit_no} className="rounded-xl border border-[var(--line)] p-3">
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="font-mono text-[11px] text-[var(--fg-4)]">U{String(u.unit_no).padStart(2, '0')}</span>
                    <span className="text-[12px] text-[var(--fg)]">{u.chapter_title} / {u.scene_key}</span>
                    <span className="text-[11px] text-[var(--fg-3)]">镜 {u.shot_nos.join('+')} · {u.duration}s</span>
                    {u.over_limit ? <span className="rounded bg-[color-mix(in_srgb,var(--danger,#f04)_18%,transparent)] px-1.5 text-[10px] text-[var(--danger,#f04)]">超上限</span> : null}
                  </div>
                  <pre className="m-0 mt-2 max-h-[220px] overflow-auto whitespace-pre-wrap rounded-lg bg-black/25 p-2.5 text-[11.5px] leading-relaxed text-[var(--fg-2)]">{u.prompt.text}</pre>
                  {u.warnings.length ? (
                    <ul className="m-0 mt-1.5 flex list-none flex-col gap-0.5 p-0">
                      {u.warnings.map((w, i) => <li key={i} className="text-[10.5px] text-[var(--accent)]">· {w.message}</li>)}
                    </ul>
                  ) : null}
                </div>
              ))}
              {!compile.units.length ? <p className="m-0 text-[12px] text-[var(--fg-3)]">这一章还没有可分镜的镜。</p> : null}
            </div>
            <p className="m-0 text-[10.5px] leading-relaxed text-[var(--fg-4)]">{compile.note}</p>
          </div>
        )}
      </Modal>

      {/* 未决段 */}
      <Modal
        open={unresolvedOpen}
        onOpenChange={setUnresolvedOpen}
        size="lg"
        title="未决 / 冲突生成段"
        description="这些段无法证明属于哪一章。本轮只读展示：不自动删除、不自动认领、不阻断任何章节操作。"
      >
        <div className="flex flex-col gap-3">
          <div className="flex flex-wrap gap-3 text-[11.5px] text-[var(--fg-3)]">
            <span>无主未决 {unresolved?.counts?.ownerless ?? 0}</span>
            <span>多章冲突 {unresolved?.counts?.multi_chapter ?? 0}</span>
            <span>归属不一致 {unresolved?.counts?.mismatch ?? 0}</span>
            <span>带候选 {unresolved?.with_candidates ?? 0}</span>
          </div>
          <div className="max-h-[50vh] overflow-y-auto">
            {(unresolved?.items || []).length ? (
              <table className="w-full text-[11.5px]">
                <thead className="text-[10.5px] uppercase tracking-wide text-[var(--fg-4)]">
                  <tr><th className="text-left font-normal">段</th><th className="text-left font-normal">状态</th><th className="text-left font-normal">旧标题</th><th className="text-right font-normal">存活镜</th><th className="text-right font-normal">候选</th></tr>
                </thead>
                <tbody>
                  {(unresolved?.items || []).map((it) => (
                    <tr key={it.segment_id} className="border-t border-[var(--line)]">
                      <td className="py-1.5 font-mono text-[10.5px] text-[var(--fg-2)]">{String(it.segment_id).slice(0, 12)}</td>
                      <td className="py-1.5 text-[var(--fg-3)]">{it.state}</td>
                      <td className="py-1.5 text-[var(--fg-3)]">{it.title_snapshot || '—'}</td>
                      <td className="py-1.5 text-right font-mono">{it.live_owners}</td>
                      <td className="py-1.5 text-right font-mono">{it.candidates}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            ) : <p className="m-0 text-[12px] text-[var(--fg-3)]">当前没有未决或冲突段。</p>}
          </div>
          <p className="m-0 text-[10.5px] leading-relaxed text-[var(--fg-4)]">{unresolved?.note}</p>
        </div>
      </Modal>

      <p className="m-0 flex items-center gap-1.5 text-[10.5px] text-[var(--fg-4)]">
        <Film size={11} /> 生成段由投影派生：改内容会重算段身份并回写 segment_id；段上有候选时只允许幂等重投影（D02-49/50）。
      </p>
    </div>
  );
}
