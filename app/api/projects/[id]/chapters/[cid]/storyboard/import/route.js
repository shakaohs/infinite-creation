// SwotAtmk/infinite-creation · 开源地址 https://github.com/SwotAtmk/infinite-creation
import { NextResponse } from 'next/server';
import {
  Projects, Chapters, importStoryboard, importStoryboardStructured, xlsxToTable, withWriteContext, isStructuredSpec,
} from '@/lib/core/index.js';
import { activeJobOfChapter } from '@/lib/agent/index.js';

export const dynamic = 'force-dynamic';

// 导入模式（D54-R1-02）：界面打开导入框时先问这里要「能不能替换/合并且默认值是什么」。
//
// 为什么由服务端给：项目是结构化还是 legacy 只有一个来源（项目表的那个标记列，经
// `isStructuredSpec` 读取），界面不该自己再存一份、更不该拿字段名去做判断
// （D02-03 V3 D-05 的「默认值只能由服务层给」同样适用于导入参数）。
// 这样界面没有第二套项目类型状态源，也不会出现「前端以为能整章替换、后端明确拒绝」的错位。
export async function GET(_req, { params }) {
  const { id, cid } = await params;
  if (!Projects.get(id)) return NextResponse.json({ error: '项目不存在' }, { status: 404 });
  const chapter = Chapters.get(cid)
    || Chapters.list(id).find((c) => c.title === cid || c.title === decodeURIComponent(String(cid || '')));
  if (!chapter || chapter.project_id !== id) return NextResponse.json({ error: '章节不存在' }, { status: 404 });

  const structured = isStructuredSpec(id);
  return NextResponse.json({
    projectId: id,
    chapterId: chapter.id,
    structured,
    // 结构化只支持「追加 + 不合并」（D54-04）；legacy 保持历史默认（整章替换 + 合并）。
    defaults: structured
      ? { replace: false, mergeSegments: false }
      : { replace: true, mergeSegments: true },
    replaceSupported: !structured,
    mergeSegmentsSupported: !structured,
  });
}

// 分镜表批量导入：把用户手上的分镜表一次性变成本章分镜。
// 支持三种送法（都在这里归一成「表格文本」再进 importStoryboard）：
//   ① JSON { table }            —— 前端粘贴 / 已有的文本
//   ② JSON { file, fileName }   —— file 是 base64（可带 data: 前缀），xlsx/xls 走 xlsxToTable
//   ③ multipart/form-data       —— 直接上传文件（浏览器 <input type=file> 走这条最省事）
// 文本类（md / csv / tsv / json）原样进；二进制 xlsx 先解成 Markdown 表格再进。
//
// body（JSON 或 form 字段）:
//   table         string  分镜表原文（与 file 二选一）
//   file          string  文件 base64（与 table 二选一）
//   fileName      string  文件名，用来判断类型（.xlsx 走解析，.csv/.md 当文本）
//   sheet         string  xlsx 里的工作表名（不给则取行数最多的那张）
//   replace       bool    默认 true = 整章替换；false = 追加到本章末尾
//   createMissing bool    默认 true = 表里出现但库里没有的资产自动建
//   dryRun        bool    默认 false = 只解析返回预览（不落库）
//   force         bool    默认 false = 校验不过就整批拒绝
export async function POST(req, { params }) {
  const { id, cid } = await params;
  if (!Projects.get(id)) return NextResponse.json({ error: '项目不存在' }, { status: 404 });
  // cid 一般是章节 id（路由约定），但聊天里/手写脚本时常直接给章节标题（「第1章」）。
  // 两种都认：先按 id 取，取不到再按标题在本项目里找——否则用户看到的是「章节不存在」，
  // 完全看不出是自己把标题当 id 传了。
  const chapter = Chapters.get(cid)
    || Chapters.list(id).find((c) => c.title === cid || c.title === decodeURIComponent(String(cid || '')));
  if (!chapter || chapter.project_id !== id) return NextResponse.json({ error: '章节不存在' }, { status: 404 });

  const ct = String(req.headers.get('content-type') || '');
  let body = {};
  let fileBuf = null;
  let fileName = '';

  if (ct.includes('multipart/form-data')) {
    const form = await req.formData().catch(() => null);
    if (!form) return NextResponse.json({ error: '表单解析失败' }, { status: 400 });
    for (const [k, v] of form.entries()) {
      if (typeof v === 'string') body[k] = v;
      else if (v && typeof v.arrayBuffer === 'function') {
        fileName = v.name || '';
        fileBuf = Buffer.from(await v.arrayBuffer());
      }
    }
    // form 里的布尔是字符串
    body.dryRun = body.dryRun === 'true' || body.dryRun === true;
    body.replace = body.replace === 'false' ? false : true;
    body.createMissing = body.createMissing !== 'false';
    body.mergeSegments = body.mergeSegments === 'true';
    body.force = body.force === 'true';
  } else {
    body = await req.json().catch(() => ({}));
    fileName = String(body?.fileName || '');
    if (body?.file) {
      const b64 = String(body.file).replace(/^data:[^,]*,/, '');
      fileBuf = Buffer.from(b64, 'base64');
    }
  }

  // xlsx / xls 走解析；文本类直接当 table
  let table = String(body?.table || '');
  let sheetInfo = null;
  const looksXlsx = fileBuf && (
    /\.xlsx$/i.test(fileName) || (fileBuf[0] === 0x50 && fileBuf[1] === 0x4b)
  );
  const looksXlsOld = fileBuf && /\.xls$/i.test(fileName) && !looksXlsx;
  if (looksXlsOld) {
    return NextResponse.json({
      error: '老版 .xls 二进制格式不支持，请在 Excel/WPS 里「另存为 .xlsx」后重试（或导出 CSV）',
    }, { status: 400 });
  }
  if (looksXlsx) {
    try {
      const r = xlsxToTable(fileBuf, { sheet: body?.sheet });
      table = r.table;
      sheetInfo = { sheets: r.sheets, used: r.used, ...(r.sheetMissing ? { sheetMissing: r.sheetMissing } : {}) };
    } catch (e) {
      return NextResponse.json({ error: 'xlsx 解析失败：' + (e?.message || e) }, { status: 400 });
    }
  } else if (fileBuf && !table) {
    // 文本文件（csv / tsv / md / json）：按 UTF-8 读，去掉 BOM
    table = fileBuf.toString('utf8').replace(/^\uFEFF/, '');
  }

  if (!table.trim()) return NextResponse.json({ error: '缺少分镜表内容（table 或 file）' }, { status: 400 });
  if (table.length > 800_000) return NextResponse.json({ error: '分镜表过大（单次最多 800KB 文本）' }, { status: 400 });
  const dryRun = body?.dryRun === true;
  const replace = body?.replace !== false;

  // 双轨分流（D54-03）：结构化项目只走 Stage 3 导入链（story_shots + shot_assets + 投影），
  // 绝不进 legacy `Shots.create/remove`；legacy 项目保持原有路径一字不动。
  // 声明位置必须早于下面的活任务检查 —— 那条检查要按它分流（D54-R1-03）。
  const structured = isStructuredSpec(id);

  // 运行中任务保护：
  //   · replace=true（整章替换会删掉本章已渲染的分镜）—— legacy 原有口径，一字未改；
  //   · 结构化追加（D54-R1-03）：追加虽然不删镜，但会改变**本章镜头集合与镜序**，而运行中的
  //     job 可能已经读过快照/投影段。两者都会让"本次运行用的镜序"与库当前状态不一致，所以也拦。
  //     仍然只在**正式导入**时拦：dry-run 是只读预览，没有理由挡住用户查看。
  if (!dryRun) {
    const active = activeJobOfChapter(id, chapter.title);
    if (active && replace) {
      return NextResponse.json({ error: '本章正在运行任务，运行中不可整章替换分镜；请等任务结束或改选「追加导入」' }, { status: 409 });
    }
    if (active && structured) {
      return NextResponse.json({
        error: '本章正在运行任务，运行中不可追加导入（会改变本章镜头集合与镜序）；请等当前任务结束后再导入',
        code: 'CHAPTER_HAS_ACTIVE_JOB',
        job: { id: active.id, status: active.status, type: active.type, phase: active.phase || '' },
      }, { status: 409 });
    }
  }

  try {
    const run = () => (structured
      ? importStoryboardStructured(id, chapter.title, table, {
        // 不在这里替用户改成追加：结构化分支只支持追加，`replace` 为 true 时由 core 明确拒绝，
        // 让用户自己选「追加导入」——"以为替换了、其实追加了"比报错危险得多。
        replace,
        createMissing: body?.createMissing !== false,
        dryRun,
        mergeSegments: body?.mergeSegments === true,
        force: body?.force === true,
      })
      : importStoryboard(id, chapter.title, table, {
        replace,
        createMissing: body?.createMissing !== false,
        mergeSegments: body?.mergeSegments === true,
        dryRun,
        force: body?.force === true,
      }));
    const result = dryRun
      ? await run()
      : await withWriteContext('POST /api/projects/:id/chapters/:cid/storyboard/import', run);
    return NextResponse.json({ ok: true, ...result, ...(sheetInfo ? { fromFile: fileName || 'xlsx', ...sheetInfo } : {}) });
  } catch (e) {
    // 校验类错误带上逐条明细，前端可直接展示「哪一镜哪一条不合格」
    const detail = Array.isArray(e?.details) ? e.details : (e?.detail ?? null);
    const code = String(e?.code || '');
    // 409 = "状态冲突，改不动"，不是"参数写错了"：
    //   · IMPORT_DUPLICATE_SHOT_NO —— 表里镜号重复（撞章内唯一约束，需作者改表）
    //   · UNIT_SEGMENT_CANDIDATE_CONFLICT / CHAPTER_HAS_RENDER_CANDIDATES —— 投影侧候选保护
    //   · STRUCTURED_LEGACY_WRITE_FORBIDDEN —— 结构化项目不得进 legacy 写链
    if (code === 'IMPORT_DUPLICATE_SHOT_NO' || code === 'UNIT_SEGMENT_CANDIDATE_CONFLICT'
      || code === 'CHAPTER_HAS_RENDER_CANDIDATES' || code === 'STRUCTURED_LEGACY_WRITE_FORBIDDEN') {
      return NextResponse.json({ error: e?.message || '导入失败', code, detail, details: detail }, { status: 409 });
    }
    return NextResponse.json({ error: e?.message || '导入失败', ...(code ? { code } : {}), details: detail, detail }, { status: 400 });
  }
}
