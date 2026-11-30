// D02-54-R1-R2 · 导入模式状态机的**真实行为**测试（不是正则断言源码）
//
// 对象是 `app/pages/storyboard-import-mode.js`（从 StoryboardImport.jsx 抽出的纯模块）。
// 用可控 Promise（deferred）精确控制"谁先返回"，覆盖任务书 R2-01/02/03 的九类场景：
//   R2-01 旧先发新先回    R2-02 旧后回不覆盖    R2-03 切项目    R2-04 切章节
//   R2-05 关闭后失效      R2-06 响应非法 fail-closed
//   R2-07 目标不匹配      R2-08 读失败不得发预览/导入   R2-09 正常默认值
// 另加：请求开始前必须立刻变 unknown（第 6 条）、契约冲突、迟到错误不写状态。
import test from 'node:test';
import assert from 'node:assert';

const { createImportModeStore, parseImportMode, MODE_UNKNOWN, MODE_READY, MODE_ERROR } =
  await import('../app/pages/storyboard-import-mode.js');

/** 可控 Promise：手动决定何时 resolve/reject */
function deferred() {
  let resolve; let reject;
  const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

/** 每调用一次 fetchMode 就产出一个新的 pending deferred，便于精确控制返回顺序 */
function mkStore() {
  const calls = [];
  const store = createImportModeStore({
    fetchMode: (target) => {
      const d = deferred();
      calls.push({ target, resolve: d.resolve, reject: d.reject });
      return d.promise;
    },
  });
  return { store, calls };
}

/** 合规响应：structured 与 defaults 自洽 */
const modePayload = ({ projectId, chapterId, structured }) => (structured
  ? {
    projectId, chapterId, structured: true,
    defaults: { replace: false, mergeSegments: false },
    replaceSupported: false, mergeSegmentsSupported: false,
  }
  : {
    projectId, chapterId, structured: false,
    defaults: { replace: true, mergeSegments: true },
    replaceSupported: true, mergeSegmentsSupported: true,
  });

const A1 = { projectId: 'pA', chapterId: 'c1' };
const A2 = { projectId: 'pA', chapterId: 'c2' };
const B1 = { projectId: 'pB', chapterId: 'c1' };

test('R2-01 旧请求先发出、新请求先返回 ⇒ 最终状态属于新目标', async () => {
  const { store, calls } = mkStore();
  const p1 = store.load(A1);
  const p2 = store.load(A2);
  assert.equal(calls.length, 2);

  calls[1].resolve(modePayload({ ...A2, structured: true }));
  await p2;
  assert.equal(store.getState().status, MODE_READY);
  assert.equal(store.getState().structured, true);
  assert.deepEqual(store.getState().target, A2);

  // 旧的迟到响应：不得回写任何字段
  calls[0].resolve(modePayload({ ...A1, structured: false }));
  await p1;
  assert.equal(store.getState().status, MODE_READY);
  assert.equal(store.getState().structured, true, '旧响应不得把结构化改回 legacy');
  assert.deepEqual(store.getState().target, A2);
  assert.equal(store.getState().replace, false);
  assert.equal(store.getState().mergeSegments, false);
});

test('R2-02 新请求先返回、旧请求后返回 ⇒ 逐字段核对旧结果未覆盖', async () => {
  const { store, calls } = mkStore();
  const p1 = store.load(A1);
  const p2 = store.load(A2);
  calls[1].resolve(modePayload({ ...A2, structured: false }));
  await p2;
  const snap = { ...store.getState() };

  calls[0].resolve(modePayload({ ...A1, structured: true }));
  await p1;
  const now = store.getState();
  assert.deepEqual(
    { status: now.status, structured: now.structured, replace: now.replace, mergeSegments: now.mergeSegments, error: now.error, target: now.target },
    { status: snap.status, structured: snap.structured, replace: snap.replace, mergeSegments: snap.mergeSegments, error: snap.error, target: snap.target },
    '过期请求一个字段都不许改',
  );
});

test('R2-03 切换项目：旧项目响应不得覆盖新项目模式', async () => {
  const { store, calls } = mkStore();
  const p1 = store.load(A1);
  const p2 = store.load(B1);
  calls[0].resolve(modePayload({ ...A1, structured: true }));   // 旧项目先回
  await p1;
  assert.equal(store.getState().status, MODE_UNKNOWN, '新请求还没回来，不能显示任何模式');
  calls[1].resolve(modePayload({ ...B1, structured: false }));
  await p2;
  assert.equal(store.getState().structured, false);
  assert.deepEqual(store.getState().target, B1);
  assert.equal(store.getState().replace, true, 'legacy 默认值必须来自新项目');
});

test('R2-04 切换章节（同项目）：旧章节响应不得覆盖新章节模式', async () => {
  const { store, calls } = mkStore();
  const p1 = store.load(A1);
  const p2 = store.load(A2);
  calls[1].resolve(modePayload({ ...A2, structured: true }));
  await p2;
  calls[0].resolve(modePayload({ ...A1, structured: false }));
  await p1;
  assert.equal(store.getState().structured, true);
  assert.deepEqual(store.getState().target, A2);
});

test('R2-05 关闭弹窗（invalidate）后旧请求返回 ⇒ 状态保持未知且不被改写', async () => {
  const { store, calls } = mkStore();
  const p = store.load(A1);
  store.invalidate();
  assert.equal(store.getState().status, MODE_UNKNOWN);
  calls[0].resolve(modePayload({ ...A1, structured: true }));
  await p;
  assert.equal(store.getState().status, MODE_UNKNOWN, '已失效界面的状态不得被更新');
  assert.equal(store.getState().structured, null);
  assert.equal(store.getState().replace, false, '不得留下可被误用的默认值');
});

test('R2-06 响应非法 ⇒ fail-closed（structured 缺失 / 非 boolean / defaults 缺字段）', async () => {
  const bad = [
    { reason: 'MODE_PAYLOAD_INVALID', payload: null },
    { reason: 'MODE_STRUCTURED_INVALID', payload: { projectId: 'pA', chapterId: 'c1', defaults: { replace: true, mergeSegments: true }, replaceSupported: true, mergeSegmentsSupported: true } },
    { reason: 'MODE_STRUCTURED_INVALID', payload: { projectId: 'pA', chapterId: 'c1', structured: 'true', defaults: { replace: true, mergeSegments: true }, replaceSupported: true, mergeSegmentsSupported: true } },
    { reason: 'MODE_DEFAULTS_MISSING', payload: { projectId: 'pA', chapterId: 'c1', structured: false, replaceSupported: true, mergeSegmentsSupported: true } },
    { reason: 'MODE_DEFAULTS_REPLACE_INVALID', payload: { projectId: 'pA', chapterId: 'c1', structured: false, defaults: { mergeSegments: true }, replaceSupported: true, mergeSegmentsSupported: true } },
    { reason: 'MODE_DEFAULTS_MERGE_INVALID', payload: { projectId: 'pA', chapterId: 'c1', structured: false, defaults: { replace: true, mergeSegments: 0 }, replaceSupported: true, mergeSegmentsSupported: true } },
    { reason: 'MODE_REPLACE_SUPPORTED_INVALID', payload: { projectId: 'pA', chapterId: 'c1', structured: false, defaults: { replace: true, mergeSegments: true }, mergeSegmentsSupported: true } },
    { reason: 'MODE_MERGE_SUPPORTED_INVALID', payload: { projectId: 'pA', chapterId: 'c1', structured: false, defaults: { replace: true, mergeSegments: true }, replaceSupported: true } },
    { reason: 'MODE_CONTRACT_CONFLICT', payload: { projectId: 'pA', chapterId: 'c1', structured: true, defaults: { replace: true, mergeSegments: false }, replaceSupported: false, mergeSegmentsSupported: false } },
  ];
  for (const { reason, payload } of bad) {
    const { store, calls } = mkStore();
    const p = store.load(A1);
    calls[0].resolve(payload);
    await p;
    const st = store.getState();
    assert.equal(st.status, MODE_ERROR, reason + ' 必须进 error');
    assert.equal(st.structured, null, reason + ' 不得猜成 legacy');
    assert.equal(st.error, reason);
    assert.equal(store.canOperate(), false, reason + ' 必须禁止预览/导入');
    assert.equal(store.isStructured(), false);
    assert.equal(st.replace, false, reason + ' 不得沿用任何默认值');
    assert.equal(st.mergeSegments, false);
  }
});

test('R2-06b parseImportMode 对合法响应返回校验后的值（结构化 / legacy）', () => {
  assert.deepEqual(parseImportMode(modePayload({ ...A1, structured: true }), A1),
    { ok: true, structured: true, replace: false, mergeSegments: false });
  assert.deepEqual(parseImportMode(modePayload({ ...A1, structured: false }), A1),
    { ok: true, structured: false, replace: true, mergeSegments: true });
});

test('R2-07 projectId / chapterId 不匹配 ⇒ fail-closed（不把别的目标当自己）', async () => {
  const cases = [
    ['MODE_PROJECT_MISMATCH', modePayload({ projectId: 'pX', chapterId: 'c1', structured: false })],
    ['MODE_CHAPTER_MISMATCH', modePayload({ projectId: 'pA', chapterId: 'c9', structured: true })],
  ];
  for (const [reason, payload] of cases) {
    const { store, calls } = mkStore();
    const p = store.load(A1);
    calls[0].resolve(payload);
    await p;
    assert.equal(store.getState().status, MODE_ERROR);
    assert.equal(store.getState().error, reason);
    assert.equal(store.canOperate(), false);
  }
});

test('R2-08 读失败后不得放行：canOperate=false，且界面层据此不发任何请求', async () => {
  const { store, calls } = mkStore();
  const p = store.load(A1);
  calls[0].reject(new Error('network down'));
  await p;
  assert.equal(store.getState().status, MODE_ERROR);
  assert.equal(store.getState().error, 'MODE_FETCH_FAILED');
  assert.equal(store.canOperate(), false, '读取失败必须挡在发送之前');

  // 重试可恢复（不永久卡死）
  const retryP = store.retry();
  assert.equal(calls.length, 2, 'retry 必须重新发起一次查询');
  calls[1].resolve(modePayload({ ...A1, structured: true }));
  await retryP;
  assert.equal(store.canOperate(), true);
  assert.equal(store.getState().structured, true);
});

test('R2-09 正常读取时原有默认值保持不变（legacy true/true、结构化 false/false）', async () => {
  const legacy = mkStore();
  const pl = legacy.store.load(A1);
  legacy.calls[0].resolve(modePayload({ ...A1, structured: false }));
  await pl;
  assert.equal(legacy.store.getState().replace, true);
  assert.equal(legacy.store.getState().mergeSegments, true);
  assert.equal(legacy.store.isStructured(), false);

  const st = mkStore();
  const ps = st.store.load(A1);
  st.calls[0].resolve(modePayload({ ...A1, structured: true }));
  await ps;
  assert.equal(st.store.getState().replace, false);
  assert.equal(st.store.getState().mergeSegments, false);
  assert.equal(st.store.isStructured(), true);
});

test('R2-10 请求开始前立刻进入 unknown 并禁止操作（同步可见，不依赖 await）', async () => {
  const { store, calls } = mkStore();
  // 先拿到一个 ready 的旧状态
  const p0 = store.load(A1);
  calls[0].resolve(modePayload({ ...A1, structured: true }));
  await p0;
  assert.equal(store.canOperate(), true);

  // 切目标：load 的同步段必须立刻把状态清成未知
  const p1 = store.load(A2);
  assert.equal(store.getState().status, MODE_UNKNOWN, '新请求发出瞬间就不能再"看着像就绪"');
  assert.equal(store.getState().structured, null);
  assert.equal(store.canOperate(), false);
  calls[1].resolve(modePayload({ ...A2, structured: false }));
  await p1;
  assert.equal(store.canOperate(), true);
});

test('R2-11 迟到请求的失败也不得覆盖当前状态', async () => {
  const { store, calls } = mkStore();
  const p1 = store.load(A1);
  const p2 = store.load(A2);
  calls[1].resolve(modePayload({ ...A2, structured: true }));
  await p2;
  calls[0].reject(new Error('late failure'));
  await p1;
  assert.equal(store.getState().status, MODE_READY, '迟到的失败不能把已就绪的状态打成 error');
  assert.equal(store.getState().structured, true);
  assert.equal(store.getState().error, '');
});

test('R2-12 没有目标时 load ⇒ 直接 error，不发请求', async () => {
  const { store, calls } = mkStore();
  await store.load({ projectId: 'pA', chapterId: '' });
  assert.equal(calls.length, 0, '目标不完整就不该发请求');
  assert.equal(store.getState().status, MODE_ERROR);
  assert.equal(store.getState().error, 'MODE_TARGET_MISSING');
});

test('R2-13 并发多次切换：只有最后一次的状态生效（连续 A1 → A2 → B1）', async () => {
  const { store, calls } = mkStore();
  const p1 = store.load(A1);
  const p2 = store.load(A2);
  const p3 = store.load(B1);
  calls[2].resolve(modePayload({ ...B1, structured: true }));
  await p3;
  calls[1].resolve(modePayload({ ...A2, structured: false }));
  calls[0].resolve(modePayload({ ...A1, structured: false }));
  await Promise.all([p1, p2]);
  assert.deepEqual(store.getState().target, B1);
  assert.equal(store.getState().structured, true, '中间两次的响应都必须被丢弃');
});

// ── D55-01 追加：ID 比较必须严格相等（不接受 String() 抹平类型）──────────────

test('R2-14 字符串 ID 与相同字符串 ⇒ 匹配通过', () => {
  const expected = { projectId: 'pA', chapterId: 'c1' };
  assert.deepEqual(parseImportMode(modePayload({ ...expected, structured: true }), expected),
    { ok: true, structured: true, replace: false, mergeSegments: false });
});

test('R2-15 数字 payload ID 与字符串目标 ⇒ 不匹配（不得靠 String 转换放行）', () => {
  const expected = { projectId: '123', chapterId: '45' };
  const numeric = {
    projectId: 123, chapterId: 45, structured: false,
    defaults: { replace: true, mergeSegments: true },
    replaceSupported: true, mergeSegmentsSupported: true,
  };
  assert.deepEqual(parseImportMode(numeric, expected), { ok: false, reason: 'MODE_PROJECT_MISMATCH' });

  // 反方向同样不接受：目标给数字、payload 给字符串
  const strPayload = { ...numeric, projectId: '123', chapterId: '45' };
  assert.deepEqual(parseImportMode(strPayload, { projectId: 123, chapterId: 45 }),
    { ok: false, reason: 'MODE_PROJECT_MISMATCH' });
});

test('R2-16 chapterId 类型不同 ⇒ CHAPTER_MISMATCH（逐字段判，不因 projectId 通过就放过）', () => {
  const expected = { projectId: 'pA', chapterId: '7' };
  const payload = {
    projectId: 'pA', chapterId: 7, structured: false,
    defaults: { replace: true, mergeSegments: true },
    replaceSupported: true, mergeSegmentsSupported: true,
  };
  assert.deepEqual(parseImportMode(payload, expected), { ok: false, reason: 'MODE_CHAPTER_MISMATCH' });
});

test('R2-17 类型不匹配时 store 进入 error 并禁止预览/导入', async () => {
  const { store, calls } = mkStore();
  const p = store.load({ projectId: 'pA', chapterId: 'c1' });
  // 服务端把 id 序列化成了数字：必须 fail-closed，而不是"看起来是同一个 id"
  calls[0].resolve({
    projectId: 'pA', chapterId: 1, structured: true,
    defaults: { replace: false, mergeSegments: false },
    replaceSupported: false, mergeSegmentsSupported: false,
  });
  await p;
  assert.equal(store.getState().status, MODE_ERROR);
  assert.equal(store.getState().error, 'MODE_CHAPTER_MISMATCH');
  assert.equal(store.getState().structured, null);
  assert.equal(store.canOperate(), false, '不匹配时禁止预览与正式导入');
});
