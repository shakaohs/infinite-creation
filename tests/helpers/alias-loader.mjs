// 测试用 ESM 解析钩子：把 `@/xxx` 映射到仓库根目录。
//
// 为什么需要：Next 的路由文件用 `@/lib/...` 别名 import，Node 原生不认识这个前缀。
// 只有把别名解析补上，测试才能**直接 import 真实路由模块**并调用它的 handler ——
// 这是"HTTP 生产入口已接通"与"只调了 core 函数"之间的区别。
export async function resolve(specifier, context, nextResolve) {
  if (specifier.startsWith('@/')) {
    const target = new URL('../../' + specifier.slice(2), import.meta.url).href;
    return nextResolve(target, context);
  }
  // `next/server` 是 Next 的深路径，Node ESM 不会自动补 .js（Next 自己用打包器解析）。
  // 这里显式补上，才能直接 import 真实路由模块。
  if (specifier === 'next/server') return nextResolve('next/server.js', context);
  if (specifier === 'next/headers') return nextResolve('next/headers.js', context);
  return nextResolve(specifier, context);
}
