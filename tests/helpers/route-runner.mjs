// 子进程内调用真实的 Next 路由 handler（等效 HTTP 入口验证）。
//
// 用法：父进程 spawn 本文件，env 传 IC_ROUTE_JOB（JSON）：
//   { routePath, method, url, params, body }
// 输出最后一行：`__ROUTE_RESULT__ {"status":200,"body":{...}}`
//
// 为什么必须独立进程：路由模块 import 了 `@/` 别名与 `next/server`，
// 需要先用 module.register 装解析钩子；而且这样每个用例都是干净的模块图。
import { register } from 'node:module';

register('./alias-loader.mjs', import.meta.url);

const job = JSON.parse(process.env.IC_ROUTE_JOB || '{}');
if (!job.routePath || !job.method) {
  console.log('__ROUTE_RESULT__ ' + JSON.stringify({ status: 0, error: 'BAD_JOB' }));
  process.exit(2);
}

const mod = await import(job.routePath);
const handler = mod[job.method] || mod.default?.[job.method];
if (typeof handler !== 'function') {
  console.log('__ROUTE_RESULT__ ' + JSON.stringify({ status: 0, error: 'NO_HANDLER' }));
  process.exit(2);
}

const init = { method: job.method, headers: { 'content-type': 'application/json' } };
if (job.body !== undefined && job.method !== 'GET' && job.method !== 'DELETE') init.body = JSON.stringify(job.body);

const res = await handler(new Request(job.url, init), { params: Promise.resolve(job.params || {}) });
const text = await res.text();
let body = null;
try { body = text ? JSON.parse(text) : null; } catch { body = text; }
console.log('__ROUTE_RESULT__ ' + JSON.stringify({ status: res.status, body }));
