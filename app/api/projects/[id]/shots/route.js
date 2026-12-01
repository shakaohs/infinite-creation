// SwotAtmk/infinite-creation · 开源地址 https://github.com/SwotAtmk/infinite-creation
import { NextResponse } from 'next/server';
import { legacyShotWrite, Shots, ShotVideos, Chapters, Projects, pickShotFields, idxTakenBy, validateShotContent, withWriteContext,
  isStructuredSpec, createStructuredShot, insertStructuredShot } from '@/lib/core/index.js';

export const dynamic = 'force-dynamic';

export async function GET(_req, { params }) {
  const { id } = await params;
  // 附带每个分镜的多候选视频列表（单选裁剪候选），前端据此渲染候选选择器
  return NextResponse.json(Shots.list(id).map((s) => ({ ...s, videos: ShotVideos.listByShot(s.id) })));
}

// 创建分镜（外部写入 API / 人工补镜）。只接受内容字段，见 lib/core/shot-write.js。
export async function POST(req, { params }) {
  const { id } = await params;
  const project = Projects.get(id);
  if (!project) return NextResponse.json({ error: '项目不存在' }, { status: 404 });
  // 时长上限按项目视频模型（h3/2.0=15s，seedance25=30s）
  const videoModel = project.video_model;
  const body = await req.json().catch(() => ({}));
  // `story` 是导演工作台直接给的 Stage 3 原生列（景别/机位/运镜/构图/光位…），
  // 不属于 legacy 分镜字段：先摘出来，别让 pickShotFields 把它当"白名单外字段"拒掉。
  const stage3 = body && typeof body.story === 'object' && body.story ? body.story : {};
  const forPick = { ...body };
  delete forPick.story;
  // `scene_uid` 同理：它是**场次身份**（地址参数），不是 legacy 分镜内容字段。
  // 不摘出来会被 pickShotFields 判成"白名单外字段"，于是"带场次建镜"整体 400。
  delete forPick.scene_uid;
  const { patch, errors } = pickShotFields(forPick, { videoModel });
  if (errors.length) return NextResponse.json({ error: errors.join('；') }, { status: 400 });

  // 分镜按「章节标题」归属（shots.chapter 存标题，与 Chapters.remove 的级联口径一致）。
  // 省略 chapter（或传空串＝未指定）时落到第一章；指定了不存在的章节直接报错，避免写出看不见的孤儿分镜。
  // 先定归属再校验内容：validateShotContent 用「即将落库的值」，否则空 chapter 会被当成非法值。
  const chapters = Chapters.list(id);
  if (!chapters.length) return NextResponse.json({ error: '项目没有章节，请先创建章节' }, { status: 400 });
  const chapter = patch.chapter || chapters[0].title;
  if (!chapters.some((c) => c.title === chapter)) {
    return NextResponse.json({ error: '章节不存在：' + chapter }, { status: 400 });
  }
  patch.chapter = chapter;

  // 新建：按「即将落库的值」做跨字段校验（台词速度 / 说话人数），默认时长与 Shots.create 一致
  const contentErrors = validateShotContent(patch, {}, { videoModel });
  if (contentErrors.length) return NextResponse.json({ error: contentErrors.join('；') }, { status: 400 });

  // idx 是章内唯一键：显式给 idx 时也不能与本章已有分镜撞号（撞号会让成片顺序不确定）
  if (patch.idx !== undefined) {
    const dup = idxTakenBy(Shots.list(id), chapter, patch.idx);
    if (dup) return NextResponse.json({ error: 'idx ' + patch.idx + ' 已被本章分镜占用——同一章内镜号必须唯一；省略 idx 可自动接在章内最大镜号之后' }, { status: 400 });
  }

  // 「在这一镜之前插入」：insert_at 是地址参数、不是分镜内容字段，所以走 query 而不进 body 白名单。
  // 插入会把该章 idx >= insert_at 的镜头整体后移一位（见 Shots.insertAt），避免撞号。
  const insertAtRaw = new URL(req.url).searchParams.get('insert_at');
  const insertAt = insertAtRaw == null || insertAtRaw === '' ? null : Math.trunc(Number(insertAtRaw));
  if (insertAt != null) {
    if (!Number.isFinite(insertAt) || insertAt < 1) {
      return NextResponse.json({ error: 'insert_at 必须是不小于 1 的整数' }, { status: 400 });
    }
    if (patch.idx !== undefined) {
      return NextResponse.json({ error: 'insert_at 与 idx 不能同时指定（插入位置由 insert_at 决定）' }, { status: 400 });
    }
  }

  // ── C-06 复合入口（D02-40 §4.6）：结构化项目三步同事务 ────────────────────
  // ① 写 story_shots（A 组内容） ② projectRenderUnits 建段 + 回写 segment_id ③ ShotParams 写段级参数
  // 任一步失败整体回滚：不允许「镜建了段没建」的中间态，也不允许留下无归属的段。
  //
  // insert_at（人工「在此插入分镜」）：结构化项目不再拒绝，而是走 Stage 3 插入语义 ——
  // 追加落库 → 按权威序挪到锚点之前 → 两阶段重编 shot_no/global_no → 重投影 → 写段级参数，
  // 全程同一个 txProject（见 core 的 insertStructuredShot）。legacy 项目仍是 Shots.insertAt。
  if (isStructuredSpec(id)) {
    const chRow = Chapters.list(id).find((c) => c.title === chapter);
    const common = {
      projectId: id, chapterId: chRow.id, chapterTitle: chRow.title,
      sceneKey: String(patch.scene_name || '').trim() || 'default',
      sceneUid: String(body.scene_uid || ''), patch,
      // 导演工作台创建时直接带的 Stage 3 原生列（景别/机位/运镜/构图/光位/动作时间…）
      extra: stage3,
    };
    return withWriteContext('POST /api/projects/:id/shots (structured)', async () => {
      try {
        // 三步同事务在 core 里（createStructuredShot / insertStructuredShot），路由只做参数与错误码映射
        const out = insertAt != null
          ? insertStructuredShot({ ...common, insertAt })
          : createStructuredShot(common);
        return NextResponse.json({
          shot: Shots.get(out.segment_id), story_shot_id: out.story_shot_id, segment_id: out.segment_id,
          ...(insertAt != null ? { inserted_at: out.inserted_at } : {}),
        });
      } catch (e) {
        return NextResponse.json({ error: e.message, code: e.code || (insertAt != null ? 'HTTP_SHOT_INSERT_FAILED' : 'HTTP_SHOT_CREATE_FAILED') }, { status: 400 });
      }
    });
  }

  return withWriteContext('POST /api/projects/:id/shots', async () => {
    const s = legacyShotWrite('POST /shots',
      () => (insertAt != null ? Shots.insertAt(id, chapter, insertAt, patch) : Shots.create(id, patch)));
    return NextResponse.json(s);
  });
}
