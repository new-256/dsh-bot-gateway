/**
 * @file test/path-resolution-test.mjs
 * @description 验证 DSH Home 路径推导在「安装路径含空格」时仍正确。
 *
 * 背景（真实缺陷）：旧实现用 `new URL('.', import.meta.url).pathname` 取得自身目录，
 * 而 `pathname` **不做百分号解码**。当用户把 DSH 装在含空格的目录下
 * （例如 `C:\Users\<用户>\AppData\Roaming\DSH Desktop\dsh-home`），空格会变成
 * 字面量 `%20`，于是推导出 `...\DSH%20Desktop\dsh-home` 这一**并不存在**的伪路径；
 * 插件随后在该处新建目录并写入 settings.json / NapCat 配置，造成「配置莫名丢失、
 * 重启后回退默认值」甚至覆盖 NapCat 的 WebUI token。此处锁定修复，防止回归。
 */

import { mkdirSync, copyFileSync, writeFileSync, rmSync, readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFileSync } from 'node:child_process';

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO = join(HERE, '..');

function assert(cond, msg) {
  if (!cond) {
    console.error(`  ❌ 断言失败: ${msg}`);
    throw new Error(`Assertion failed: ${msg}`);
  }
}

const norm = (s) => String(s).replace(/\\/g, '/').toLowerCase();

// 构造一个路径含空格的安装布局：<tmp>\dsh home test\dsh-home\node_modules\dsh-bot-gateway\lib\
const ROOT = join(process.env.TEMP || process.env.TMP || '.', 'dsh home test');
const HOME = join(ROOT, 'dsh-home');
const LIB = join(HOME, 'node_modules', 'dsh-bot-gateway', 'lib');

console.log('=== 测试: 含空格安装路径下的 DSH Home 推导 ===');
console.log(`  构造布局: ${ROOT}`);

try {
  rmSync(ROOT, { recursive: true, force: true });
  // 'sessions' 目录是 getDshHomeDir 判定 DSH Home 的判据之一
  mkdirSync(join(HOME, 'sessions'), { recursive: true });
  mkdirSync(LIB, { recursive: true });

  // 复制待测模块到该布局，使其 import.meta.url 真实落在含空格路径下
  copyFileSync(join(REPO, 'lib', 'util.js'), join(LIB, 'util.js'));

  const probe = join(LIB, '_probe.mjs');
  writeFileSync(
    probe,
    [
      "import { getDshHomeDir, resolveBotGatewayPath } from './util.js';",
      'const got = getDshHomeDir();',
      'console.log(JSON.stringify({',
      '  got,',
      '  hasEncoded: got.includes("%20"),',
      '  wsl: resolveBotGatewayPath(undefined, "napcat-wsl"),',
      '  settings: resolveBotGatewayPath(undefined, "settings.json"),',
      '}));',
    ].join('\n'),
    'utf8'
  );

  // 清掉 DSH_HOME，强制走「由模块位置上溯三级」这条曾出错的分支
  const env = { ...process.env };
  delete env.DSH_HOME;

  const out = execFileSync(process.execPath, [probe], { cwd: LIB, env, encoding: 'utf8' });
  const r = JSON.parse(out.trim());

  assert(!r.hasEncoded, `推导结果不得含 %20 编码，实际: ${r.got}`);
  assert(norm(r.got) === norm(HOME), `应推导出 ${HOME}，实际: ${r.got}`);
  assert(norm(r.wsl).startsWith(norm(HOME)), `napcat-wsl 应位于 DSH Home 下，实际: ${r.wsl}`);
  assert(norm(r.settings).startsWith(norm(HOME)), `settings.json 应位于 DSH Home 下，实际: ${r.settings}`);
  // 关键：解析出的路径不能凭空多出一层不存在的伪目录
  assert(!norm(r.settings).includes('%20'), `settings.json 路径不得含伪目录，实际: ${r.settings}`);

  // ---- DSH_HOME 优先：即便 cwd 与模块位置都判不出，也应听从环境变量 ----
  const env2 = { ...process.env, DSH_HOME: HOME };
  const out2 = execFileSync(process.execPath, [probe], { cwd: LIB, env: env2, encoding: 'utf8' });
  const r2 = JSON.parse(out2.trim());
  assert(norm(r2.got) === norm(HOME), `DSH_HOME 存在时应优先采用，实际: ${r2.got}`);
  assert(!r2.hasEncoded, `DSH_HOME 分支不得含 %20，实际: ${r2.got}`);

  // ---- util 源码本身不应再出现未解码的 pathname 用法（剥离注释后检查）----
  const src = readFileSync(join(REPO, 'lib', 'util.js'), 'utf8');
  const code = src
    .replace(/\/\*[\s\S]*?\*\//g, '')   // 块注释
    .replace(/(^|[^:])\/\/.*$/gm, '$1'); // 行注释（保留 http:// 之类）
  const usesRawPathname = /new URL\([^)]*\)\.pathname/.test(code);
  assert(!usesRawPathname, 'util.js 代码中不应再使用未解码的 new URL(...).pathname');
  assert(/fileURLToPath/.test(code), 'util.js 应改用 fileURLToPath 解码路径');

  console.log('  ✅ 含空格路径推导正确（无 %20 伪目录）');
  console.log('  ✅ DSH_HOME 环境变量优先级正确');
  console.log('  ✅ 源码不再使用未解码的 pathname');
  console.log('  ✅ 含空格安装路径下的 DSH Home 推导 验证成功！');
} finally {
  rmSync(ROOT, { recursive: true, force: true });
}