import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { config, isJellyfinConfigured } from './config.js';
import { buildDirectUrl } from './jellyfin.js';
import { getChannelSchedule } from './scheduler.js';

/**
 * Idle look-ahead pre-encoder.
 * - Runs ONLY when activeViewers === 0 (aborts immediately the moment a viewer tunes in).
 * - Converts upcoming movies (first) and TV episodes into browser-native fast-start H.264/AAC MP4s
 *   in PREENCODE_DIR — leaving original library files completely untouched.
 * - H.264 originals are remuxed (-c:v copy) in seconds; HEVC/AV1 transcode with libx264 veryfast.
 * - Enforces a configurable disk cap (default 50 GB) with oldest-file eviction.
 */
class IdlePreEncoder {
  constructor() {
    this.activeProc = null;
    this.activeItem = null;
    this.timer = null;
    this.getChannelsFn = () => [];
    this.getActiveViewersFn = () => 0;
    this.failedIds = new Set();
    this.ffmpegPath = null;
  }

  get enabled() {
    return Boolean(config.preencodeEnabled && config.preencodeDir && isJellyfinConfigured() && this.ffmpegPath);
  }

  cachePathFor(itemId, low = false) {
    return path.join(config.preencodeDir, `${itemId}${low ? '-low' : ''}.mp4`);
  }

  hasCached(itemId) {
    if (!config.preencodeEnabled || !config.preencodeDir || !itemId) return false;
    try {
      const st = fs.statSync(this.cachePathFor(itemId, false));
      return st.isFile() && st.size > 1024 * 1024; // > 1 MB
    } catch {
      return false;
    }
  }

  hasLowCached(itemId) {
    if (!config.preencodeEnabled || !config.preencodeDir || !itemId) return false;
    try {
      const st = fs.statSync(this.cachePathFor(itemId, true));
      return st.isFile() && st.size > 512 * 1024; // > 512 KB
    } catch {
      return false;
    }
  }

  async start({ getChannels, getActiveViewers }) {
    this.getChannelsFn = getChannels;
    this.getActiveViewersFn = getActiveViewers;

    if (!config.preencodeEnabled) return;
    if (!fs.existsSync(config.preencodeFfmpeg)) {
      this.ffmpegPath = null;
      return;
    }
    this.ffmpegPath = config.preencodeFfmpeg;

    try {
      await fsp.mkdir(config.preencodeDir, { recursive: true });
      // Clean up any leftover .tmp files from a prior restart
      const files = await fsp.readdir(config.preencodeDir);
      for (const f of files) {
        if (f.endsWith('.tmp')) {
          await fsp.unlink(path.join(config.preencodeDir, f)).catch(() => {});
        }
      }
    } catch {
      this.ffmpegPath = null;
      return;
    }

    this.timer = setInterval(() => this.tick(), 60_000);
    if (this.timer.unref) this.timer.unref();
    // Kick off first check 20s after boot
    setTimeout(() => this.tick(), 20_000).unref?.();
  }

  onViewerCountChange(count) {
    if (count > 0 && this.activeProc) {
      this.abortActive();
    }
  }

  abortActive() {
    if (!this.activeProc) return;
    const proc = this.activeProc;
    const tmpFile = this.activeItem ? `${this.cachePathFor(this.activeItem.id)}.tmp` : null;
    this.activeProc = null;
    this.activeItem = null;
    try {
      proc.kill('SIGKILL');
    } catch {}
    if (tmpFile) {
      setTimeout(() => fsp.unlink(tmpFile).catch(() => {}), 500).unref?.();
    }
  }

  async getCacheStats() {
    try {
      const files = await fsp.readdir(config.preencodeDir);
      const entries = [];
      let totalBytes = 0;
      for (const f of files) {
        if (!f.endsWith('.mp4')) continue;
        const full = path.join(config.preencodeDir, f);
        try {
          const st = await fsp.stat(full);
          totalBytes += st.size;
          entries.push({ full, size: st.size, mtimeMs: st.mtimeMs });
        } catch {}
      }
      return { count: entries.length, totalBytes, entries };
    } catch {
      return { count: 0, totalBytes: 0, entries: [] };
    }
  }

  async enforceCap() {
    const maxBytes = config.preencodeMaxGB * 1024 * 1024 * 1024;
    const stats = await this.getCacheStats();
    if (stats.totalBytes <= maxBytes) return;
    // Evict oldest files first
    stats.entries.sort((a, b) => a.mtimeMs - b.mtimeMs);
    let current = stats.totalBytes;
    for (const e of stats.entries) {
      if (current <= maxBytes * 0.9) break;
      await fsp.unlink(e.full).catch(() => {});
      current -= e.size;
    }
  }

  pickNextCandidate() {
    const channels = this.getChannelsFn();
    if (!channels || channels.length === 0) return null;
    const nowMs = Date.now();
    const candidates = [];
    const seen = new Set();

    for (const ch of channels) {
      const sched = getChannelSchedule(ch, nowMs, 4);
      if (!sched) continue;
      for (const slot of [sched.now, ...(sched.upcoming || [])]) {
        if (!slot || seen.has(slot.id)) continue;
        seen.add(slot.id);
        if (slot.directPlayable) continue;
        if (this.failedIds.has(slot.id)) continue;
        if (!this.hasCached(slot.id)) {
          candidates.push({ ...slot, _low: false });
        } else if (!this.hasLowCached(slot.id) && slot.type === 'Movie') {
          // Second pass: pre-encode a 480p @ 1 Mbps backup copy for instant zero-CPU fallback
          candidates.push({ ...slot, _low: true });
        }
      }
    }

    if (candidates.length === 0) return null;
    // Prioritize main 720p Movies first, then main TV, then 480p Movie backups
    candidates.sort((a, b) => {
      const aPri = a._low ? 2 : a.type === 'Movie' ? 0 : 1;
      const bPri = b._low ? 2 : b.type === 'Movie' ? 0 : 1;
      if (aPri !== bPri) return aPri - bPri;
      return (a.startMs || 0) - (b.startMs || 0);
    });
    return candidates[0];
  }

  async tick() {
    if (!this.enabled) return;
    if (this.activeProc) return;
    if (this.getActiveViewersFn() > 0) return;

    await this.enforceCap();
    const item = this.pickNextCandidate();
    if (!item) return;

    this.encodeItem(item);
  }

  encodeItem(item) {
    if (this.getActiveViewersFn() > 0) return;
    const isLow = Boolean(item._low);
    const outFinal = this.cachePathFor(item.id, isLow);
    const outTmp = `${outFinal}.tmp`;
    const inputUrl = buildDirectUrl(item.id);

    const args = ['-hide_banner', '-loglevel', 'error', '-y', '-i', inputUrl];
    args.push('-map', '0:v:0');
    if (typeof item.audioStreamIndex === 'number') {
      args.push('-map', `0:${item.audioStreamIndex}`);
    } else {
      args.push('-map', '0:a:0?');
    }
    args.push('-sn');

    if (isLow) {
      // Lightweight 480p @ 1 Mbps anti-buffer backup
      args.push(
        '-c:v', 'libx264',
        '-preset', 'superfast',
        '-crf', '26',
        '-maxrate', '1M',
        '-bufsize', '2M',
        '-vf', 'scale=min(854\\,iw):-2',
        '-pix_fmt', 'yuv420p'
      );
    } else {
      // Smooth, compact 720p @ 2.5 Mbps H.264 (never dumps bloated 20+ GB remuxes)
      args.push(
        '-c:v', 'libx264',
        '-preset', 'superfast',
        '-crf', '23',
        '-maxrate', '2500k',
        '-bufsize', '5000k',
        '-vf', 'scale=min(1280\\,iw):-2',
        '-pix_fmt', 'yuv420p'
      );
    }

    args.push(
      '-c:a', 'aac',
      '-ac', '2',
      '-b:a', isLow ? '128k' : '160k',
      '-ar', '48000',
      '-movflags', '+faststart',
      '-f', 'mp4',
      outTmp
    );

    const proc = spawn(this.ffmpegPath, args, {
      stdio: 'ignore',
      windowsHide: true,
    });
    this.activeProc = proc;
    this.activeItem = { id: item.id, title: item.title, type: item.type, startedAt: Date.now() };

    proc.on('exit', async (code) => {
      const wasActive = this.activeProc === proc;
      if (wasActive) {
        this.activeProc = null;
        this.activeItem = null;
      }
      if (code === 0) {
        try {
          await fsp.rename(outTmp, outFinal);
          await this.enforceCap();
        } catch {
          await fsp.unlink(outTmp).catch(() => {});
        }
      } else {
        await fsp.unlink(outTmp).catch(() => {});
        // Only mark failed if we weren't intentionally aborted by a viewer tuning in
        if (wasActive && this.getActiveViewersFn() === 0) {
          this.failedIds.add(item.id);
        }
      }
    });

    proc.on('error', () => {
      if (this.activeProc === proc) {
        this.activeProc = null;
        this.activeItem = null;
      }
      this.failedIds.add(item.id);
    });
  }

  async getStatus() {
    const stats = await this.getCacheStats();
    return {
      enabled: this.enabled,
      dir: config.preencodeDir,
      maxGB: config.preencodeMaxGB,
      cachedCount: stats.count,
      cachedGB: Number((stats.totalBytes / (1024 * 1024 * 1024)).toFixed(2)),
      activeTitle: this.activeItem?.title || null,
    };
  }
}

export const preencoder = new IdlePreEncoder();
