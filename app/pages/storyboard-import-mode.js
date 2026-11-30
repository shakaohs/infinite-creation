// 导入模式（结构化 / legacy）的**状态机** —— 从 StoryboardImport.jsx 抽出来的纯 JS 模块。
//
// 为什么抽出来：这份状态有三条容易写错的规则（过期请求不得回写、响应必须严格校验、
// 切目标立即失效），写在 JSX 里只能靠正则断言源码，"看起来对"和"真的对"分不清。
// 抽成不依赖 React 的模块后，可以用**可控 Promise** 对真实的状态转移做行为测试。
//
// 三条不变量：
//   ① 只有「当前有效请求」（epoch 最新）才能改状态；迟到的响应直接丢弃，一个字段都不碰。
//   ② 响应必须逐字段严格校验（boolean / 目标 id 全等），任一不满足 → fail-closed（error），
//      绝不 `!!x` 地把"缺字段"当成 legacy。
//   ③ 切项目/切章节/关弹窗立刻进入 unknown：界面据此禁用预览与导入，旧默认值不参与任何请求。

export const MODE_UNKNOWN = 'unknown';
export const MODE_READY = 'ready';
export const MODE_ERROR = 'error';

const isBool = (v) => typeof v === 'boolean';
// D55-01：ID 比较必须**严格相等**。旧实现用 `String(a) === String(b)`，于是数字 123 与字符串 "123"
// 会被判成同一个目标 —— 一旦服务端把 id 序列化成别的类型（或上游传错类型），校验形同虚设。
// 类型不一致 != 值相同：宁可报 mismatch 让界面 fail-closed，也不要"看起来对"地放行。
const same = (a, b) => a === b;

/**
 * 严格校验服务端模式响应。
 *
 * @param {any} payload 服务端返回体
 * @param {{projectId:string, chapterId:string}} expected 本次请求的目标
 * @returns {{ok:true, structured:boolean, replace:boolean, mergeSegments:boolean}
 *          |{ok:false, reason:string}}
 */
export function parseImportMode(payload, expected = {}) {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
    return { ok: false, reason: 'MODE_PAYLOAD_INVALID' };
  }
  // `structured` 必须是真 boolean：`!!m?.structured` 会把"字段缺失/类型错"误判成 legacy，
  // 于是结构化项目被当成 legacy 发 replace=true，用户看到的是"莫名 400"。
  if (!isBool(payload.structured)) return { ok: false, reason: 'MODE_STRUCTURED_INVALID' };

  const d = payload.defaults;
  if (!d || typeof d !== 'object' || Array.isArray(d)) return { ok: false, reason: 'MODE_DEFAULTS_MISSING' };
  if (!isBool(d.replace)) return { ok: false, reason: 'MODE_DEFAULTS_REPLACE_INVALID' };
  if (!isBool(d.mergeSegments)) return { ok: false, reason: 'MODE_DEFAULTS_MERGE_INVALID' };

  if (!isBool(payload.replaceSupported)) return { ok: false, reason: 'MODE_REPLACE_SUPPORTED_INVALID' };
  if (!isBool(payload.mergeSegmentsSupported)) return { ok: false, reason: 'MODE_MERGE_SUPPORTED_INVALID' };

  // 目标必须对得上：拿到的可能是"上一次请求的响应"（网络层复用/重放），
  // 目标不一致就当无效响应 —— 绝不把别的项目/章节的默认参数用在这个目标上。
  if (!same(payload.projectId, expected.projectId)) return { ok: false, reason: 'MODE_PROJECT_MISMATCH' };
  if (!same(payload.chapterId, expected.chapterId)) return { ok: false, reason: 'MODE_CHAPTER_MISMATCH' };

  // 契约自洽：结构化只允许「追加 + 不合并」，服务端若给出矛盾声明，宁可报错也不照单全收。
  if (payload.structured && (d.replace || d.mergeSegments || payload.replaceSupported || payload.mergeSegmentsSupported)) {
    return { ok: false, reason: 'MODE_CONTRACT_CONFLICT' };
  }
  // legacy 反过来：不支持替换却默认替换，同样自相矛盾（留出以后收紧的空间）
  if (!payload.replaceSupported && d.replace) return { ok: false, reason: 'MODE_CONTRACT_CONFLICT' };

  return { ok: true, structured: payload.structured, replace: d.replace, mergeSegments: d.mergeSegments };
}

/** 未知态的统一初值：默认值一律 fail-closed（false），避免任何"沿用上一份"的窗口。 */
function unknownState(target = null) {
  return Object.freeze({
    status: MODE_UNKNOWN,
    structured: null,
    replace: false,
    mergeSegments: false,
    error: '',
    target,
  });
}

/**
 * 导入模式 store（`getState` / `subscribe` 可直接喂给 React 的 `useSyncExternalStore`）。
 *
 * @param {{fetchMode:(t:{projectId:string, chapterId:string})=>Promise<any>}} p
 */
export function createImportModeStore({ fetchMode } = {}) {
  if (typeof fetchMode !== 'function') throw new Error('createImportModeStore 必须提供 fetchMode');
  let epoch = 0;
  let state = unknownState();
  const listeners = new Set();

  const emit = () => { for (const l of listeners) l(); };
  const setState = (next) => { state = Object.freeze({ ...state, ...next }); emit(); };

  /** 让所有在途请求失效（关弹窗 / 切目标 / 卸载时调用） */
  function invalidate() {
    epoch += 1;
    setState(unknownState(null));
  }

  /**
   * 发起一次模式查询。
   * 同步部分：立刻进入 unknown（界面禁用），并把本次请求记为唯一有效请求。
   */
  async function load(target = {}) {
    const mine = ++epoch;
    // 不在这里 String() 归一化：类型是调用方的事，抹平类型就等于把 D55-01 的严格比较架空。
    const t = { projectId: target.projectId, chapterId: target.chapterId };
    // 请求开始前就把状态清成未知（R2-01 第 6 条）：旧模式不能在这段时间里继续"看起来有效"。
    setState(unknownState(t));

    if (!t.projectId || !t.chapterId) {
      setState({ status: MODE_ERROR, error: 'MODE_TARGET_MISSING' });
      return;
    }

    let payload;
    try {
      payload = await fetchMode(t);
    } catch {
      if (mine !== epoch) return;          // 已过期：连错误也不回写
      setState({ status: MODE_ERROR, structured: null, error: 'MODE_FETCH_FAILED' });
      return;
    }
    // 过期响应：**一个字段都不许改**（structured / error / replace / mergeSegments 全保持现状）
    if (mine !== epoch) return;

    const parsed = parseImportMode(payload, t);
    if (!parsed.ok) {
      setState({ status: MODE_ERROR, structured: null, replace: false, mergeSegments: false, error: parsed.reason });
      return;
    }
    setState({
      status: MODE_READY,
      structured: parsed.structured,
      replace: parsed.replace,
      mergeSegments: parsed.mergeSegments,
      error: '',
    });
  }

  return {
    subscribe(fn) { listeners.add(fn); return () => { listeners.delete(fn); }; },
    getState: () => state,
    load,
    invalidate,
    /** 失败后重试当前目标（没有目标则什么都不做）；不会与在途请求抢状态 */
    retry() {
      const t = state.target;
      if (!t) return Promise.resolve();
      return load(t);
    },
    /** 只有读到有效模式才允许预览/导入 */
    canOperate() { return state.status === MODE_READY; },
    /** 结构化判定：必须 ready 且 structured===true（未知/错误一律按"不是结构化"处理，但仍不可操作） */
    isStructured() { return state.status === MODE_READY && state.structured === true; },
  };
}
