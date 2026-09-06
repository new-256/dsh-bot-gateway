// 探针 5：直接调 NapCat upload_private_file 验证 base64 支持（发一个小 txt 给用户）
const HOST = process.argv[2] || '127.0.0.1';
const TARGET = process.argv[3];
const text = '文件链路测试：如果你在 QQ 上收到这个文件，说明机器人具备发文件能力。';
const b64 = Buffer.from(text, 'utf8').toString('base64');

const ws = new WebSocket(`ws://${HOST}:3001`);
const timeout = setTimeout(() => { console.log('TIMEOUT: 上传无响应'); process.exit(1); }, 20000);
ws.onopen = () => {
  ws.send(JSON.stringify({
    action: 'upload_private_file',
    params: { user_id: Number(TARGET), file: `base64://${b64}`, name: '文件链路测试.txt' },
    echo: 'probe-file',
  }));
};
ws.onmessage = (ev) => {
  const msg = JSON.parse(String(ev.data));
  if (msg.echo === 'probe-file') {
    clearTimeout(timeout);
    console.log(`upload_private_file: status=${msg.status} retcode=${msg.retcode} data=${JSON.stringify(msg.data)} msg=${JSON.stringify(msg.message || msg.wording || '').slice(0, 200)}`);
    ws.close();
    process.exit(0);
  }
};
ws.onerror = () => { console.log('WS 连接失败'); process.exit(1); };
