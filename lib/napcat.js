/**
 * @file lib/napcat.js
 * @description NapCat WebUI API 客户端，负责登录凭证管理（Credential 1小时有效，401重登）、
 *              二维码获取与验证、快速登录功能。
 */

import { createHash } from 'node:crypto';
import { createLogger, fetchJson } from './util.js';

export class NapCatClient {
  /**
   * @param {object} options
   * @param {string} options.url - NapCat WebUI 基础 URL（例如 http://127.0.0.1:6099）
   * @param {string} options.token - NapCat WebUI Token
   * @param {function(string): Promise<string>} [options.resolveUrl] - 端点解析钩子
   *   （wsl 模式下把 127.0.0.1 改写为 WSL 虚拟机 IP，绕过不可靠的 localhost 转发中继）
   */
  constructor({ url, token, resolveUrl }) {
    this.baseUrl = (url || '').replace(/\/+$/, '');
    this.token = token || '';
    this.resolveUrl = typeof resolveUrl === 'function' ? resolveUrl : null;
    this.log = createLogger('napcat');
    this.credential = null;
    this.credentialExpiresAt = 0;
    // WebUI 鉴权协议代际：'legacy' = { token } 明文；'hashed' = { hash: sha256(token+".napcat") }
    this.authMode = 'legacy';
  }

  /**
   * 实际请求用的基础 URL（经 resolveUrl 解析；解析失败回落原 URL）
   */
  async effectiveBaseUrl() {
    if (!this.resolveUrl) return this.baseUrl;
    try {
      return (await this.resolveUrl(this.baseUrl)) || this.baseUrl;
    } catch {
      return this.baseUrl;
    }
  }

  get isConfigured() {
    return Boolean(this.baseUrl && this.token);
  }

  /**
   * 登录获取 WebUI Credential（自动兼容新旧两代鉴权协议）
   */
  async login() {
    if (!this.isConfigured) {
      throw new Error('NapCat WebUI 未配置 url 或 token');
    }

    // 新协议优先（NapCat ≥ 4.7.x），失败再回落旧协议
    const attempts = [
      {
        mode: 'hashed',
        body: { hash: createHash('sha256').update(this.token + '.napcat').digest('hex') },
      },
      { mode: 'legacy', body: { token: this.token } },
    ];

    let lastErr = null;
    for (const attempt of attempts) {
      try {
        const res = await fetchJson(`${await this.effectiveBaseUrl()}/api/auth/login`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(attempt.body),
          timeout: 5000,
          retries: 1,
        });

        if (res?.code === -1 || !res) {
          // 协议不匹配（如 token is empty / token is invalid），尝试下一种
          lastErr = new Error(`NapCat 登录失败(${attempt.mode}): ${JSON.stringify(res).slice(0, 120)}`);
          continue;
        }

        // 兼容 { code: 0, data: { Credential } } 或 { data: { Credential } } 或 { Credential }
        const cred = res?.data?.Credential || res?.Credential || res?.data?.credential || res?.credential;
        if (!cred) {
          lastErr = new Error(`NapCat 登录响应缺少 Credential: ${JSON.stringify(res).slice(0, 120)}`);
          continue;
        }

        this.credential = cred;
        this.authMode = attempt.mode;
        // 设置 50 分钟后过期（提前 10 分钟刷新）
        this.credentialExpiresAt = Date.now() + 50 * 60 * 1000;
        this.log.info(`NapCat WebUI 登录成功 (鉴权协议: ${attempt.mode})`);
        return cred;
      } catch (err) {
        lastErr = err;
      }
    }
    throw lastErr || new Error('NapCat WebUI 登录失败');
  }

  /**
   * 确保 Credential 有效，如果 401 则重试登录
   */
  async ensureCredential() {
    if (!this.credential || Date.now() >= this.credentialExpiresAt) {
      await this.login();
    }
    return this.credential;
  }

  /**
   * 带 Credential 的通用 API 请求
   */
  async request(path, body = {}) {
    if (!this.isConfigured) return null;

    let cred = await this.ensureCredential();
    const url = `${await this.effectiveBaseUrl()}${path}`;

    try {
      return await fetchJson(url, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Authorization': `Bearer ${cred}`,
        },
        body: JSON.stringify(body),
        timeout: 8000,
        retries: 1,
      });
    } catch (err) {
      // 401 错误重试一次登录
      if (err.status === 401) {
        this.log.warn('NapCat 凭证 401，尝试重新登录...');
        cred = await this.login();
        return await fetchJson(url, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'Authorization': `Bearer ${cred}`,
          },
          body: JSON.stringify(body),
          timeout: 8000,
          retries: 0,
        });
      }
      throw err;
    }
  }

  /**
   * 获取登录二维码 URL
   * @returns {Promise<{ qrcodeUrl: string } | null>}
   */
  async GetQQLoginQrcode() {
    const res = await this.request('/api/QQLogin/GetQQLoginQrcode');
    const qrcode = res?.data?.qrcode || res?.qrcode || res?.data?.url;
    return qrcode ? { qrcodeUrl: qrcode } : null;
  }

  /**
   * 检查登录状态
   * @returns {Promise<{ isLogin: boolean, qrcodeurl?: string, uin?: string }>}
   */
  async CheckLoginStatus() {
    const res = await this.request('/api/QQLogin/CheckLoginStatus');
    const data = res?.data || res || {};
    return {
      isLogin: Boolean(data.isLogin || data.login),
      qrcodeurl: data.qrcodeurl || data.qrcode,
      uin: data.uin ? String(data.uin) : undefined,
    };
  }

  /**
   * 获取快速登录账号列表
   * @returns {Promise<Array<{ uin: string, nickName?: string }>>}
   */
  async GetQuickLoginList() {
    const res = await this.request('/api/QQLogin/GetQuickLoginList');
    const list = res?.data || res || [];
    return Array.isArray(list) ? list.map((item) => {
      // 新版 NapCat 直接返回 UIN 字符串数组；旧版返回 { uin/qq, nickName } 对象
      if (typeof item === 'string' || typeof item === 'number') {
        return { uin: String(item), nickName: '' };
      }
      return {
        uin: String(item.uin || item.qq || ''),
        nickName: item.nickName || item.nickname || '',
      };
    }).filter((q) => q.uin) : [];
  }

  /**
   * 设置快速登录
   * @param {string|number} uin 
   */
  async SetQuickLogin(uin) {
    return await this.request('/api/QQLogin/SetQuickLogin', { uin: String(uin) });
  }
}
