// 探针 3：直连 OneBot WS 调 get_login_info —— 验证 QQ 到底登没登录
// 用法: node onebot-probe.mjs [host]（默认 127.0.0.1；WSL 直连 IP 用 `wsl -d napcat-dsh hostname -I` 查）
const HOST = process.argv[2] || '127.0.0.1';
const ws = new WebSocket(`ws://${HOST}:3001`);
const timeout = setTimeout(() => { console.log('TIMEOUT: 8 秒内未收到 get_login_info 响应'); process.exit(1); }, 8000);
ws.onopen = () => {
  ws.send(JSON.stringify({ action: 'get_login_info', echo: 'probe-login' }));
};
ws.onmessage = (ev) => {
  const msg = JSON.parse(String(ev.data));
  if (msg.echo === 'probe-login') {
    clearTimeout(timeout);
    if (msg.status === 'ok' && msg.data?.user_id) {
      console.log(`QQ 已登录: uin=${msg.data.user_id} 昵称=${msg.data.nickname}`);
    } else {
      console.log(`get_login_info 失败: ${JSON.stringify(msg).slice(0, 200)}`);
    }
    ws.close();
    process.exit(0);
  }
};
ws.onerror = (e) => { console.log('WS 连接失败:', e.message || e); process.exit(1); };
