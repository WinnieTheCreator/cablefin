import { config } from './config.js';
import { stopAbrEncodings } from './jellyfin.js';
import { throttler } from './throttle.js';
import { preencoder } from './preencode.js';

/**
 * Reference-counted viewer tracker for SHARED per-channel streams.
 * - Multiple viewers watching the same channel share ONE Jellyfin stream & disk read.
 * - Encodings are terminated only when the LAST viewer leaves that shared deviceId.
 * - Notifies the optional downloader throttler when activeViewers transitions 0 <-> >0.
 */
class ViewerTracker {
  constructor() {
    /** @type {Map<string, { clientId: string, channelId: string, deviceId: string, itemId: string, lastSeen: number }>} */
    this.sessions = new Map();
    this.timer = setInterval(() => this.sweepIdle(), 3000);
    if (this.timer.unref) this.timer.unref();
  }

  countByDeviceId(deviceId) {
    let n = 0;
    for (const s of this.sessions.values()) {
      if (s.deviceId === deviceId) n++;
    }
    return n;
  }

  async tune(clientId, channelId, deviceId, itemId) {
    const prev = this.sessions.get(clientId);
    this.sessions.set(clientId, {
      clientId,
      channelId,
      deviceId,
      itemId,
      lastSeen: Date.now(),
    });

    if (prev && prev.deviceId !== deviceId && this.countByDeviceId(prev.deviceId) === 0) {
      // Only stop the old stream when NO other viewer is still watching it
      await stopAbrEncodings(prev.deviceId);
    }
    throttler.onViewerCountChange(this.sessions.size);
    preencoder.onViewerCountChange(this.sessions.size);
  }

  heartbeat(clientId) {
    const s = this.sessions.get(clientId);
    if (!s) return false;
    s.lastSeen = Date.now();
    return true;
  }

  touchByDeviceId(deviceId) {
    const now = Date.now();
    let hit = false;
    for (const s of this.sessions.values()) {
      if (s.deviceId === deviceId) {
        s.lastSeen = now;
        hit = true;
      }
    }
    return hit;
  }

  async leave(clientId) {
    const s = this.sessions.get(clientId);
    if (!s) return;
    this.sessions.delete(clientId);
    if (this.countByDeviceId(s.deviceId) === 0) {
      await stopAbrEncodings(s.deviceId);
    }
    throttler.onViewerCountChange(this.sessions.size);
    preencoder.onViewerCountChange(this.sessions.size);
  }

  async sweepIdle() {
    const cutoff = Date.now() - config.idleTimeoutSec * 1000;
    const droppedDevices = new Set();
    for (const [clientId, s] of this.sessions.entries()) {
      if (s.lastSeen < cutoff) {
        this.sessions.delete(clientId);
        droppedDevices.add(s.deviceId);
      }
    }
    for (const deviceId of droppedDevices) {
      if (this.countByDeviceId(deviceId) === 0) {
        await stopAbrEncodings(deviceId);
      }
    }
    if (droppedDevices.size > 0) {
      throttler.onViewerCountChange(this.sessions.size);
      preencoder.onViewerCountChange(this.sessions.size);
    }
  }

  getActiveChannelCounts() {
    const counts = {};
    for (const s of this.sessions.values()) {
      counts[s.channelId] = (counts[s.channelId] || 0) + 1;
    }
    return counts;
  }

  getSummary() {
    return {
      activeViewers: this.sessions.size,
      activeChannels: this.getActiveChannelCounts(),
      throttleEnabled: throttler.enabled,
      throttled: throttler.throttled,
    };
  }
}

export const tracker = new ViewerTracker();
