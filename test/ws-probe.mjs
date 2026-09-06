// 手动测试 OneBot WS 连接
const url = process.argv[2] || 'ws://127.0.0.1:3001';
const { homedir } = await import('node:os');
const appData = process.env.APPDATA || (homedir() + '/AppData/Roaming');
const wsMod = await import(`file:///${appData.replaceAll('\\', '/').replaceAll(' ', '%20')}/DSH%20Desktop/backend/dsh/node_modules/@deepseek-ai/dsh/node_modules/ws/index.js`);
const WebSocket = wsMod.default || wsMod.WebSocket;
const ws = new WebSocket(url);
const timer = setTimeout(() => { console.log('TIMEOUT 无响应'); process.exit(1); }, 10000);
ws.on('open', () => console.log('✓ WS 已连接:', url));
ws.on('message', (d) => {
  clearTimeout(timer);
  console.log('收到消息:', d.toString().slice(0, 300));
  ws.close();
  process.exit(0);
});
ws.on('error', (e) => { console.log('✗ WS 错误:', e.message); process.exit(1); });
ws.on('close', (code, reason) => { console.log('连接关闭:', code, reason?.toString?.()); });
