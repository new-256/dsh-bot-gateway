/**
 * @file test/version-consistency-test.mjs
 * @description 锁定「发版一致性」的四条不变量（都是踩过的坑）：
 *
 * 1. `index.mjs` 的 `PLUGIN_VERSION` 必须与 `package.json` 的 `version` 完全一致。
 *    真实事故：只改了 package.json、忘了改 PLUGIN_VERSION，结果 `node_modules` 里装的是新版，
 *    而插件对外自报（启动日志 / 状态接口 / WebUI「关于」）仍是旧版本号 —— 升级看似成功、
 *    实际"看不出升没升"，排查时极易被误导。
 * 2. `package.json` 必须保留 `publishConfig.tag`。npm 对**预发布版本**（`-beta`）强制要求
 *    `--tag`，而 repo_push_access 通道不暴露 `--tag`；这条是唯一能让预发布版本发出去的机制，
 *    删掉它等于发布必然失败。
 * 3. CHANGELOG 必须存在与当前版本号对应的章节（`## [X.Y.Z-beta] - YYYY-MM-DD`）。
 * 4. `files` 白名单必须覆盖运行期必需的文件（入口、client、lib/）。
 */

import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO = join(dirname(fileURLToPath(import.meta.url)), '..');
let failures = 0;

function assert(cond, msg) {
  if (!cond) {
    console.error(`  ❌ 断言失败: ${msg}`);
    failures++;
    throw new Error(`Assertion failed: ${msg}`);
  }
  console.log(`  ✅ ${msg}`);
}

const pkg = JSON.parse(readFileSync(join(REPO, 'package.json'), 'utf8'));
const indexSrc = readFileSync(join(REPO, 'index.mjs'), 'utf8');
const changelog = readFileSync(join(REPO, 'CHANGELOG.md'), 'utf8');

const m = indexSrc.match(/const PLUGIN_VERSION\s*=\s*'([^']+)'/);
assert(Boolean(m), 'index.mjs 中能找到 PLUGIN_VERSION 常量');
const pluginVersion = m[1];

console.log(`[1] 版本号一致性（package.json=${pkg.version} / PLUGIN_VERSION=${pluginVersion}）`);
assert(pluginVersion === pkg.version, `PLUGIN_VERSION (${pluginVersion}) 与 package.json version (${pkg.version}) 一致`);
assert(/^\d+\.\d+\.\d+(-[0-9A-Za-z.]+)?$/.test(pkg.version), `版本号符合 semver：${pkg.version}`);

console.log('[2] publishConfig.tag 保留（预发布版本发布的唯一通道）');
assert(pkg.publishConfig && typeof pkg.publishConfig.tag === 'string' && pkg.publishConfig.tag.length > 0,
  `存在 publishConfig.tag = ${pkg.publishConfig?.tag}`);

console.log('[3] CHANGELOG 有对应版本章节');
const heading = new RegExp(`^## \\[${pkg.version.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\] - \\d{4}-\\d{2}-\\d{2}`, 'm');
assert(heading.test(changelog), `CHANGELOG 存在 "## [${pkg.version}] - YYYY-MM-DD" 章节`);

console.log('[4] files 白名单覆盖运行期必需文件');
const files = Array.isArray(pkg.files) ? pkg.files : [];
for (const required of ['index.mjs', 'client.js', 'lib/', 'README.md', 'CHANGELOG.md', 'LICENSE']) {
  assert(files.includes(required), `files 白名单包含 ${required}`);
}

if (failures > 0) {
  console.error(`\n❌ version-consistency-test 失败 ${failures} 项`);
  process.exit(1);
}
console.log('\n✅ version-consistency-test 全部通过');
