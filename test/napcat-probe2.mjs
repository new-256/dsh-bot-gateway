// 探针 2：NapCat 快速登录列表 + 当前登录账号
import { NapCatClient } from '../lib/napcat.js?v=63';

const token = process.argv[2];
const client = new NapCatClient({ url: 'http://127.0.0.1:6099', token });
try {
  const list = await client.GetQuickLoginList();
  console.log('快速登录列表:', JSON.stringify(list));
  const st = await client.CheckLoginStatus();
  console.log('登录状态:', JSON.stringify(st));
} catch (e) {
  console.error('探测失败:', e.message);
  process.exit(1);
}
