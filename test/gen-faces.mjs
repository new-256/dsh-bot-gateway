// 从 qface-pairs.txt（NapCat napcat.mjs 提取的 QFace 全表）生成 faces.js 的表段
// 用法: node gen-faces.mjs > faces-gen.txt
import { readFileSync } from 'node:fs';

const lines = readFileSync(new URL('./qface-pairs.txt', import.meta.url), 'utf8').split('\n').filter(Boolean);
const all = [];
for (const l of lines) {
  const m = /"QSid":"(\d+)","QDes":"\/([^"]+)"/.exec(l);
  if (!m) continue;
  all.push({ id: Number(m[1]), name: m[2] });
}

// 450+ 是 NT 新版同位替代组（撇嘴450/色451/微笑452…），入站保留、出站不用
const outboundBlock = all.filter((e) => e.id < 450);

// 出站白名单：模型可写的名字（经典位全部修正 + 高价值新表情精选）
const OUT_NAMES = new Set([
  '微笑', '撇嘴', '发呆', '得意', '流泪', '害羞', '闭嘴', '睡', '大哭', '尴尬',
  '发怒', '调皮', '呲牙', '惊讶', '难过', '酷', '抓狂', '吐', '偷笑', '可爱',
  '白眼', '傲慢', '饥饿', '困', '惊恐', '流汗', '憨笑', '悠闲', '奋斗', '咒骂',
  '疑问', '嘘', '晕', '折磨', '衰', '骷髅', '敲打', '再见', '擦汗', '抠鼻',
  '鼓掌', '糗大了', '坏笑', '哈欠', '鄙视', '委屈', '快哭了', '亲亲', '吓', '可怜',
  '蛋糕', '拥抱', '抱抱', '贴贴', '比心', '么么哒', '心动', '爱心', '心碎', '示爱',
  '爱情', '玫瑰', '凋谢', '咖啡', '月亮', '太阳', '赞', '胜利', '抱拳', 'OK',
  'NO', '差劲', '爱你', '发抖', '转圈', '挥手', '飞吻', '晚安', '笑哭', '大笑',
  'doge', '无语', '捂脸', 'emo', '裂开', '666', '点赞', '庆祝', '偷看', '吃瓜',
  '暗中观察', '让我康康', '脑阔疼', '生气', '摸鱼', '汪汪', '喵喵', '问号脸', '斜眼笑', '小纠结',
  '猪头',
]);
const nameById = new Map();
for (const e of all) if (!nameById.has(e.id)) nameById.set(e.id, e.name);

const out = [];
for (const e of outboundBlock) {
  if (OUT_NAMES.has(e.name)) out.push(e);
}
// 450+ 新代表情（名字与经典不冲突的精选）
for (const e of all) {
  if (e.id >= 450 && ['无语', '心动', '干饭'].includes(e.name)) out.push(e);
}
// 名字重复的（如 亲亲 360 与 左亲亲 109）只保第一次出现的白名单名
console.log('// ' + out.length + ' 个出站表情（名 → QSid，NapCat QFace 真值）');
let line = '  ';
for (const e of out) {
  const piece = `${e.name === 'NO' || e.name === 'OK' || e.name === 'emo' || e.name === 'doge' ? `'${e.name}'` : e.name}: ${e.id},`;
  if ((line + piece).length > 96) { console.log(line.trimEnd()); line = '  '; }
  line += piece + ' ';
}
if (line.trim()) console.log(line.trimEnd());
console.log('\n// 入站全表 ' + all.length + ' 项（QSid → 名，用户发的任何脸都转成名字）');
line = '  ';
for (const e of all) {
  const piece = `${e.id}: '${e.name}',`;
  if ((line + piece).length > 96) { console.log(line.trimEnd()); line = '  '; }
  line += piece + ' ';
}
if (line.trim()) console.log(line.trimEnd());
