import fs from 'node:fs';
import path from 'node:path';
import { loadConfig, Chapters, Jobs, Assets, ReferenceImages, projectDir, resolveProjectPath, imageToDataUrl, buildVisionContentBlocks, openaiCompatBaseUrl } from '../core/index.js';
import { AGENT_WATCHDOG, watchdogStep, watchdogStallCheck, filterReferenceImages } from '../shared/index.js';
import { query, tool, createSdkMcpServer } from '../../vendor/openclaude/dist/sdk.mjs';
import { TOOL_DEFINITIONS, createToolRuntime, runTool, visionEnabled, targetChapterIdSet, IMAGE_ASSET_CATEGORIES } from './tools.js';
import { buildSystemPrompt, buildTaskPrompt, buildOpuscarSystemPrompt, buildOpuscarTaskPrompt, buildNovelSystemPrompt, buildNovelTaskPrompt } from './agent-loop.js';
import { acquireAgentSlot, agentConcurrency, agentQueueTimeoutMs } from './agent-gate.js';
import { openLedger, measureRequestParts } from './context-ledger.js';

// 工具 → 人类可读的当前步骤（用于任务/活动面板显示“正在执行哪个工具”）
const TOOL_LABELS = {
  get_project: '读取项目', list_assets: '读取资产', list_chapters: '读取章节', list_shots: '读取分镜',
  create_asset: '创建资产', update_asset: '更新资产', set_storyboard: '写入分镜', set_scene_state: '写入场次基线',
  update_shot: '更新分镜提示词', save_context: '保存上下文',
  skill: '加载技能', skill_reference: '读取技能参考',
  view_asset: '查看参考图', view_shot_references: '查看分镜参考', view_project_references: '查看项目参考',
  generate_asset_image: '生成资产图', edit_asset_image: '编辑资产图',
  generate_assets_batch: '批量生成资产', design_voice: '设计音色',
  change_outfit: '生成服装', design_outfits: '设计服装', change_age: '生成年龄变体', design_ages: '设计年龄变体',
  generate_shot_video: '生成分镜视频', regenerate_shot: '重新生成分镜',
  generate_chapter_videos: '批量生成分镜视频', assemble_video: '合成成片',
  set_chapter_music: '写背景音乐描述', generate_music: '生成背景音乐', apply_chapter_music: '应用背景音乐',
  generate_music_asset: '生成音乐素材', generate_asset_from_reference: '参考图生成素材',
  list_workflows: '读取工作流', register_voice: '登记音色', report: '汇报进度',
  novel_init: '初始化小说', novel_write_file: '写小说文件', novel_read_file: '读小说文件',
  novel_list_files: '列小说文件', novel_save_characters: '保存角色', novel_get_characters: '读取角色',
  novel_list_chapters: '列出章节', novel_save_chapter: '写章节正文',
  novel_save_volumes: '保存分卷', novel_get_volumes: '读取分卷',
};

// 禁用 openclaude 自带的全部「运行时」工具（执行命令/读写文件/子代理/联网/定时/协作/监控等），
// 强制走本工程经 MCP 注册的领域工具。
//
// 名字按 openclaude 真实注册名逐一核对（vendor/openclaude/src/tools/*）：Windows 上的 shell
// 工具是 PowerShell 而不是 Bash，子代理工具是 Agent 而不是 Task，Monitor 就是「跑任意 shell
// 命令 + 轮询输出」——漏一个就等于把命令执行能力交给模型（曾发生：模型用未禁用的 Monitor 起了
// 一个后台 shell 任务去拉服务，任务 id 前缀 'b' 即 local_bash）。
//
// 注意：disallowedTools 只在「建工具池」时静态过滤一次（bypassPermissions 下运行时不再校验，
// 见 vendor/.../entrypoints/sdk/permissions.ts）。因此它只是第一道，真正的运行时闸门是下面的
// canUseTool 白名单（DOMAIN_TOOLS / isAllowedTool）。
const DISALLOWED_TOOLS = [
  // 执行命令 / 读写文件 / 代码
  'Bash', 'PowerShell', 'REPL', 'Read', 'Write', 'Edit', 'NotebookEdit',
  'Glob', 'Grep', 'RepoMap', 'snip', 'LSP', 'ctx_inspect',
  // 子代理 / 任务 / 协作
  'Agent', 'Task', 'TaskOutput', 'TaskStop', 'TaskCreate', 'TaskGet', 'TaskList', 'TaskUpdate',
  'TeamCreate', 'TeamDelete', 'SendMessage', 'SendUserMessage', 'SendUserFile', 'Sleep',
  // 联网 / 浏览器
  'WebFetch', 'WebSearch',
  // 定时 / 模式 / 工作树
  'CronCreate', 'CronDelete', 'CronList',
  'EnterPlanMode', 'EnterWorktree', 'ExitPlanMode', 'ExitWorktree',
  // 后台 shell 任务 / 终端 / 工作流 / 监控（Monitor = 任意 shell 命令 + 输出轮询）
  'Monitor', 'TerminalCapture', 'RemoteTrigger', 'WorkflowTool',
  // 提权 / 审批 / 杂项
  'AskUserQuestion', 'Brief', 'TodoWrite', 'OverflowTest', 'ReviewArtifact',
  'VerifyPlanExecution', 'StructuredOutput', 'ListMcpResourcesTool',
  // 原生 Skill/DiscoverSkills：它们找不到本工程 skills/ 目录，会静默回退到内嵌摘要，
  // 强制 Agent 走本工程的 skill 工具（loadSkillWithResources 真正加载 skills/ 全文）。
  'Skill', 'DiscoverSkills',
];

// 运行时白名单：只放行本工程经 MCP 注册的领域工具（TOOL_DEFINITIONS 的名字）。
// SDK 对每一次工具调用都会调用 canUseTool（createDefaultCanUseTool 注释：SDK 消费者必须显式
// 提供权限回调，工具才会执行），所以这里是最后一道、也是唯一不依赖「工具名清单写全」的闸门：
// 无论 DISALLOWED_TOOLS 漏了什么、子代理/插件又带进来什么，不在这份白名单里就拒绝执行。
// ToolSearch 单独放行：本工程 30+ 个 MCP 工具会被延迟注册，模型要靠它按名字选出来。
const DOMAIN_TOOLS = new Set(TOOL_DEFINITIONS.map((t) => t.function.name));
function isAllowedTool(toolName) {
  if (toolName === 'ToolSearch') return true;
  if (DOMAIN_TOOLS.has(toolName)) return true;
  // MCP 工具在非 skip-prefix 模式下可能带 mcp__<server>__ 前缀
  const i = toolName.lastIndexOf('__');
  if (i > 0 && toolName.startsWith('mcp__')) return DOMAIN_TOOLS.has(toolName.slice(i + 2));
  return false;
}

// =============================================================================
// openclaude（@gitlawb/openclaude）作为 Agent 运行时：用 SDK 的 query() 在进程内驱动
// 小说→视频流水线。工具经 MCP「sdk」类型内嵌注册，处理器直接调用本工程的 runTool
// （ComfyUI + 数据库），无需 HTTP 往返。
// =============================================================================

// 从本工程 config.json 的 llm 配置映射为 openclaude 的 OpenAI 兼容 provider 环境变量
function providerEnv(cfg) {
  // 兜底：openclaude SDK 内部某些分支（例如续跑/压缩消息时重新 init client）
  // 会在路由未明确走 OpenAI shim 时 fallback 到 Anthropic 原生构造函数，
  // 然后在 getAnthropicApiKeyWithSource 里 throw。为了让这些意外分支也能工作，
  // 给 ANTHROPIC_API_KEY 塞一个占位值——只要 CLAUDE_CODE_USE_OPENAI=1 生效就会走 OpenAI，
  // 这个占位值永远不会被真正用来发请求。
  const env = {
    CLAUDE_CODE_USE_OPENAI: '1',
    // 告诉 SDK：推理路由由宿主（本工程）决定，settings.json 里的 provider env 不得覆盖。
    // 这样下面把 env 一次性写进 process.env 后，init() 不会再把 OpenAI shim 顶掉。
    CLAUDE_CODE_PROVIDER_MANAGED_BY_HOST: '1',
    OPENAI_API_KEY: cfg.llm?.apiKey || '',
    ANTHROPIC_API_KEY: 'openai-shim-placeholder',
    // 必须走 openaiCompatBaseUrl 归一化（与 llmEndpoint / 预检同一套 /v1 规则）：
    // openclaude 的 OpenAI SDK 只会在 base 后拼 '/chat/completions'，不做 /v1 补全。
    OPENAI_BASE_URL: openaiCompatBaseUrl(cfg.llm?.baseUrl || 'https://api.openai.com/v1'),
    OPENAI_MODEL: cfg.llm?.model || 'deepseek-v4-flash-vision-exp',
    // 全自动「小说→视频」流水线会产生大量工具调用（几百条消息），
    // openclaude 默认 active-message 阈值仅 200 / 硬上限 1000，太小会提前触发
    // "over the active-message safety limit" 停跑。这里放宽到 1500 / 4000 留足余量，
    // token 侧的自动压缩仍按原阈值工作，不会失控。
    OPENCLAUDE_MAX_ACTIVE_MESSAGES: '1500',
    OPENCLAUDE_MAX_ACTIVE_MESSAGES_HARD_CAP: '4000',
    // D02-64 P0：把 usage 打到 stderr（一行 JSON，tag=openclaude.tokenUsage）。
    // 这是 SDK 自己的日志通道，与账本（context-ledger）互为交叉校验。
    OPENCLAUDE_LOG_TOKEN_USAGE: '1',
  };
  // D02-64 P0：禁止自动压缩。
  // 自动压缩会在模型不知情的情况下改写上下文（= 静默截断），与 D02-63「质量不可牺牲」冲突；
  // 本轮要求"不启用自动上下文裁剪或自动压缩"，超窗宁可硬失败让人看见，也不要悄悄缩水。
  // 回退方式：config.json → agent.disableAutoCompact=false。
  if (cfg.agent?.disableAutoCompact !== false) {
    env.DISABLE_AUTO_COMPACT = '1';
    env.DISABLE_COMPACT = '1';
  }
  return env;
}

// 把 provider 配置写入进程环境，但**不要**再作为 query({env}) 传入。
// SDK 只要收到 env overrides，就会在 query.ts 里 acquireEnvMutex() 并持有到整个 query 结束，
// 同一进程内的第二个 agent 会一直卡在「读取项目」（20 分钟后被看门狗误杀）。
// 本工程的 LLM 配置是全局一份，写一次 process.env 即可让多个 query 真正并行。
function applyProviderEnv(cfg) {
  const env = providerEnv(cfg);
  for (const key of Object.keys(env)) process.env[key] = env[key];
  return env;
}

// 每个 job 一份详细日志文件：data/projects/<id>/logs/<jobId>.log
// 记录 Agent 的每一步工具调用/结果、技能加载、进度、最终结果，供排查与回看。
function createAgentLog(projectId, jobId) {
  const dir = path.join(projectDir(projectId), 'logs');
  try { fs.mkdirSync(dir, { recursive: true }); } catch {}
  const file = path.join(dir, jobId + '.log');
  const append = (line) => {
    const t = new Date().toISOString();
    try { fs.appendFileSync(file, '[' + t + '] ' + line + String.fromCharCode(10)); } catch {}
  };
  return { file, append };
}

// 把 TOOL_DEFINITIONS（OpenAI function-calling 格式）转成 openclaude 的 MCP 工具定义。
// 「无限・秩影」模式只暴露这些工具（opuscar 代码渲染工具 + 少量只读领域工具），
// 不暴露 ComfyUI 领域工具，从而不影响既有 ComfyUI 工作流。
const OPUSCAR_TOOL_NAMES = new Set([
  'skill', 'skill_reference', 'get_project', 'list_assets', 'view_asset', 'report',
  'opuscar_init', 'opuscar_shell', 'opuscar_write_file', 'opuscar_read_file', 'opuscar_save_film',
]);

const NOVEL_TOOL_NAMES = new Set([
  'skill', 'skill_reference', 'get_project', 'report',
  'novel_init', 'novel_write_file', 'novel_read_file', 'novel_list_files', 'novel_save_characters', 'novel_get_characters',
  'novel_list_chapters', 'novel_save_chapter', 'novel_save_volumes', 'novel_get_volumes',
  'novel_get_memory', 'novel_save_memory',
]);

// 剧本抽取阶段的工具池（D02-06 §4.8.4 L1「看不到」）。
// 这一阶段只干三件事：读项目/章节正文、写剧本正文与资产、建场次空间基线。
// **不含**任何分镜写入工具（story_shots 归分镜创作），也不含渲染工具。
export const SCRIPT_TOOL_NAMES = new Set([
  'skill', 'skill_reference', 'get_project', 'list_chapters', 'get_chapter', 'set_chapter_script',
  'list_assets', 'view_asset', 'create_asset', 'update_asset', 'report',
  'set_scene_state',
]);

// 只允许出现在 script 池里的工具。默认池（分镜创作）是 `TOOL_DEFINITIONS` 全量，
// 所以必须在这里显式排除 —— 否则「模型看不到」这层防线等于不存在。
export const SCRIPT_ONLY_TOOLS = new Set(['set_scene_state']);

// 每个工具绑定当前 projectId，处理器直接调用本工程 runTool（复用全部现有逻辑）。
// 子任务工具池的唯一选择逻辑（D02-64 P0 抽出）：buildMcpTools 与上下文账本必须用**同一份** defs，
// 否则"账本里记的工具定义长度"和"实际发给模型的工具"会各算一套，数据从源头就不可信。
export function selectToolDefs({ toolSet, allowedTools } = {}) {
  // 子任务模式：白名单**就是**工具池（不是先给全量再过滤）——否则剧本专用工具会漏给别的任务。
  if (Array.isArray(allowedTools)) return TOOL_DEFINITIONS.filter((t) => allowedTools.includes(t.function.name));
  if (toolSet === 'script') return TOOL_DEFINITIONS.filter((t) => SCRIPT_TOOL_NAMES.has(t.function.name));
  if (toolSet === 'opuscar') return TOOL_DEFINITIONS.filter((t) => OPUSCAR_TOOL_NAMES.has(t.function.name));
  if (toolSet === 'novel') return TOOL_DEFINITIONS.filter((t) => NOVEL_TOOL_NAMES.has(t.function.name));
  // 缺省 = 分镜创作池：全量但**排除**剧本抽取专用工具（set_scene_state 严禁出现在这里）
  return TOOL_DEFINITIONS.filter((t) => !SCRIPT_ONLY_TOOLS.has(t.function.name));
}

export function buildMcpTools({ projectId, jobId, chapter, report, logAppend, isAborted, renderDisabled, toolSet, assetId, allowedTools, injectedRefs, taskType, sessionId, taskId, controllerSkill, taskInputHash, gatePause, telemetry }) {
  const defs = selectToolDefs({ toolSet, allowedTools });
  // 【关键 · 2026-11-23】工具运行时必须在本次 job 内复用同一个 ctx。
  // ctx.loadedRefs 记录「本会话已读过哪些 skill reference」，是 set_storyboard 硬门禁（G0 锁档 + 必读规则）的依据；
  // 原实现每次工具调用都 createToolRuntime 新建 → loadedRefs 每次都是空 Set →
  // 模型读完 8 个必读再写分镜仍被判「缺 8 个必读」，陷入"补读→又被拒"的死循环（18:25 实测）。
  let sharedCtx = null;
  const getCtx = () => {
    if (!sharedCtx) sharedCtx = createToolRuntime({ projectId, jobId, chapter, onProgress: report, isAborted, renderDisabled, assetId, toolSet,
      injectedRefs, sessionId, taskType, taskId, controllerSkill, taskInputHash });
    return sharedCtx;
  };
  return defs.map((t) => {
    const { name, description, parameters } = t.function;
    return tool(name, description, parameters, async (args) => {
      // 把“当前正在调用哪个工具”写进 job.phase/detail：两个章节并行时，活动面板能看出各自跑到哪一步。
      if (name !== 'report') {
        let detail = '';
        try { detail = JSON.stringify(args || {}).slice(0, 160); } catch { /* 忽略 */ }
        report({ phase: TOOL_LABELS[name] || name, detail });
      }
      // renderDisabled 必须一路带到工具运行时：runTool 的渲染硬拦靠的是 ctx.renderDisabled，
      // 早期遗漏导致「只跑 LLM 文本」的批次（如 regenerate?mode=full）照样能提交 ComfyUI 渲染。
      const ctx = getCtx();
      try {
        // 第二道（注册层已过滤，这里再拦一次）：防止将来有人把 defs 改回全量。
        if (Array.isArray(allowedTools) && !allowedTools.includes(name)) {
          throw new Error('本子任务不允许调用工具 ' + name + '（由服务端工具白名单拒绝）');
        }
        const result = await runTool(ctx, name, args || {});
        // 结构化结果（{ text, images }）→ 文本块 + 图片块（MCP image 格式，openclaude 自动缩放并转 image_url）
        if (result && typeof result === 'object' && !Array.isArray(result) && Array.isArray(result.images) && result.images.length) {
          const text = typeof result.text === 'string' ? result.text : JSON.stringify(result);
          const short = text.length > 500 ? text.slice(0, 500) + '…' : text;
          logAppend('[工具结果] ' + name + ': ' + short + ' [图片] ' + result.images.length + ' 张');
          if (telemetry) telemetry.toolResult({ tool: name, text });
          const content = [{ type: 'text', text }];
          for (const img of result.images) {
            if (img && img.data && img.mimeType) content.push({ type: 'image', data: img.data, mimeType: img.mimeType });
          }
          return { content };
        }
        const text = typeof result === 'string' ? result : JSON.stringify(result);
        const short = text.length > 500 ? text.slice(0, 500) + '…' : text;
        logAppend('[工具结果] ' + name + ': ' + short);
        if (name === 'skill' && args && args.name) logAppend('[技能] 已加载技能：' + args.name);
        if (telemetry) telemetry.toolResult({ tool: name, text });
        return { content: [{ type: 'text', text }] };
      } catch (e) {
        // Gate 不是错误，是"暂停等用户"。这里不能把它变成普通工具错误（那样模型会继续写数据）。
        // 做法：记下信号 → 中断当前 query → 让 for-await 循环把信号抛给编排器。
        if (e && e.code === 'AGENT_GATE_PAUSE') {
          if (gatePause) gatePause.signal = e;
          logAppend('[Gate] 流水线暂停：' + (e.gate ? e.gate.kind + ' · ' + e.gate.reason : e.message));
          try { if (gatePause && gatePause.interrupt) gatePause.interrupt(); } catch { /* 中断失败以信号为准 */ }
          return {
            content: [{ type: 'text', text: '已提交 Gate（' + (e.gate ? e.gate.status : 'paused') + '）。流水线将在本条消息后暂停，请立即停止调用工具，不要再写任何数据。' }],
          };
        }
        const msg = e && e.message ? e.message : String(e);
        logAppend('[工具错误] ' + name + ': ' + msg);
        return { content: [{ type: 'text', text: '工具执行错误：' + msg }], isError: true };
      }
    });
  });
}

// 读取两类「用户上传的图」并转为视觉图片块（≤2.5MB/张），随首条消息一并喂给 Agent：
// ① mode=reference（参考生成新素材）：作为图生图(i2i)参考输入，据此派生新素材；
// ② source=uploaded 且有 image_path（导入素材库）：分析后绑定到合适分镜。
const REFERENCE_INSTRUCTION = `

【参考生成新素材（图生图）】用户本次上传了参考图片素材（已随本条消息附带图片，并给出 reference_id）。请先用视觉能力逐张分析这些参考图的内容、画面风格、角色/场景/道具等元素。当故事情节需要生成与某张参考图相关的素材时，用 generate_asset_from_reference(reference_id=该图id, category, name, prompt, description) 以该参考图为图生图(i2i)输入，派生一张风格/设定一致的新图，并把它作为素材放进合适分镜（set_storyboard 按名字引用）。没有对应参考图的、纯按文字描述的新素材才走 generate_assets_batch 文生图。参考图本身不要直接当成品，而是作为图生图输入派生新图。`;

const IMPORT_INSTRUCTION = `

【导入素材库（分析后绑定分镜）】用户本次还上传了「导入素材库」的图（已随本条消息附带图片，并给出 asset_id 与分类）。请先用视觉能力逐张分析每张图适合出现在哪个分镜：人物→characters、场景/环境→scenes、道具/物品→props，然后在拆分镜写 set_storyboard 时按名字把它们绑定到合适分镜，禁止忽略或为同一主体重复生成同义资产。对 category=other 的导入素材，先分析后归入合适分类或作为风格/元素参考使用。`;

function buildUploadedBlocks(ctx) {
  const refs = filterReferenceImages(ReferenceImages.list(ctx.projectId, { mode: 'reference' }), targetChapterIdSet(ctx));
  const imported = Assets.list(ctx.projectId).filter((a) => (a.source || '') === 'uploaded' && a.image_path && IMAGE_ASSET_CATEGORIES.includes(a.category));

  const images = [];
  const refLines = [];
  const importLines = [];
  let ri = 0;
  for (const r of refs) {
    const abs = resolveProjectPath(ctx.projectId, r.image_path);
    const img = imageToDataUrl(abs, { maxBytes: 2.5 * 1024 * 1024 });
    if (!img) continue;
    ri += 1;
    images.push(img);
    const parts = ['参考图' + ri + '（reference_id=' + r.id + '）：' + (r.name || '未命名')];
    if (r.description) parts.push('用途/剧情定位：' + r.description);
    refLines.push(parts.join('；'));
  }
  let ii = 0;
  for (const a of imported) {
    const abs = resolveProjectPath(ctx.projectId, a.image_path);
    const img = imageToDataUrl(abs, { maxBytes: 2.5 * 1024 * 1024 });
    if (!img) continue;
    ii += 1;
    images.push(img);
    const parts = ['导入素材' + ii + '（asset_id=' + a.id + '，分类=' + a.category + '）：' + (a.name || '未命名')];
    if (a.description) parts.push('用途/剧情定位：' + a.description);
    importLines.push(parts.join('；'));
  }
  return { refs, imported, images, refText: refLines.join('\n'), importText: importLines.join('\n') };
}

// ================= 剧本抽取阶段（toolSet='script'，D02-06 §4.8.4 PS-C） =================
// 这一阶段的产物只有 scene_states 与（必要时的）assets。它是分镜创作的**前置**，
// 所以提示词的每一句都在压两件事：不许写镜、不许编造几何。
function buildScriptExtractionSystemPrompt({ ctx }) {
  const p = ctx.project || {};
  return [
    '你是「剧本抽取」阶段的助手，负责在分镜创作之前把一章正文里的**场次实例**辨认出来，并为其建立空间基线。',
    '本阶段只允许写两类数据：scene_states（经 set_scene_state）与 assets（经 create_asset / update_asset）。',
    '',
    '铁律（违反即视为错误输出）：',
    '1. **不写镜**：本阶段不产出任何分镜，也没有分镜工具。哪怕正文里有"第1镜/镜头"字样，也只当作正文，不要落成镜。',
    '2. **不编造几何**：确认"这场戏存在"就足以建行。坐标系（basis/active_area）、轴线（axis_line）、固定物位置（zone）只要不确定就留空——留空是可接受的正确结果，估一个数是严重错误（下游会按你编的尺寸算米数）。',
    '3. **不得从画面左右反推物理左右**：正文没写清谁在门左边、谁在窗右边时，axis_lock 只保存能确定的字段。',
    '4. **scene_key 项目内唯一**，建议形如 S02_病房 / S03_天台；同一场戏不要重复建，重写会 state_rev +1。',
    '5. **先有资产再引用**：scene_id 必须指向本项目 category=scene 的资产；只在对话里被提到的空间（虚拟场次）scene_id 留空即可。',
    '6. fixtures[].zone 必须是 4 个 0..1 的数字且 x1<x2、y1<y2；三个数、超界、反向都会被拒。',
    '',
    '工作顺序：读章节（get_chapter / list_chapters）→ 判断有几场戏 → 需要时补建资产（create_asset）→ 一次调用 set_scene_state 提交本章全部场次（chapter + scenes[]）。',
    '完成后用 report 汇总：本章识别到几个场次、哪些场次的几何不完整（缺什么），不要用"已完成"糊过去。',
    '',
    `当前项目：${p.name || ''}（id=${ctx.projectId}）`,
  ].join('\n');
}

function buildScriptExtractionPrompt(ctx) {
  const chapters = Chapters.list(ctx.projectId);
  const lines = [];
  lines.push('任务：为本章建立场次空间基线（set_scene_state）。');
  const target = String(ctx.chapter || '').trim();
  if (target) lines.push('本草：' + target);
  else lines.push('本草：未指定（先用 list_chapters 看章节，再挑一章处理）');
  lines.push('');
  lines.push('本项目章节：');
  if (!chapters.length) lines.push('- （无章节）');
  for (const c of chapters) {
    const words = String(c.script || c.novel || '').length;
    lines.push(`- ${c.title}（id=${c.id}，正文 ${words} 字${String(c.script || '').trim() ? '，已有剧本' : ''}）`);
  }
  lines.push('');
  lines.push('步骤：');
  lines.push('1. get_chapter 读本章正文（剧本优先，没有剧本时用小说原文判断场次）。');
  lines.push('2. 列出本章出现的场次：地点 + 时间（日/夜）能区分就是两个场次实例；同一地点不同时间按 §2.1 可共用同一 scene_id，但 scene_key 各自独立、axis_lock 各自独立。');
  lines.push('3. 只写正文能确定的几何；不确定的字段整块省略。');
  lines.push('4. 一次 set_scene_state 提交本章全部场次。');
  lines.push('5. report 汇总：场次数、每个场次缺哪些几何（缺就是缺，别补）。');
  return lines.join('\n');
}

// 运行一次 openclaude Agent，流式产出进度，返回最终结果文本。
// renderDisabled=true 表示本批只跑 LLM 文本（ComfyUI 未启动），渲染工具会被 runTool 拦掉。
export async function runOpenClaudeAgent(opts) {
  const { projectId, chapter, jobId, onProgress, isAborted, renderDisabled, toolSet } = opts;
  // ── 子任务模式（D02-59-R1）──────────────────────────────────────────
  // 传了 taskType 就是「一个独立子任务」：用编排器给的 system prompt 与输入快照，
  // 工具只给白名单，服务端注入的规则进 ctx.injectedRefs。**每次调用都是新会话**，
  // 不接上一任务的 messages/tool_result（本函数本来就不持有跨调用上下文）。
  const taskRun = !!opts.taskType;
  const cfg = loadConfig();
  const scriptMode = !taskRun && toolSet === 'script';
  const ctxToolSet = taskRun ? (opts.taskType === 'scene_state' ? 'script' : '') : toolSet;
  const injectedRefs = taskRun && opts.skillBundle && Array.isArray(opts.skillBundle.injected) ? opts.skillBundle.injected : undefined;
  // Gate 暂停信号：对象在 query 建立前后共享，interrupt 由下面回填（工具回调里无法直接拿到 q）
  const gatePause = { signal: null, interrupt: null };
  const taskInputHash = taskRun ? String(opts.taskInputHash || '') : '';
  const ctx = createToolRuntime({ projectId, jobId, chapter, onProgress, isAborted, renderDisabled, toolSet: ctxToolSet,
    injectedRefs, sessionId: opts.sessionId, taskType: opts.taskType,
    taskId: opts.taskId, controllerSkill: opts.skillBundle?.controllerSkill || '', taskInputHash });
  const systemPrompt = taskRun ? String(opts.systemPrompt || '')
    : (scriptMode ? buildScriptExtractionSystemPrompt({ ctx }) : buildSystemPrompt({ ctx }));
  const basePrompt = taskRun ? String(opts.taskInput || '')
    : (scriptMode ? buildScriptExtractionPrompt(ctx) : buildTaskPrompt(ctx));

  // 详细日志：每个 job 一份文件，并回写 jobs.log_path 供前端读取
  const log = createAgentLog(projectId, jobId);
  const logAppend = log.append;
  try { Jobs.update(jobId, { logPath: log.file }); } catch {}
  // report：既写日志，也上报进度（Web 界面）
  const report = (patch) => {
    logAppend('[进度]' + (patch.phase ? ' [' + patch.phase + ']' : '') + (patch.detail ? ' ' + patch.detail : ''));
    if (onProgress) onProgress(patch);
  };

  logAppend('==== 任务开始 ====');
  logAppend('project=' + projectId + ' chapter=' + (chapter || '全部') + ' model=' + (cfg.llm?.model || ''));

  // ── D02-64 P0 上下文账本：只观测，不改变任何注入内容与工具 ──────────────
  // 在开账前把"这次请求由什么组成"量出来：规则正文（skillText，由编排器给）、
  // system 其余部分、工具定义、user 输入（含任务快照）。真实 token 由 provider 后报。
  const toolDefs = selectToolDefs({ toolSet: ctxToolSet, allowedTools: Array.isArray(toolSet) ? toolSet : null });
  const ledger = openLedger({
    projectId, jobId,
    sessionId: opts.sessionId || ('legacy:' + jobId),
    taskType: opts.taskType || '',
    taskId: opts.taskId || '',
    granularity: 'query',
    request: measureRequestParts({
      systemPrompt,
      skillText: opts.skillText || '',
      userInput: basePrompt,
      snapshot: opts.taskSnapshot ?? null,
      toolSchema: JSON.stringify(toolDefs),
    }),
    runtime: {
      runtime: 'openclaude',
      taskRun,
      model: cfg.llm?.model || '',
      toolCount: toolDefs.length,
      injectedFileCount: Array.isArray(injectedRefs) ? injectedRefs.length : 0,
      autoCompactDisabled: cfg.agent?.disableAutoCompact !== false,
      partialMessages: true,
    },
  });
  logAppend('[账本] ' + ledger.file);
  const telemetry = { toolResult: (r) => ledger.toolResult(r) };

  const tools = buildMcpTools({ projectId, jobId, chapter, report, logAppend, isAborted, renderDisabled, toolSet: ctxToolSet,
    allowedTools: Array.isArray(toolSet) ? toolSet : null, injectedRefs, taskType: opts.taskType, sessionId: opts.sessionId,
    taskId: opts.taskId, controllerSkill: opts.skillBundle?.controllerSkill || '', taskInputHash, gatePause, telemetry });

  // 只写进程环境，不再把 env 传给 query()：否则 SDK 的进程级 env mutex 会把
  // 同一进程里的多个 agent 串行化（第二个一直停在「读取项目」）。
  const env = applyProviderEnv(cfg);

  // 进程级 Agent 槽位：多个章节并行时限制真正同时运行的 Agent 数，
  // 超出的任务停在「等待 Agent 槽位」，不会触发模型停滞看门狗。
  let releaseSlot = null;
  try {
    releaseSlot = await acquireAgentSlot({
      limit: agentConcurrency(cfg),
      waitMaxMs: agentQueueTimeoutMs(cfg),
      isAborted,
      onWait: ({ active, waiting, limit }) => report({
        phase: '等待 Agent 槽位',
        detail: '当前 ' + active + '/' + limit + ' 个会话运行中，前面还有 ' + Math.max(0, waiting - 1) + ' 个任务等待',
      }),
    });
    // 拿到槽位后才进入真正的模型读取阶段。
    report({ phase: '读取项目', detail: '加载技能与项目上下文' });

    // 参考图读取也放在拿到槽位之后：排队中的任务不提前占内存。
    let prompt = basePrompt;
    if (visionEnabled(ctx)) {
      const { refs, imported, images, refText, importText } = buildUploadedBlocks(ctx);
      if (images.length) {
        let text = basePrompt;
        if (refs.length && refText) text += REFERENCE_INSTRUCTION + '\n\n【参考图用途/剧情定位】\n' + refText;
        if (imported.length && importText) text += IMPORT_INSTRUCTION + '\n\n【导入素材清单】\n' + importText;
        prompt = [{ message: { role: 'user', content: buildVisionContentBlocks(text, images) } }];
      }
    }

    const q = query({
    prompt,
    options: {
      cwd: process.cwd(),
      model: env.OPENAI_MODEL,
      // fullAccess（而不是 bypassPermissions）：SDK 只在 fullAccess 下会先跑 hasPermissionsToUseTool
      // 校验 deny 规则（entrypoints/sdk/permissions.ts），bypassPermissions 会把 deny 规则彻底跳过。
      permissionMode: 'fullAccess',
      allowDangerouslySkipPermissions: true,
      disallowedTools: DISALLOWED_TOOLS,
      // D02-64 P0：必须开流式增量。
      // 原因（真实探测得出）：`assistant.message.usage` 在 OpenAI shim 下**恒为 0**，
      // 唯一能拿到"每次 API 调用"真实用量的是 `stream_event.message_delta.usage`。
      // 关掉它就只能拿到 result 的整次累计，无法按调用记账。
      includePartialMessages: true,
      canUseTool: async (toolName) => {
        // 白名单闸门：只放行本工程领域工具（含 ToolSearch），其余一律拒绝。
        // 全自动流水线本来也不允许向用户提问 —— AskUserQuestion 不在白名单内，自然被拒。
        if (!isAllowedTool(toolName)) {
          return { behavior: 'deny', message: '本工程只允许领域工具，禁止执行命令/读写文件/联网等运行时工具：' + toolName };
        }
        return { behavior: 'allow' };
      },
      systemPrompt: { type: 'custom', content: systemPrompt },
      mcpServers: { infinite_creation: createSdkMcpServer({ type: 'sdk', name: 'infinite_creation', tools }) },
    },
  });
    // 回填中断句柄：request_gate 一线程内即生效，不必等模型自己决定停下
    gatePause.interrupt = () => { try { q.interrupt(); } catch { /* 已结束 */ } };

  let lastText = '';
  // 看门狗：防「模型输出被截断/上游停滞后任务永远 running、界面一直显示停止按钮」。
  // - 消息驱动的 watchdogStep：每条消息到达时判停滞/截断熔断（截断熔断依赖消息内容，必须在此）；
  // - 定时器 watchdogStallCheck：for await 阻塞等待上游消息不产出时，停滞判定也要能触发
  //   （工具执行窗口 pendingTools>0 会被豁免，不误杀长时渲染）。
  // 触发后调用 q.interrupt() 中断查询，再抛错让 job 以 failed 收尾、界面恢复。
  let watchdog = { lastAt: Date.now(), pendingTools: 0, truncStreak: 0 };
  let watchdogHalted = null; // 定时器触发的停滞（异步中断，稍后在循环里抛出）
  // config.generation.agentStallMinutes 可覆盖默认停滞阈值（分钟），适配慢速本地模型
  const stallMs = Number(cfg.generation?.agentStallMinutes) > 0
    ? Number(cfg.generation.agentStallMinutes) * 60 * 1000
    : AGENT_WATCHDOG.STALL_MS;
  const failWatchdog = (reason) => {
    logAppend('[看门狗] ' + reason);
    try { q.interrupt(); } catch {}
    throw new Error(reason);
  };
  const stallTimer = setInterval(() => {
    if (watchdogHalted) return;
    const halted = watchdogStallCheck(watchdog, Date.now(), stallMs);
    if (halted) {
      watchdogHalted = halted;
      try { q.interrupt(); } catch {}
    }
  }, AGENT_WATCHDOG.CHECK_INTERVAL_MS);
  // 内存可观测性：周期打印堆占用，用于事后区分「上下文截断」与「堆 OOM」
  //（15 集左右分镜不出提示词的排查：到底是上下文满还是 Node 堆满）。
  const memTimer = setInterval(() => {
    const m = process.memoryUsage();
    logAppend('[内存] rss=' + Math.round(m.rss / 1024 / 1024) + 'MB heapUsed=' + Math.round(m.heapUsed / 1024 / 1024) + 'MB heapTotal=' + Math.round(m.heapTotal / 1024 / 1024) + 'MB external=' + Math.round(m.external / 1024 / 1024) + 'MB');
  }, 60 * 1000);
  try {
    for await (const msg of q) {
      // Gate 暂停优先于一切：模型刚提交 Gate 就立刻停，绝不继续跑后续工具
      if (gatePause.signal) {
        logAppend('[Gate] 已暂停，等待用户处理');
        throw gatePause.signal;
      }
      // ── D02-64 P0：流式增量只用于记账，**不参与看门狗判定** ────────────
      // 如果让 stream_event 也去推进 watchdog.lastAt，上游"一直吐 token 但不干活"就永远不会
      // 被判停滞，等于悄悄放宽了原有保护。这里取完 usage 就跳过，保持看门狗语义完全不变。
      if (msg.type === 'stream_event') {
        if (isAborted && isAborted()) {
          try { q.interrupt(); } catch {}
          logAppend('[停止] 任务已停止');
          throw new Error('任务已停止');
        }
        const ev = msg.event || {};
        // 每一次 API 调用结束都会有 message_delta 带 usage；message_start 的 usage 在 shim 下为 0。
        if (ev.type === 'message_delta' && ev.usage) {
          const rec = ledger.apiCall({ usage: ev.usage, source: 'provider:stream-event' });
          if (rec) {
            logAppend('[账本] api#' + rec.callIndex + ' in=' + rec.usage.input_tokens
              + ' out=' + rec.usage.output_tokens
              + ' cacheRead=' + rec.usage.cache_read_input_tokens
              + ' cacheWrite=' + rec.usage.cache_creation_input_tokens);
          }
        }
        continue;
      }
      // 压缩边界：本轮已关闭自动压缩，但仍记录任何来源的压缩事件（含被外部配置打开的情况）
      if (msg.type === 'system' && msg.subtype === 'compact_boundary') {
        ledger.compaction({
          reason: 'sdk:compact_boundary',
          before: { preserved: !!msg.hasPreservedSegment },
          after: null,
        });
        logAppend('[账本] 检测到 compact_boundary（本轮本不该发生，已记录）');
        continue;
      }
      // 停滞/截断熔断检查（消息驱动）：工具执行窗口（上一条是 tool_use）不做停滞判定，
      // 避免误杀长时渲染；截断纯文本连续出现则熔断，避免 20 次 nudge 空转。
      const step = watchdogStep(watchdog, msg, Date.now(), stallMs);
      watchdog = step.next;
      if (step.halted) failWatchdog(step.halted);
      if (watchdogHalted) failWatchdog(watchdogHalted);
      if (isAborted && isAborted()) {
        try { q.interrupt(); } catch {}
        logAppend('[停止] 任务已停止');
        throw new Error('任务已停止');
      }
      // 每一步工具调用/模型输出都写入日志，并播报给 Web 界面
      if (msg.type === 'assistant' && msg.message && Array.isArray(msg.message.content)) {
        for (const b of msg.message.content) {
          if (b && b.type === 'tool_use') {
            const detail = JSON.stringify(b.input || {});
            const short = detail.length > 300 ? detail.slice(0, 300) + '…' : detail;
            logAppend('[工具调用] ' + b.name + ' ' + short);
            report({ phase: 'tool:' + b.name, detail: short });
          } else if (b && b.type === 'text' && b.text) {
            logAppend('[模型输出] ' + b.text.slice(0, 800));
          }
        }
      }
      if (msg.type === 'result') {
        // D02-64 P0：result 是 query 级真实汇总，同时携带 provider 自报的 contextWindow
        // （探测实测：modelUsage[model].contextWindow=128000）——窗口不靠猜。
        ledger.result({
          usage: msg.usage,
          modelUsage: msg.modelUsage,
          numTurns: msg.num_turns,
          durationMs: msg.duration_ms,
          costUsd: msg.total_cost_usd,
        });
        const cw = ledger.summary().contextWindow;
        logAppend('[账本] result usage=' + JSON.stringify(msg.usage || {})
          + ' turns=' + (msg.num_turns ?? '?')
          + ' contextWindow=' + (cw && cw.value != null ? cw.value + '(' + cw.source + ')' : 'unavailable'));
        if (msg.subtype === 'success') { lastText = msg.result || lastText; logAppend('[结果] ' + String(lastText).slice(0, 2000)); }
        if (msg.is_error) { logAppend('[失败] ' + (msg.result || '未知错误')); throw new Error('Agent 运行失败：' + (msg.result || '未知错误')); }
      }
    }
    clearInterval(stallTimer);
    clearInterval(memTimer);
    if (watchdogHalted) throw new Error(watchdogHalted);
    if (gatePause.signal) throw gatePause.signal;
    logAppend('==== 任务结束 ====');
  } catch (e) {
    clearInterval(stallTimer);
    clearInterval(memTimer);
    if (e && e.code === 'AGENT_GATE_PAUSE') { logAppend('[Gate] 暂停信号已传出'); throw e; }
    if (watchdogHalted) {
      logAppend('[异常] ' + watchdogHalted);
      throw new Error(watchdogHalted);
    }
    logAppend('[异常] ' + (e && e.message ? e.message : String(e)));
    throw e;
  }
  return lastText;
  } finally {
    // 账本必须无条件收尾：失败/中断/暂停也要留下"这次用了多少、涨到哪一步"，
    // 否则最该看的异常样本恰好没有数据。
    try {
      const s = ledger.close();
      logAppend('[账本] 汇总 api_calls=' + s.totals.api_calls
        + ' in=' + s.totals.input_tokens + ' out=' + s.totals.output_tokens
        + ' cacheRead=' + s.totals.cache_read_input_tokens
        + ' cacheWrite=' + s.totals.cache_creation_input_tokens
        + ' 回执=' + s.toolResults.count + '条/' + s.toolResults.chars + '字符(~' + s.toolResults.estimated_tokens + 'tok)'
        + ' compactions=' + s.compactionCount);
    } catch (e) {
      logAppend('[账本] 收尾失败：' + (e && e.message ? e.message : String(e)));
    }
    if (releaseSlot) releaseSlot();
  }
}

// 运行一次「无限・秩影」openclaude Agent：用 lemo-opuscar 代码渲染做片（脱离 ComfyUI）。
// 只暴露 opuscar 工具集，系统/任务提示与 ComfyUI 流水线完全独立。
export async function runOpuscarOpenClaudeAgent({ projectId, jobId, assetId, styleSlug, styleInfo, prompt, materials, history, continueMessage, onProgress, isAborted }) {
  const cfg = loadConfig();
  const ctx = createToolRuntime({ projectId, jobId, onProgress, isAborted, assetId });
  const systemPrompt = buildOpuscarSystemPrompt({ ctx });
  const taskPrompt = buildOpuscarTaskPrompt({ ctx, styleSlug, styleInfo, prompt, materials, history, continueMessage });

  const log = createAgentLog(projectId, jobId);
  const logAppend = log.append;
  try { Jobs.update(jobId, { logPath: log.file }); } catch {}
  const report = (patch) => {
    logAppend('[进度]' + (patch.phase ? ' [' + patch.phase + ']' : '') + (patch.detail ? ' ' + patch.detail : ''));
    if (onProgress) onProgress(patch);
  };

  logAppend('==== 无限・秩影任务开始 ====');
  logAppend('project=' + projectId + ' asset=' + assetId + ' style=' + styleSlug + ' model=' + (cfg.llm?.model || ''));

  const tools = buildMcpTools({ projectId, jobId, report, logAppend, isAborted, toolSet: 'opuscar', assetId });
  const env = applyProviderEnv(cfg);

  let releaseSlot = null;
  try {
    releaseSlot = await acquireAgentSlot({
      limit: agentConcurrency(cfg),
      waitMaxMs: agentQueueTimeoutMs(cfg),
      isAborted,
      onWait: ({ active, waiting, limit }) => report({
        phase: '等待 Agent 槽位',
        detail: '当前 ' + active + '/' + limit + ' 个会话运行中，前面还有 ' + Math.max(0, waiting - 1) + ' 个任务等待',
      }),
    });
    report({ phase: '读取项目', detail: '加载 lemo-opuscar 技能与项目上下文' });

    const q = query({
      prompt: taskPrompt,
      options: {
        cwd: process.cwd(),
        model: env.OPENAI_MODEL,
        permissionMode: 'fullAccess',
        allowDangerouslySkipPermissions: true,
        disallowedTools: DISALLOWED_TOOLS,
        canUseTool: async (toolName) => {
          if (!isAllowedTool(toolName)) {
            return { behavior: 'deny', message: '本模式只允许领域工具，禁止执行命令/读写文件/联网等运行时工具：' + toolName };
          }
          return { behavior: 'allow' };
        },
        systemPrompt: { type: 'custom', content: systemPrompt },
        mcpServers: { infinite_creation: createSdkMcpServer({ type: 'sdk', name: 'infinite_creation', tools }) },
      },
    });

    let lastText = '';
    let watchdog = { lastAt: Date.now(), pendingTools: 0, truncStreak: 0 };
    let watchdogHalted = null;
    const stallMs = Number(cfg.generation?.agentStallMinutes) > 0
      ? Number(cfg.generation.agentStallMinutes) * 60 * 1000
      : AGENT_WATCHDOG.STALL_MS;
    const failWatchdog = (reason) => {
      logAppend('[看门狗] ' + reason);
      try { q.interrupt(); } catch {}
      throw new Error(reason);
    };
    const stallTimer = setInterval(() => {
      if (watchdogHalted) return;
      const halted = watchdogStallCheck(watchdog, Date.now(), stallMs);
      if (halted) {
        watchdogHalted = halted;
        try { q.interrupt(); } catch {}
      }
    }, AGENT_WATCHDOG.CHECK_INTERVAL_MS);
    // 停止轮询：即使 Agent 正卡在长时间工具调用（如 ffmpeg 渲染）收不到新消息，
    // 也要主动 interrupt 会话；工具内部另有停止标记，会杀掉正在跑的子进程组。
    const abortTimer = setInterval(() => {
      if (isAborted && isAborted()) {
        try { q.interrupt(); } catch {}
      }
    }, 500);
    try {
      for await (const msg of q) {
        const step = watchdogStep(watchdog, msg, Date.now(), stallMs);
        watchdog = step.next;
        if (step.halted) failWatchdog(step.halted);
        if (watchdogHalted) failWatchdog(watchdogHalted);
        if (isAborted && isAborted()) {
          try { q.interrupt(); } catch {}
          logAppend('[停止] 任务已停止');
          throw new Error('任务已停止');
        }
        if (msg.type === 'assistant' && msg.message && Array.isArray(msg.message.content)) {
          for (const b of msg.message.content) {
            if (b && b.type === 'tool_use') {
              const detail = JSON.stringify(b.input || {});
              const short = detail.length > 300 ? detail.slice(0, 300) + '…' : detail;
              logAppend('[工具调用] ' + b.name + ' ' + short);
              report({ phase: 'tool:' + b.name, detail: short });
            } else if (b && b.type === 'text' && b.text) {
              logAppend('[模型输出] ' + b.text.slice(0, 800));
            }
          }
        }
        if (msg.type === 'result') {
          if (msg.subtype === 'success') { lastText = msg.result || lastText; logAppend('[结果] ' + String(lastText).slice(0, 2000)); }
          if (msg.is_error) { logAppend('[失败] ' + (msg.result || '未知错误')); throw new Error('Agent 运行失败：' + (msg.result || '未知错误')); }
        }
      }
      clearInterval(stallTimer);
      clearInterval(abortTimer);
      if (watchdogHalted) throw new Error(watchdogHalted);
      logAppend('==== 任务结束 ====');
    } catch (e) {
      clearInterval(stallTimer);
      clearInterval(abortTimer);
      if (watchdogHalted) {
        logAppend('[异常] ' + watchdogHalted);
        throw new Error(watchdogHalted);
      }
      logAppend('[异常] ' + (e && e.message ? e.message : String(e)));
      throw e;
    }
    return lastText;
  } finally {
    if (releaseSlot) releaseSlot();
  }
}

// 运行一次「无限・卷轴」openclaude Agent：用 webnovel-writing 技能生成小说结构大纲。
// 只暴露 novel 工具集，系统/任务提示与 opuscar/ComfyUI 流水线完全独立。
export async function runNovelOpenClaudeAgent({ projectId, jobId, step, chapter, message, onProgress, isAborted }) {
  const cfg = loadConfig();
  const ctx = createToolRuntime({ projectId, jobId, chapter, onProgress, isAborted });
  const systemPrompt = buildNovelSystemPrompt({ ctx });
  const taskPrompt = buildNovelTaskPrompt({ ctx, step, message });

  const log = createAgentLog(projectId, jobId);
  const logAppend = log.append;
  try { Jobs.update(jobId, { logPath: log.file }); } catch {}
  const report = (patch) => {
    logAppend('[进度]' + (patch.phase ? ' [' + patch.phase + ']' : '') + (patch.detail ? ' ' + patch.detail : ''));
    if (onProgress) onProgress(patch);
  };

  logAppend('==== 无限・卷轴任务开始 ====');
  logAppend('project=' + projectId + ' step=' + step + ' model=' + (cfg.llm?.model || ''));

  const tools = buildMcpTools({ projectId, jobId, report, logAppend, isAborted, toolSet: 'novel' });
  const env = applyProviderEnv(cfg);

  let releaseSlot = null;
  try {
    releaseSlot = await acquireAgentSlot({
      limit: agentConcurrency(cfg),
      waitMaxMs: agentQueueTimeoutMs(cfg),
      isAborted,
      onWait: ({ active, waiting, limit }) => report({
        phase: '等待 Agent 槽位',
        detail: '当前 ' + active + '/' + limit + ' 个会话运行中，前面还有 ' + Math.max(0, waiting - 1) + ' 个任务等待',
      }),
    });
    report({ phase: '读取项目', detail: '加载 webnovel-writing 技能与小说上下文' });

    const q = query({
      prompt: taskPrompt,
      options: {
        cwd: process.cwd(),
        model: env.OPENAI_MODEL,
        permissionMode: 'fullAccess',
        allowDangerouslySkipPermissions: true,
        disallowedTools: DISALLOWED_TOOLS,
        canUseTool: async (toolName) => {
          if (!isAllowedTool(toolName)) {
            return { behavior: 'deny', message: '本模式只允许 novel 工具集，禁止执行命令/读写文件/联网等运行时工具：' + toolName };
          }
          return { behavior: 'allow' };
        },
        systemPrompt: { type: 'custom', content: systemPrompt },
        mcpServers: { infinite_creation: createSdkMcpServer({ type: 'sdk', name: 'infinite_creation', tools }) },
      },
    });

    let lastText = '';
    let watchdog = { lastAt: Date.now(), pendingTools: 0, truncStreak: 0 };
    let watchdogHalted = null;
    const stallMs = Number(cfg.generation?.agentStallMinutes) > 0
      ? Number(cfg.generation.agentStallMinutes) * 60 * 1000
      : AGENT_WATCHDOG.STALL_MS;
    const failWatchdog = (reason) => {
      logAppend('[看门狗] ' + reason);
      try { q.interrupt(); } catch {}
      throw new Error(reason);
    };
    const stallTimer = setInterval(() => {
      if (watchdogHalted) return;
      const halted = watchdogStallCheck(watchdog, Date.now(), stallMs);
      if (halted) {
        watchdogHalted = halted;
        try { q.interrupt(); } catch {}
      }
    }, AGENT_WATCHDOG.CHECK_INTERVAL_MS);
    const abortTimer = setInterval(() => {
      if (isAborted && isAborted()) {
        try { q.interrupt(); } catch {}
      }
    }, 500);
    try {
      for await (const msg of q) {
        const step2 = watchdogStep(watchdog, msg, Date.now(), stallMs);
        watchdog = step2.next;
        if (step2.halted) failWatchdog(step2.halted);
        if (watchdogHalted) failWatchdog(watchdogHalted);
        if (isAborted && isAborted()) {
          try { q.interrupt(); } catch {}
          logAppend('[停止] 任务已停止');
          throw new Error('任务已停止');
        }
        if (msg.type === 'assistant' && msg.message && Array.isArray(msg.message.content)) {
          for (const b of msg.message.content) {
            if (b && b.type === 'tool_use') {
              const detail = JSON.stringify(b.input || {});
              const short = detail.length > 300 ? detail.slice(0, 300) + '…' : detail;
              logAppend('[工具调用] ' + b.name + ' ' + short);
              report({ phase: 'tool:' + b.name, detail: short });
            } else if (b && b.type === 'text' && b.text) {
              logAppend('[模型输出] ' + b.text.slice(0, 800));
            }
          }
        }
        if (msg.type === 'result') {
          if (msg.subtype === 'success') { lastText = msg.result || lastText; logAppend('[结果] ' + String(lastText).slice(0, 2000)); }
          if (msg.is_error) { logAppend('[失败] ' + (msg.result || '未知错误')); throw new Error('Agent 运行失败：' + (msg.result || '未知错误')); }
        }
      }
      clearInterval(stallTimer);
      clearInterval(abortTimer);
      if (watchdogHalted) throw new Error(watchdogHalted);
      logAppend('==== 任务结束 ====');
    } catch (e) {
      clearInterval(stallTimer);
      clearInterval(abortTimer);
      if (watchdogHalted) {
        logAppend('[异常] ' + watchdogHalted);
        throw new Error(watchdogHalted);
      }
      logAppend('[异常] ' + (e && e.message ? e.message : String(e)));
      throw e;
    }
    return lastText;
  } finally {
    if (releaseSlot) releaseSlot();
  }
}
