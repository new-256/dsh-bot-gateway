/**
 * @file test/users-test.mjs
 * @description 用户档案与权限管理单元测试：UserStore（建档/文件夹供给/持久化/更新/
 *              档案读写）、人格表完整性、applySessionPolicy 会话事件、
 *              sanitizeFolderName 边界。零依赖，直接 node 运行。
 */

import { mkdtemp, rm, readFile, writeFile, mkdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { existsSync } from 'node:fs';
import { strict as assert } from 'node:assert';

import {
  UserStore, PERSONAS, DEFAULT_PERSONA, applySessionPolicy, sanitizeFolderName,
} from '../lib/users.js?v=63';
import { RULEBOOK_VERSION, RULEBOOK_MARKER } from '../lib/rulebook.js?v=63';

const results = [];
async function test(name, fn) {
  try { await fn(); results.push(`✓ ${name}`); }
  catch (e) { results.push(`✗ ${name}: ${e.message}`); process.exitCode = 1; }
}

const dir = await mkdtemp(join(tmpdir(), 'bg-users-'));
const usersPath = join(dir, 'users.json');
const usersRoot = join(dir, 'users');
const log = { info() {}, warn() {}, error() {} };

// ---------- 1. 人格表完整性 ----------
await test('人格表：六人格齐备且沙箱模式合法', () => {
  for (const id of ['jubensha', 'minigame', 'companion', 'life', 'allround', 'admin']) {
    assert.ok(PERSONAS[id], `缺少人格 ${id}`);
    assert.ok(PERSONAS[id].label, `${id} 缺 label`);
    assert.ok(['read-only', 'workspace-write', 'danger-full-access'].includes(PERSONAS[id].sandbox), `${id} 沙箱模式非法`);
  }
  assert.equal(DEFAULT_PERSONA, 'allround');
  assert.equal(PERSONAS.admin.sandbox, 'danger-full-access', '全局管理员必须无沙箱');
  assert.equal(PERSONAS.companion.sandbox, 'workspace-write');
});

// ---------- 2. 建档与文件夹供给 ----------
let store;
await test('首触建档：记录 + 专用文件夹（PROFILE.md/data/skills/soul）', async () => {
  store = new UserStore({ usersPath, usersRoot, log });
  await store.init();
  const rec = await store.ensureUser({ chatKey: 'onebot11:874207842', source: 'onebot11', account: '874207842', userName: '测试用户' });
  assert.equal(rec.persona, DEFAULT_PERSONA);
  assert.equal(rec.blocked, false);
  assert.equal(rec.folder, 'onebot11-874207842', 'chatKey 冒号应折叠为横杠');
  const d = join(usersRoot, rec.folder);
  assert.ok(existsSync(join(d, 'PROFILE.md')), 'PROFILE.md 未供给');
  assert.ok(existsSync(join(d, 'data', 'README.md')), 'data/ 未供给');
  assert.ok(existsSync(join(d, 'skills', 'README.md')), 'skills/ 未供给');
  assert.ok(existsSync(join(d, 'soul', 'soul.md')), 'soul/soul.md 未供给');
  assert.ok(existsSync(join(d, 'soul', 'moments.md')), 'soul/moments.md 未供给');
  assert.ok(existsSync(join(d, 'data', 'logbook.md')), 'data/logbook.md 对话日志未供给');
  const lb = await readFile(join(d, 'data', 'logbook.md'), 'utf8');
  assert.ok(lb.includes('# LOGBOOK'), 'logbook 模板头缺失');
  assert.ok(existsSync(join(d, 'data', 'focus.md')), 'data/focus.md 关注事项未供给');
  const fo = await readFile(join(d, 'data', 'focus.md'), 'utf8');
  assert.ok(fo.includes('# FOCUS') && fo.includes('热度'), 'focus 模板头缺失');
  // 实时角色卡：默认=伴侣卡（建档即装，无待定调占位）
  assert.ok(existsSync(join(d, 'soul', '角色卡.md')), 'soul/角色卡.md 未供给');
  const card = await readFile(join(d, 'soul', '角色卡.md'), 'utf8');
  assert.ok(card.includes('# 伴侣') && card.includes('性格基调'), '默认角色卡应为伴侣卡');
  assert.ok(!card.includes('待定调'), '默认卡不应保留待定调占位');
  assert.equal(await store.readCard(rec.chatKey), card, 'readCard 应返回角色卡内容');
  // 内置角色卡库：cards/ 十张预设卡（默认伴侣 + 点名角色零调研整卡装载）
  const libNames = ['伴侣', '学习导师', '毒舌损友', '温柔陪伴', '生活管家', '游戏主持', '职场军师', '健身教练', '技术搭档', '儿童模式'];
  for (const n of libNames) {
    assert.ok(existsSync(join(d, 'cards', `${n}.md`)), `cards/${n}.md 未播种`);
  }
  const partnerLib = await readFile(join(d, 'cards', '伴侣.md'), 'utf8');
  assert.ok(partnerLib.includes('恋人') && partnerLib.includes('雷区'), '伴侣库卡缺失关键段');
  const tutorCard = await readFile(join(d, 'cards', '学习导师.md'), 'utf8');
  assert.ok(tutorCard.includes('性格基调') && tutorCard.includes('雷区'), '预设卡应与角色卡同构');
  // 幂等保护：用户自定义/模型创作过的卡不被重复播种覆盖
  await writeFile(join(d, 'cards', '学习导师.md'), '# 自定义导师卡', 'utf8');
  await store.ensureUser({ chatKey: rec.chatKey, source: 'onebot11', account: '874207842' });
  const keptCard = await readFile(join(d, 'cards', '学习导师.md'), 'utf8');
  assert.ok(keptCard.includes('自定义导师卡'), '重复播种不应覆盖自定义卡');
  const profile = await readFile(join(d, 'PROFILE.md'), 'utf8');
  assert.ok(profile.includes('874207842'), '档案应含账号');
  assert.ok(profile.includes('全能助手'), '档案应含默认人格名');
  const soul = await readFile(join(d, 'soul', 'soul.md'), 'utf8');
  assert.ok(soul.includes('# SOUL') && soul.includes('情感基调'), '灵魂档案模板缺失关键段');
});

await test('幂等：二次 ensureUser 不重建不重复建档', async () => {
  const before = await readFile(usersPath, 'utf8');
  const rec2 = await store.ensureUser({ chatKey: 'onebot11:874207842', source: 'onebot11', account: '874207842' });
  assert.equal(rec2.folder, 'onebot11-874207842');
  const after = JSON.parse(await readFile(usersPath, 'utf8'));
  const keys = Object.keys(after.users);
  assert.equal(keys.length, 1, '用户数应仍为 1');
  assert.ok(rec2.lastActiveAt >= rec2.createdAt);
  // 手写覆盖 PROFILE.md 后再次 ensure 不应重置内容
  await writeFile(join(usersRoot, rec2.folder, 'PROFILE.md'), '# 自定义档案', 'utf8');
  await store.ensureUser({ chatKey: 'onebot11:874207842', source: 'onebot11', account: '874207842' });
  const prof = await readFile(join(usersRoot, rec2.folder, 'PROFILE.md'), 'utf8');
  assert.equal(prof, '# 自定义档案', '已存在的档案不应被覆盖');
});

// ---------- 3. 持久化与重载 ----------
await test('users.json 持久化 → 新实例重载可见（含老记录 model 字段补齐）', async () => {
  await store.update('onebot11:874207842', { persona: 'companion', displayName: '老朋友' });
  // 手工去掉 model 字段模拟老版本记录
  const raw = JSON.parse(await readFile(usersPath, 'utf8'));
  delete raw.users['onebot11:874207842'].model;
  await writeFile(usersPath, JSON.stringify(raw), 'utf8');
  const store2 = new UserStore({ usersPath, usersRoot, log });
  await store2.init();
  const rec = store2.get('onebot11:874207842');
  assert.equal(rec.persona, 'companion');
  assert.equal(rec.displayName, '老朋友');
  assert.deepEqual(rec.model, { provider: '', model: '' }, '老记录应补齐空 model（跟随全局）');
  assert.equal(rec.policyApplied, null, '人格切换后 policyApplied 应被重置');
});

// ---------- 4. 更新校验 ----------
await test('update 校验：未知人格拒绝，封禁可切换，模型成对校验', async () => {
  await assert.rejects(() => store.update('onebot11:874207842', { persona: 'hacker' }), /未知人格/);
  await assert.rejects(() => store.update('nobody:key', { blocked: true }), /不存在/);
  // 模型半选拒绝：只填 provider 或只填 model
  await assert.rejects(() => store.update('onebot11:874207842', { model: { provider: 'x', model: '' } }), /成对/);
  await assert.rejects(() => store.update('onebot11:874207842', { model: { provider: '', model: 'y' } }), /成对/);
  const recM = await store.update('onebot11:874207842', { model: { provider: 'agentrouter', model: 'glm-5.3' } });
  assert.deepEqual(recM.model, { provider: 'agentrouter', model: 'glm-5.3' });
  const cleared = await store.update('onebot11:874207842', { model: { provider: '', model: '' } });
  assert.deepEqual(cleared.model, { provider: '', model: '' }, '清空模型 = 跟随全局默认');
  const rec = await store.update('onebot11:874207842', { blocked: true });
  assert.equal(rec.blocked, true);
  await store.update('onebot11:874207842', { blocked: false });
});

// ---------- 5. 档案读写 ----------
await test('档案读写回环 + 上限保护', async () => {
  await store.writeProfile('onebot11:874207842', '# 档案\n- 喜欢猫');
  const c = await store.readProfile('onebot11:874207842');
  assert.ok(c.includes('喜欢猫'));
  await assert.rejects(() => store.writeProfile('onebot11:874207842', 'x'.repeat(300000)), /256KB/);
  await assert.rejects(() => store.readProfile('nobody:1'), /不存在/);
});

// ---------- 6. applySessionPolicy ----------
await test('applySessionPolicy：追加 sandbox/mode + approval/policy 事件', () => {
  const events = [];
  const session = { append(type, data) { events.push({ type, data }); } };
  const ok = applySessionPolicy(session, { sandbox: 'workspace-write', approval: 'never' });
  assert.equal(ok, true);
  assert.equal(events.length, 2);
  assert.deepEqual(events[0], { type: 'sandbox/mode', data: { mode: 'workspace-write' } });
  assert.deepEqual(events[1], { type: 'approval/policy', data: { policy: 'never' } });
});

await test('applySessionPolicy：非法值与坏 session 拒绝', () => {
  assert.equal(applySessionPolicy(null, { sandbox: 'workspace-write' }), false);
  assert.equal(applySessionPolicy({}, { sandbox: 'workspace-write' }), false);
  assert.equal(applySessionPolicy({ append() {} }, { sandbox: 'root' }), false);
  assert.equal(applySessionPolicy({ append() {} }, { sandbox: 'read-only', approval: 'maybe' }), false);
  assert.equal(applySessionPolicy({ append() { throw new Error('boom'); } }, { sandbox: 'read-only' }), false);
});

// ---------- 7. sanitizeFolderName 边界 ----------
await test('sanitizeFolderName：非法字符折叠、超长截断、空值兜底', () => {
  assert.equal(sanitizeFolderName('onebot11:874207842'), 'onebot11-874207842');
  assert.equal(sanitizeFolderName('a/b\\c:d*e?f"g<h>i|j'), 'a-b-c-d-e-f-g-h-i-j');
  assert.equal(sanitizeFolderName('..hidden..'), 'hidden');
  assert.equal(sanitizeFolderName('中文用户-测试'), '中文用户-测试', '中文应保留');
  assert.ok(sanitizeFolderName('x'.repeat(100)).length <= 64);
  const fallback = sanitizeFolderName('///:::');
  assert.ok(fallback.startsWith('u'), `空折叠应兜底为哈希名: ${fallback}`);
});

// ---------- 8. defaultPersona 配置 ----------
await test('defaultPersona 配置：新用户按配置建档', async () => {
  const store3 = new UserStore({ usersPath: join(dir, 'u2.json'), usersRoot: join(dir, 'u2root'), defaultPersona: 'companion', log });
  await store3.init();
  const rec = await store3.ensureUser({ chatKey: 'telegram:999', source: 'telegram', account: '999' });
  assert.equal(rec.persona, 'companion');
  const store4 = new UserStore({ usersPath: join(dir, 'u3.json'), usersRoot: join(dir, 'u3root'), defaultPersona: 'bogus', log });
  await store4.init();
  const rec4 = await store4.ensureUser({ chatKey: 'telegram:888', source: 'telegram', account: '888' });
  assert.equal(rec4.persona, DEFAULT_PERSONA, '非法默认人格回退 allround');
});

// ---------- 9. 群聊键与多用户互不干扰 ----------
await test('群聊与多用户：独立文件夹，互不串扰', async () => {
  await store.ensureUser({ chatKey: 'onebot11:88888', source: 'onebot11', account: '88888', isGroup: true });
  const a = store.get('onebot11:874207842');
  const g = store.get('onebot11:88888');
  assert.notEqual(a.folder, g.folder);
  assert.equal(g.isGroup, true);
  const list = store.list();
  assert.equal(list.length, 2);
});

// ---------- 10. users.json 损坏容错 ----------
await test('users.json 损坏 → 空表不抛错', async () => {
  await writeFile(join(dir, 'bad.json'), '{broken json', 'utf8');
  const store5 = new UserStore({ usersPath: join(dir, 'bad.json'), usersRoot: join(dir, 'badroot'), log });
  await store5.init();
  assert.equal(store5.list().length, 0);
});

// ---------- 11. 自定义数据根目录（users.dataRoot） ----------
await test('dataRoot 自定义：用户文件夹落在指定根目录', async () => {
  const customRoot = join(dir, 'custom-root');
  const store6 = new UserStore({ usersPath: join(dir, 'u6.json'), usersRoot: customRoot, log });
  await store6.init();
  const rec = await store6.ensureUser({ chatKey: 'feishu:ou-123', source: 'feishu', account: 'ou-123' });
  assert.equal(join(customRoot, rec.folder), store6.userDir(rec));
  assert.ok(existsSync(join(customRoot, rec.folder, 'PROFILE.md')), '自定义根目录下档案未供给');
  assert.ok(existsSync(join(customRoot, rec.folder, 'soul', 'soul.md')), '自定义根目录下灵魂档案未供给');
});

// ---------- 12. seedWorkspace 任意目录播种（历史粘性工作区） ----------
await test('seedWorkspace：向任意目录幂等播种（含 soul）', async () => {
  const ws = join(dir, 'legacy-workspace');
  const rec = store.get('onebot11:874207842');
  await mkdir(ws, { recursive: true });
  await writeFile(join(ws, 'PROFILE.md'), '# 已有档案', 'utf8');
  assert.equal(await store.seedWorkspace(ws, rec), true);
  assert.ok(existsSync(join(ws, 'data', 'README.md')), 'data 未播种');
  assert.ok(existsSync(join(ws, 'skills', 'README.md')), 'skills 未播种');
  assert.ok(existsSync(join(ws, 'soul', 'soul.md')), 'soul 未播种');
  const kept = await readFile(join(ws, 'PROFILE.md'), 'utf8');
  assert.equal(kept, '# 已有档案', '已存在的档案不应被覆盖');
  assert.equal(await store.seedWorkspace(ws, rec), true, '重复播种应幂等成功');
  // AGENTS.md 规则手册：DSH 原生工作区指令（版本门控重写）
  const agentsMd = join(ws, 'AGENTS.md');
  assert.ok(existsSync(agentsMd), 'AGENTS.md 未播种');
  const rb1 = await readFile(agentsMd, 'utf8');
  assert.ok(rb1.includes(RULEBOOK_MARKER(RULEBOOK_VERSION)), 'AGENTS.md 应带当前版本标记');
  assert.ok(rb1.includes('像朋友') && rb1.includes('交付物发送'), 'AGENTS.md 应含核心规则');
  // 同版本幂等：手工内容不覆盖
  await writeFile(agentsMd, rb1.replace('# 工作区规则', '# 工作区规则（手工微调）'), 'utf8');
  await store.seedWorkspace(ws, rec);
  assert.ok((await readFile(agentsMd, 'utf8')).includes('手工微调'), '同版本重播不应覆盖 AGENTS.md');
  // 旧版本 → 重写为新版
  await writeFile(agentsMd, rb1.replace(`gateway-rulebook: v${RULEBOOK_VERSION}`, 'gateway-rulebook: v0'), 'utf8');
  await store.seedWorkspace(ws, rec);
  const rb2 = await readFile(agentsMd, 'utf8');
  assert.ok(rb2.includes(RULEBOOK_MARKER(RULEBOOK_VERSION)) && !rb2.includes('v0 -->'), '版本落后应重写');
});

// ---------- 清理 ----------
await rm(dir, { recursive: true, force: true });

console.log('\n===== 用户档案与权限测试 =====');
for (const r of results) console.log(r);
const failed = results.filter((r) => r.startsWith('✗')).length;
console.log(`\n${results.length - failed}/${results.length} 通过`);
if (failed > 0) process.exit(1);
