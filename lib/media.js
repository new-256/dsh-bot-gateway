/**
 * @file media.js
 * @module bot-gateway/media
 * @description 多媒体入库与检索：把用户发来的图片/文档/语音/视频从平台 CDN 抓进
 *              该用户自己的工作区（沙箱内），按日期分区落盘 + 追加式 JSONL 索引。
 *
 *              为什么不用宿主 attachments 服务：那是 sha256 对象库，物理位置在
 *              dsh-home 内、受限人格的 workspace-write 沙箱之外 —— agent 读不到。
 *              落进用户文件夹后，agent 用自带工具即可自取：
 *                图片 → read_image（tool-fs 提供，走宿主 attachments 归一化）
 *                文档 → read / grep
 *                历史 → grep data/media/index.jsonl（字段 date/kind/name/note）
 *
 *              落盘布局（按月分区，避免单目录文件过多）：
 *                <workspace>/data/media/YYYY-MM/DD-HHmmss-<sha8>.<ext>
 *              索引（一行一条 JSON，只追加不改写）：
 *                <workspace>/data/media/index.jsonl
 *                {ts,date,time,kind,file,name,mime,bytes,sha,from,note}
 *
 *              规模特性：索引一条约 150-200B —— 10 万条 ≈ 18MB，grep 毫秒级；
 *              超过 10⁶ 条再换 SQLite FTS（见 SPEC §10）。内容寻址去重：同一
 *              文件重发不重复落盘，索引记引用。
 */

import { createHash } from 'node:crypto';
import { mkdir, writeFile, appendFile, stat, unlink, readdir } from 'node:fs/promises';
import { createReadStream, existsSync } from 'node:fs';
import { createInterface } from 'node:readline';
import { join } from 'node:path';

/** 平台媒体类型 → 中文标签 */
const KIND_LABEL = { image: '图片', file: '文档', record: '语音', video: '视频', other: '文件' };

/** MIME → 扩展名（缺扩展名时兜底） */
const MIME_EXT = {
  'image/jpeg': '.jpg', 'image/png': '.png', 'image/webp': '.webp', 'image/gif': '.gif',
  'image/bmp': '.bmp', 'audio/amr': '.amr', 'audio/silk': '.silk', 'audio/mpeg': '.mp3',
  'audio/ogg': '.ogg', 'audio/wav': '.wav', 'video/mp4': '.mp4', 'video/quicktime': '.mov',
  'application/pdf': '.pdf', 'text/plain': '.txt', 'application/zip': '.zip',
  'application/json': '.json', 'text/markdown': '.md', 'text/csv': '.csv',
};

/** read_image 能直接看的格式（其余图片只落盘不承诺可视） */
const VIEWABLE = new Set(['.png', '.jpg', '.jpeg', '.webp', '.gif']);

/** 文件名消毒：去路径分隔符与控制字符，限长 */
function safeName(name) {
  return String(name || '')
    .replace(/[\\/:*?"<>|\u0000-\u001f]/g, '_')
    .replace(/^\.+/, '_')
    .slice(0, 80);
}

/** 取扩展名：原名优先，其次 MIME，最后按类型兜底 */
function pickExt(name, mime, kind) {
  const m = /\.[a-zA-Z0-9]{1,8}$/.exec(String(name || ''));
  if (m) return m[0].toLowerCase();
  if (mime && MIME_EXT[mime.split(';')[0].trim().toLowerCase()]) return MIME_EXT[mime.split(';')[0].trim().toLowerCase()];
  if (kind === 'image') return '.jpg';
  if (kind === 'record') return '.amr';
  if (kind === 'video') return '.mp4';
  return '.bin';
}

function pad2(n) { return String(n).padStart(2, '0'); }

/** 人类可读体积 */
function human(bytes) {
  if (bytes < 1024) return `${bytes}B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(0)}KB`;
  return `${(bytes / 1048576).toFixed(1)}MB`;
}

export class MediaStore {
  /**
   * @param {object} deps
   * @param {object} deps.log - 日志器
   * @param {() => object} deps.getConfig - 取实时 media 配置（热重载后仍有效）
   * @param {Function} [deps.fetchImpl] - 注入 fetch（测试用）
   */
  constructor({ log, getConfig, fetchImpl }) {
    this.log = log;
    this.getConfig = getConfig || (() => ({}));
    this.fetchImpl = fetchImpl || ((...a) => fetch(...a));
    /** @type {Map<string, Map<string, object>>} dir → (sha → 已存条目) 去重缓存 */
    this._hashCache = new Map();
    /** @type {Map<string, number>} dir → 上次保留期清扫时间 */
    this._sweptAt = new Map();
  }

  cfg() {
    const c = this.getConfig() || {};
    return {
      enabled: c.enabled !== false,
      maxBytes: Number(c.maxBytes || 20 * 1024 * 1024),
      maxPerMessage: Number(c.maxPerMessage || 6),
      kinds: Array.isArray(c.kinds) && c.kinds.length ? c.kinds : ['image', 'file', 'record', 'video'],
      retentionDays: Number(c.retentionDays || 0),
      timeoutMs: Number(c.timeoutMs || 30000),
    };
  }

  mediaDir(workspaceDir) { return join(workspaceDir, 'data', 'media'); }
  indexPath(workspaceDir) { return join(this.mediaDir(workspaceDir), 'index.jsonl'); }

  /**
   * 入库一条消息携带的全部媒体。
   * @param {string} workspaceDir - 该用户工作区绝对路径
   * @param {Array<object>} items - [{kind,name,url,resolve?,size?,from?}]
   * @returns {Promise<{saved:Array,skipped:Array,brief:string}>}
   */
  async ingest(workspaceDir, items) {
    const cfg = this.cfg();
    const out = { saved: [], skipped: [], brief: '' };
    if (!cfg.enabled || !workspaceDir || !Array.isArray(items) || items.length === 0) return out;

    const dir = this.mediaDir(workspaceDir);
    try { await mkdir(dir, { recursive: true }); } catch (e) {
      this.log?.warn?.(`媒体目录创建失败 (${dir}): ${e.message}`);
      return out;
    }

    const list = items.slice(0, cfg.maxPerMessage);
    if (items.length > list.length) out.skipped.push({ name: `其余 ${items.length - list.length} 项`, reason: `单条消息上限 ${cfg.maxPerMessage}` });

    for (const item of list) {
      const kind = cfg.kinds.includes(item.kind) ? item.kind : null;
      if (!kind) { out.skipped.push({ name: item.name || item.kind, reason: `类型 ${item.kind} 未开启` }); continue; }
      try {
        const rec = await this._fetchOne(workspaceDir, dir, { ...item, kind }, cfg);
        if (rec) out.saved.push(rec);
        else out.skipped.push({ name: item.name || KIND_LABEL[kind], reason: '无可用下载地址' });
      } catch (e) {
        out.skipped.push({ name: item.name || KIND_LABEL[kind], reason: e.message });
        this.log?.warn?.(`媒体入库失败 (${item.name || kind}): ${e.message}`);
      }
    }

    if (cfg.retentionDays > 0) this._maybeSweep(dir, cfg.retentionDays).catch(() => {});
    out.brief = this.briefOf(out.saved, out.skipped);
    return out;
  }

  /** 抓取单项：地址解析 → 限额下载 → 内容寻址去重 → 落盘 → 索引追加 */
  async _fetchOne(workspaceDir, dir, item, cfg) {
    let url = item.url || '';
    if (!url && typeof item.resolve === 'function') {
      try { url = (await item.resolve()) || ''; } catch { url = ''; }
    }
    if (!url || !/^https?:\/\//i.test(url)) return null;

    const ac = new AbortController();
    const guard = setTimeout(() => ac.abort(), cfg.timeoutMs);
    if (typeof guard.unref === 'function') guard.unref();
    let res;
    try {
      res = await this.fetchImpl(url, { signal: ac.signal, redirect: 'follow' });
    } finally { clearTimeout(guard); }
    if (!res || !res.ok) throw new Error(`下载失败 HTTP ${res?.status ?? '?'}`);

    const mime = String(res.headers?.get?.('content-type') || '').split(';')[0].trim().toLowerCase();
    const declared = Number(res.headers?.get?.('content-length') || 0);
    if (declared > cfg.maxBytes) throw new Error(`超过体积上限 ${human(cfg.maxBytes)}（声明 ${human(declared)}）`);

    const data = await this._readCapped(res, cfg.maxBytes);
    const sha = createHash('sha256').update(data).digest('hex');
    const sha8 = sha.slice(0, 8);

    // 内容寻址去重：同一文件重发 → 复用既有落盘，仅索引记一条引用
    const dup = await this._lookupHash(dir, sha);
    const now = new Date();
    const month = `${now.getFullYear()}-${pad2(now.getMonth() + 1)}`;
    const stamp = `${pad2(now.getDate())}-${pad2(now.getHours())}${pad2(now.getMinutes())}${pad2(now.getSeconds())}`;
    const ext = pickExt(item.name, mime, item.kind);

    let rel;
    if (dup) {
      rel = dup.file;
    } else {
      const monthDir = join(dir, month);
      await mkdir(monthDir, { recursive: true });
      const base = `${stamp}-${sha8}${ext}`;
      await writeFile(join(monthDir, base), data);
      rel = `data/media/${month}/${base}`;
    }

    const rec = {
      ts: now.toISOString(),
      date: now.toISOString().slice(0, 10),
      time: now.toTimeString().slice(0, 8),
      kind: item.kind,
      file: rel,
      name: safeName(item.name) || `${item.kind}${ext}`,
      mime: mime || '',
      bytes: data.length,
      sha: sha8,
      from: item.from || '',
      note: dup ? 'dup' : '',
    };
    await appendFile(this.indexPath(workspaceDir), `${JSON.stringify(rec)}\n`, 'utf8');
    this._hashCache.get(dir)?.set(sha, rec);
    return rec;
  }

  /** 流式读取并强制体积上限（避免声明缺失时被拖垮） */
  async _readCapped(res, maxBytes) {
    if (!res.body || typeof res.body.getReader !== 'function') {
      const buf = Buffer.from(await res.arrayBuffer());
      if (buf.length > maxBytes) throw new Error(`超过体积上限 ${human(maxBytes)}`);
      return buf;
    }
    const reader = res.body.getReader();
    const chunks = [];
    let total = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.length;
      if (total > maxBytes) {
        try { await reader.cancel(); } catch { /* ignore */ }
        throw new Error(`超过体积上限 ${human(maxBytes)}`);
      }
      chunks.push(Buffer.from(value));
    }
    return Buffer.concat(chunks);
  }

  /** 惰性载入 sha → 条目 去重表（流式读索引，不整本进内存） */
  async _lookupHash(dir, sha) {
    if (!this._hashCache.has(dir)) {
      const map = new Map();
      const idx = join(dir, 'index.jsonl');
      if (existsSync(idx)) {
        await new Promise((resolve) => {
          const rl = createInterface({ input: createReadStream(idx, 'utf8'), crlfDelay: Infinity });
          rl.on('line', (line) => {
            if (!line.trim()) return;
            try { const r = JSON.parse(line); if (r.sha && !map.has(r.sha)) map.set(r.sha, r); } catch { /* 跳过坏行 */ }
          });
          rl.on('close', resolve);
          rl.on('error', resolve);
        });
      }
      this._hashCache.set(dir, map);
    }
    return this._hashCache.get(dir).get(sha) || null;
  }

  /**
   * 检索历史媒体（面板与诊断用；agent 侧直接 grep 索引即可）。
   * @param {string} workspaceDir
   * @param {object} filter - {kind,date,query,limit}
   * @returns {Promise<Array<object>>} 最新在前
   */
  async search(workspaceDir, { kind = '', date = '', query = '', limit = 50 } = {}) {
    const idx = this.indexPath(workspaceDir);
    if (!existsSync(idx)) return [];
    const q = String(query || '').toLowerCase();
    const hits = [];
    await new Promise((resolve) => {
      const rl = createInterface({ input: createReadStream(idx, 'utf8'), crlfDelay: Infinity });
      rl.on('line', (line) => {
        if (!line.trim()) return;
        let r; try { r = JSON.parse(line); } catch { return; }
        if (kind && r.kind !== kind) return;
        if (date && !String(r.date || '').startsWith(date)) return;
        if (q && !`${r.name} ${r.file} ${r.from} ${r.mime}`.toLowerCase().includes(q)) return;
        hits.push(r);
        if (hits.length > limit * 4) hits.splice(0, hits.length - limit * 2); // 环形收敛，保尾部
      });
      rl.on('close', resolve);
      rl.on('error', resolve);
    });
    return hits.slice(-limit).reverse();
  }

  /** 保留期清扫（retentionDays>0 才启用，每目录最多每小时一次） */
  async _maybeSweep(dir, days) {
    if (Date.now() - (this._sweptAt.get(dir) || 0) < 3600_000) return;
    this._sweptAt.set(dir, Date.now());
    const cutoff = Date.now() - days * 86400_000;
    let removed = 0;
    let months = [];
    try { months = (await readdir(dir, { withFileTypes: true })).filter((d) => d.isDirectory()).map((d) => d.name); } catch { return; }
    for (const m of months) {
      let files = [];
      try { files = await readdir(join(dir, m)); } catch { continue; }
      for (const f of files) {
        const p = join(dir, m, f);
        try {
          const st = await stat(p);
          if (st.mtimeMs < cutoff) { await unlink(p); removed++; }
        } catch { /* ignore */ }
      }
    }
    if (removed > 0) {
      this.log?.info?.(`媒体保留期清扫：删除 ${removed} 个超过 ${days} 天的文件（${dir}）`);
      try {
        await appendFile(join(dir, 'index.jsonl'),
          `${JSON.stringify({ ts: new Date().toISOString(), date: new Date().toISOString().slice(0, 10), kind: 'sweep', file: '', name: `清扫 ${removed} 项`, bytes: 0, sha: '', note: `retention=${days}d` })}\n`, 'utf8');
      } catch { /* ignore */ }
    }
  }

  /**
   * 生成给 agent 的媒体说明（拼进本轮 prompt；不发给用户）。
   * 只给相对路径 + 可用操作，agent 自己决定看不看。
   */
  briefOf(saved, skipped) {
    if ((!saved || saved.length === 0) && (!skipped || skipped.length === 0)) return '';
    const lines = [];
    for (const r of saved) {
      const label = KIND_LABEL[r.kind] || KIND_LABEL.other;
      const ext = (/\.[a-z0-9]+$/i.exec(r.file) || [''])[0].toLowerCase();
      let how = '';
      if (r.kind === 'image') how = VIEWABLE.has(ext) ? '（read_image 可直接查看）' : '（格式特殊，read_image 可能不支持）';
      else if (r.kind === 'record') how = '（语音文件；当前无自动转写，需要内容就问用户）';
      else if (r.kind === 'video') how = '（视频文件；不能直接理解画面）';
      else how = '（文本类可用 read 打开）';
      lines.push(`- ${label} ${r.file}${r.name ? `「${r.name}」` : ''} ${human(r.bytes)}${how}`);
    }
    for (const s of skipped) lines.push(`- 未入库：${s.name}（${s.reason}）`);
    return `（用户本轮附带媒体，已存入本工作区：\n${lines.join('\n')}\n`
      + '需要时自行打开；不要向用户念路径。检索历史媒体：grep data/media/index.jsonl（字段 date/kind/name/mime/file，一行一条，最新在末尾）。）\n';
  }
}
