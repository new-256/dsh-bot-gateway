// 端到端验证 wsl 慢路径：Alpine 构建器从 Docker Hub 直拉 alpine:latest 并合并层
// （模拟全新机器无 Docker 的安装流程，用小镜像验证脚本逻辑）
import { mkdir, writeFile, unlink } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { spawn } from 'node:child_process';
import { gunzipSync } from 'node:zlib';
import { readFile } from 'node:fs/promises';

const TMP = join(process.env.TEMP, 'wsl-slowpath-test');
const BUILDER = 'napcat-slowpath-builder';

function wslExec(args, timeoutMs = 60000) {
  return new Promise((resolve) => {
    const proc = spawn('wsl.exe', args, { windowsHide: true, env: { ...process.env, WSL_UTF8: '1' } });
    const chunks = [];
    let err = '';
    const timer = setTimeout(() => { try { proc.kill(); } catch {} }, timeoutMs);
    proc.stdout.on('data', (d) => chunks.push(d));
    proc.stderr.on('data', (d) => { err += d.toString(); });
    proc.on('close', (code) => { clearTimeout(timer); resolve({ code, out: Buffer.concat(chunks).toString('utf8'), err }); });
    proc.on('error', (e) => { clearTimeout(timer); resolve({ code: -1, out: '', err: String(e) }); });
  });
}

const script = [
  '#!/bin/sh',
  'set -e',
  'WIN_DATA="$1"',
  'REPO=library/alpine',   // 小镜像验证
  'TAG=latest',
  'apk add --no-cache curl jq >/dev/null 2>&1 || true',
  'TOKEN=$(curl -sf "https://auth.docker.io/token?service=registry.docker.io&scope=repository:${REPO}:pull" | jq -r .token)',
  '[ -n "$TOKEN" ] && [ "$TOKEN" != "null" ] || { echo "ERR_TOKEN"; exit 1; }',
  `ACCEPT='application/vnd.oci.image.index.v1+json,application/vnd.docker.distribution.manifest.list.v2+json,application/vnd.oci.image.manifest.v1+json,application/vnd.docker.distribution.manifest.v2+json'`,
  'fetch() { curl -sfL -H "Authorization: Bearer $TOKEN" -H "Accept: $ACCEPT" "$1" -o "$2"; }',
  'fetch "https://registry-1.docker.io/v2/${REPO}/manifests/${TAG}" /tmp/manifest.json',
  'AMD64=$(jq -r ".manifests[]? | select(.platform.os==\\"linux\\" and .platform.architecture==\\"amd64\\") | .digest" /tmp/manifest.json | head -n1)',
  'if [ -n "$AMD64" ] && [ "$AMD64" != "null" ]; then',
  '  fetch "https://registry-1.docker.io/v2/${REPO}/manifests/${AMD64}" /tmp/manifest.json',
  'fi',
  'CONFIG=$(jq -r .config.digest /tmp/manifest.json)',
  '[ -n "$CONFIG" ] && [ "$CONFIG" != "null" ] || { echo "ERR_MANIFEST"; exit 1; }',
  'fetch "https://registry-1.docker.io/v2/${REPO}/blobs/${CONFIG}" "${WIN_DATA}/image-config.json"',
  'LAYERS=$(jq -r ".layers[].digest" /tmp/manifest.json)',
  'TOTAL=$(echo "$LAYERS" | grep -c .)',
  'echo "TOTAL_LAYERS=${TOTAL}"',
  'mkdir -p /rootfs',
  'i=0',
  'for dg in $LAYERS; do',
  '  i=$((i+1))',
  '  echo "LAYER ${i}/${TOTAL}"',
  '  fetch "https://registry-1.docker.io/v2/${REPO}/blobs/${dg}" /tmp/layer.bin',
  '  rm -rf /tmp/layer && mkdir -p /tmp/layer',
  '  tar -xzf /tmp/layer.bin -C /tmp/layer 2>/dev/null || tar -xf /tmp/layer.bin -C /tmp/layer',
  '  (cd /tmp/layer && find . -name ".wh.*" 2>/dev/null | while read wh; do',
  '    dir=$(dirname "$wh"); base=$(basename "$wh")',
  '    if [ "$base" = ".wh..wh..opq" ]; then',
  '      find "/rootfs/$dir" -mindepth 1 -maxdepth 1 -exec rm -rf {} + 2>/dev/null || true',
  '    else',
  '      rm -rf "/rootfs/$dir/${base#.wh.}" 2>/dev/null || true',
  '    fi',
  '    rm -f "$wh"',
  '  done)',
  '  (cd /tmp/layer && cp -a . /rootfs/)',
  'done',
  'echo "PACKING"',
  'cd /rootfs && tar -cf "${WIN_DATA}/rootfs.tar" .',
  'echo "DONE"',
].join('\n');

function wslPath(p) {
  const s = String(p).replace(/\\/g, '/');
  const m = s.match(/^([A-Za-z]):\/(.*)$/);
  return m ? `/mnt/${m[1].toLowerCase()}/${m[2]}` : s;
}

// 1. 准备目录 + minirootfs
const rootfsTar = join(TMP, 'rootfs.tar');
const imgCfgPath = join(TMP, 'image-config.json');
let pass = true;

// 全程 try/finally：慢路径涉及「导入临时 WSL 发行版 + 下载镜像」，中途任何一步抛错
// 若不清理就会残留一个占磁盘的发行版（需手动 wsl --unregister 才能回收）。
try {
  await mkdir(TMP, { recursive: true });
  console.log('下载 Alpine minirootfs...');
  const res = await fetch('https://dl-cdn.alpinelinux.org/alpine/v3.20/releases/x86_64/alpine-minirootfs-3.20.3-x86_64.tar.gz');
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const gz = Buffer.from(await res.arrayBuffer());
  const alpineTar = join(TMP, 'alpine.tar');
  await writeFile(alpineTar, gunzipSync(gz));
  console.log(`minirootfs 就绪 (${(gz.length / 1048576).toFixed(1)}MB gz)`);

  // 2. 清理旧构建器 → 导入
  if ((await wslExec(['--list', '--quiet'])).out.split(/\r?\n/).some((l) => l.trim() === BUILDER)) {
    await wslExec(['--unregister', BUILDER]);
  }
  let r = await wslExec(['--import', BUILDER, join(TMP, 'builder'), alpineTar], 120000);
  if (r.code !== 0) throw new Error(`导入构建器失败: ${r.err || r.out}`);
  console.log('✓ 构建器发行版导入');

  // 3. 写脚本并运行（目标：alpine:latest）
  await writeFile(join(TMP, 'install.sh'), script + '\n', 'utf8');
  console.log('运行构建器脚本（拉取 alpine:latest）...');
  r = await wslExec(['-d', BUILDER, '-u', 'root', '--', 'sh', wslPath(join(TMP, 'install.sh')), wslPath(TMP)], 600000);
  console.log(r.out.trim());
  if (r.code !== 0) {
    console.error('❌ 脚本失败:', r.err);
    pass = false;
  } else {
    // 4. 校验产物
    if (!existsSync(rootfsTar)) { console.error('❌ rootfs.tar 未产出'); pass = false; }
    else {
      const { stat } = await import('node:fs/promises');
      const st = await stat(rootfsTar);
      console.log(`✓ rootfs.tar: ${(st.size / 1048576).toFixed(1)}MB`);
    }
    if (existsSync(imgCfgPath)) {
      const cfg = JSON.parse(await readFile(imgCfgPath, 'utf8'));
      console.log(`✓ image-config.json: entrypoint=${JSON.stringify(cfg.Entrypoint || cfg.entrypoint || [])}`);
    } else {
      console.error('❌ image-config.json 未产出'); pass = false;
    }
  }
} catch (e) {
  console.error('❌ 慢路径测试异常:', e?.message || e);
  pass = false;
} finally {
  // 5. 清理（成功/失败/异常都要执行）
  await wslExec(['--unregister', BUILDER]);
  await unlink(rootfsTar).catch(() => {});
  await unlink(imgCfgPath).catch(() => {});
}

console.log(pass ? '✅ 慢路径端到端验证通过' : '❌ 验证失败');
process.exit(pass ? 0 : 1);
