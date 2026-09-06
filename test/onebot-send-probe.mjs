// 探针 4：通过 NapCat OneBot WS 给用户发测试消息（验证发送链路端到端）
const WS_IP = process.argv[2];
const TARGET_QQ = process.argv[3];
const TEXT = process.argv[4] || '测试';

const ws = new WebSocket(`ws://${WS_IP}:3001`);
const timeout = setTimeout(() => { console.log('TIMEOUT: 发送无响应'); process.exit(1); }, 10000);
ws.onopen = () => {
  ws.send(JSON.stringify({
    action: 'send_private_msg',
    params: { user_id: Number(TARGET_QQ), message: [{ type: 'text', data: { text: TEXT } }] },
    echo: 'probe-send',
  }));
};
ws.onmessage = (ev) => {
  const msg = JSON.parse(String(ev.data));
  if (msg.echo === 'probe-send') {
    clearTimeout(timeout);
    console.log(`发送结果: status=${msg.status} retcode=${msg.retcode} data=${JSON.stringify(msg.data)}`);
    ws.close();
    process.exit(msg.status === 'ok' ? 0 : 1);
  }
};
ws.onerror = () => { console.log('WS 连接失败'); process.exit(1); };
