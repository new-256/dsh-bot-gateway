/**
 * @file client-entry.mjs
 * @description 组合树里 `name: bot-gateway` 裸名行的宿主半边入口 —— 空操作占位。
 *
 * 为什么需要它：真正的宿主逻辑在 cordis.patch.yml 的另一行
 * `./bot-gateway/index.mjs?v=N`（带 ?v 查询串，改代码后 bump 即可热重载）。
 * 而宿主侧 client-modules 只扫描「裸包名」行（require.resolve(name/package.json)
 * 必须命中）才能发现 package.json 的 dsh.client 声明，把 client.js 纳入
 * 浏览器花名册。本行因此必须存在，但其入口必须是空操作 —— 否则同一份插件
 * 会被两个行名加载成两个实例（双份适配器/双份路由）。
 */
export const name = 'bot-gateway-client';

export function apply() {}
