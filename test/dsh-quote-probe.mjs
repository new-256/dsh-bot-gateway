/**
 * @file test/dsh-quote-probe.mjs
 * @description 诊断：Node spawn -> wsl.exe -> bash -c 的参数传递中，'$' 与重定向/分号到底在哪一层被解释。
 * 仅诊断用，不参与 npm test。
 */

import { spawnSync } from 'node:child_process';

const DISTRO = 'napcat-dsh';
const ENV = { ...process.env, WSL_UTF8: '1' };

const run = (payload) => {
  const r = spawnSync('wsl.exe', ['-d', DISTRO, '-u', 'root', '--', 'bash', '-c', payload], {
    encoding: 'utf8', env: ENV, timeout: 30000,
  });
  return { code: r.status, out: String(r.stdout || '').trim(), err: String(r.stderr || '').trim().slice(0, 160) };
};

console.log('[A] 分号与重定向归属测试');
{
  spawnSync('wsl.exe', ['-d', DISTRO, '-u', 'root', '--', 'bash', '-c', 'rm -f /tmp/zz.log'], { env: ENV });
  const r = run('echo A; echo B >> /tmp/zz.log; echo C');
  const zz = spawnSync('wsl.exe', ['-d', DISTRO, '-u', 'root', '--', 'bash', '-c', 'cat /tmp/zz.log 2>/dev/null'], { encoding: 'utf8', env: ENV });
  console.log(`  payload=echo A; echo B >> /tmp/zz.log; echo C`);
  console.log(`  out=${JSON.stringify(r.out)}`);
  console.log(`  /tmp/zz.log=${JSON.stringify(String(zz.stdout || '').trim())}`);
}

console.log('[B] 变量赋值后引用');
{
  const r = run('X=abc; echo L=$X');
  console.log(`  out=${JSON.stringify(r.out)}  (期望 L=abc；若为 L= 则存在外层展开)`);
}

console.log('[C] 无 $ 的完整生产形态（脚本调用）');
{
  spawnSync('wsl.exe', ['-d', DISTRO, '-u', 'root', '--', 'bash', '-c', 'printf %s "echo from-script" > /tmp/s.sh'], { env: ENV });
  const r = run("bash -c 'echo inline-ok'");
  console.log(`  out=${JSON.stringify(r.out)}`);
}

console.log('[D] find -exec 是否被外层拆散（无 $）');
{
  spawnSync('wsl.exe', ['-d', DISTRO, '-u', 'root', '--', 'bash', '-c', 'rm -f /tmp/rot.log /tmp/rot.log.1; head -c 1048576 /dev/zero > /tmp/rot.log'], { env: ENV });
  const r = run('find /tmp -maxdepth 1 -name rot.log -size +0M -exec mv -f {} {}.1 \\;');
  const ls = spawnSync('wsl.exe', ['-d', DISTRO, '-u', 'root', '--', 'bash', '-c', 'ls -la /tmp/rot.log* 2>/dev/null'], { encoding: 'utf8', env: ENV });
  console.log(`  out=${JSON.stringify(r.out)} err=${JSON.stringify(r.err)}`);
  console.log(`  files=${JSON.stringify(String(ls.stdout || '').trim())}`);
}
