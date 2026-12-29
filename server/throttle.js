import { config } from './config.js';

/**
 * Optional download auto-throttle for qBittorrent.
 * Set QBITTORRENT_URL (e.g. http://127.0.0.1:8080) in .env to enable.
 * When activeViewers > 0, turns on Alternative (slow) Speed Limits.
 * 30s after all viewers leave, restores full download speed.
 */
class DownloadThrottler {
  constructor() {
    this.url = (process.env.QBITTORRENT_URL || '').trim().replace(/\/+$/, '');
    this.user = (process.env.QBITTORRENT_USER || '').trim();
    this.pass = (process.env.QBITTORRENT_PASS || '').trim();
    this.throttled = false;
    this.restoreTimer = null;
    this.cookie = '';
  }

  get enabled() {
    return Boolean(this.url);
  }

  async ensureLogin() {
    if (!this.enabled || !this.user || !this.pass) return;
    const res = await fetch(`${this.url}/api/v2/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ username: this.user, password: this.pass }),
      signal: AbortSignal.timeout(4000),
    });
    const setCookie = res.headers.get('set-cookie');
    if (setCookie) this.cookie = setCookie.split(';')[0];
  }

  async setAltMode(enable) {
    if (!this.enabled) return;
    try {
      const headers = { 'Content-Type': 'application/x-www-form-urlencoded' };
      if (this.cookie) headers.Cookie = this.cookie;
      let res = await fetch(`${this.url}/api/v2/transfer/setSpeedLimitsMode`, {
        method: 'POST',
        headers,
        body: new URLSearchParams({ mode: enable ? '1' : '0' }),
        signal: AbortSignal.timeout(4000),
      });
      if (res.status === 403 && this.user && this.pass) {
        await this.ensureLogin();
        if (this.cookie) headers.Cookie = this.cookie;
        await fetch(`${this.url}/api/v2/transfer/setSpeedLimitsMode`, {
          method: 'POST',
          headers,
          body: new URLSearchParams({ mode: enable ? '1' : '0' }),
          signal: AbortSignal.timeout(4000),
        });
      }
      this.throttled = enable;
    } catch {
      // Non-fatal if downloader isn't running
    }
  }

  onViewerCountChange(count) {
    if (!this.enabled) return;
    if (count > 0) {
      if (this.restoreTimer) {
        clearTimeout(this.restoreTimer);
        this.restoreTimer = null;
      }
      if (!this.throttled) {
        this.setAltMode(true);
      }
    } else if (this.throttled && !this.restoreTimer) {
      this.restoreTimer = setTimeout(() => {
        this.restoreTimer = null;
        this.setAltMode(false);
      }, 30_000);
      if (this.restoreTimer.unref) this.restoreTimer.unref();
    }
  }
}

export const throttler = new DownloadThrottler();
