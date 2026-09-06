// 探针：QQ NT 支持哪些经典 face ID（0-104）
// 方法：向机器人自己的 QQ（SELF_QQ，不骚扰真实用户）逐个发 [face id]，
// 再 get_msg 回读 —— face 段还在 = NT 支持；被 NapCat 丢弃/报错 = 不支持。
// 用法: node face-nt-probe.mjs [host]（默认 127.0.0.1；WSL 部署填 WSL IP）
// 输出: 每行 "id 支持情况"，末尾汇总 JS 数组字面量（可直接贴进 faces.js）。
const HOST = process.argv[2] || '127.0.0.1';
const SELF_QQ = Number(process.env.PROBE_SELF_QQ || 0);
const ws = new WebSocket(`ws://${HOST}:3001`);
let echoSeq = 0;
const pending = new Map();
const results = [];

ws.onmessage = (ev) => {
  const msg = JSON.parse(String(ev.data));
  const entry = pending.get(msg.echo);
  if (entry) { pending.delete(msg.echo); entry(msg); }
};

function call(action, params, timeoutMs = 8000) {
  return new Promise((resolve) => {
    const echo = `p${++echoSeq}`;
    const timer = setTimeout(() => { pending.delete(echo); resolve({ status: 'failed', error: 'timeout' }); }, timeoutMs);
    pending.set(echo, (m) => { clearTimeout(timer); resolve(m); });
    ws.send(JSON.stringify({ action, params, echo }));
  });
}

async function probeId(id) {
  const send = await call('send_private_msg', {
    user_id: SELF_QQ,
    message: [{ type: 'face', data: { id: String(id) } }],
  });
  if (send.status !== 'ok' || !send.data?.message_id) {
    return { id, ok: false, why: `send failed: ${send.message || send.error || JSON.stringify(send).slice(0, 80)}` };
  }
  const back = await call('get_msg', { message_id: send.data.message_id });
  if (back.status !== 'ok' || !Array.isArray(back.data?.message)) {
    return { id, ok: false, why: `get_msg failed: ${back.message || back.error || 'no data'}` };
  }
  const hasFace = back.data.message.some((seg) => seg.type === 'face' && String(seg.data?.id) === String(id));
  return { id, ok: hasFace, why: hasFace ? '' : 'face 段被丢弃（NT 不支持）' };
}

ws.onopen = async () => {
  console.log(`探测 0-104 经典 face ID（发往机器人自身 ${SELF_QQ}，host=${HOST}）...`);
  for (let id = 0; id <= 104; id++) {
    const r = await probeId(id);
    results.push(r);
    if (!r.ok) console.log(`  ✗ ${id}: ${r.why}`);
    await new Promise((res) => setTimeout(res, 120));
  }
  const supported = results.filter((r) => r.ok).map((r) => r.id);
  const unsupported = results.filter((r) => !r.ok).map((r) => r.id);
  console.log(`\n支持 ${supported.length} / 105：`);
  console.log('SUPPORTED = [' + supported.join(',') + '];');
  console.log('UNSUPPORTED = [' + unsupported.join(',') + '];');
  ws.close();
  process.exit(0);
};
ws.onerror = (e) => { console.log('WS 连接失败:', e.message || e, '（WSL IP 变了？`wsl -d napcat-dsh hostname -I` 查）'); process.exit(1); };
