// 探针 7：从表情包库直发一张图给用户（验证 memes 产物 + 图片链路）
// 用法: node meme-send-probe.mjs <host> <targetQQ> <图片路径>
const [host, target, imgPath] = process.argv.slice(2);
const { readFile } = await import('node:fs/promises');
const buf = await readFile(imgPath);
const ws = new WebSocket(`ws://${host}:3001`);
const timeout = setTimeout(() => { console.log('TIMEOUT'); process.exit(1); }, 30000);
ws.onopen = () => {
  ws.send(JSON.stringify({
    action: 'send_private_msg',
    params: { user_id: Number(target), message: [{ type: 'image', data: { file: `base64://${buf.toString('base64')}` } }] },
    echo: 'meme-send',
  }));
};
ws.onmessage = (ev) => {
  const msg = JSON.parse(String(ev.data));
  if (msg.echo === 'meme-send') {
    clearTimeout(timeout);
    console.log(`send: status=${msg.status} retcode=${msg.retcode} message_id=${msg.data?.message_id}`);
    ws.close(); process.exit(0);
  }
};
ws.onerror = () => { console.log('WS 连接失败'); process.exit(1); };
