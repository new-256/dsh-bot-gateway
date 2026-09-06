// 探针：查询 NapCat WebUI 登录态（用插件自己的客户端，wsl 环境下用 localhost 直连）
import { NapCatClient } from '../lib/napcat.js?v=63';

const token = process.argv[2];
if (!token) { console.error('用法: node napcat-probe.mjs <token>'); process.exit(1); }

const client = new NapCatClient({ url: 'http://127.0.0.1:6099', token });
try {
  const st = await client.CheckLoginStatus();
  console.log('CheckLoginStatus:', JSON.stringify(st));
  if (st.isLogin) {
    console.log('QQ 登录态: 在线');
  } else {
    console.log('QQ 登录态: 掉线！这就是收不到消息的原因');
    const list = await client.GetQuickLoginList();
    console.log('快速登录列表:', JSON.stringify(list).slice(0, 300));
  }
} catch (e) {
  console.error('探测失败:', e.message);
  process.exit(1);
}
