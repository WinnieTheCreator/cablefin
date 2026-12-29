import Fastify from 'fastify';
import fastifyStatic from '@fastify/static';
import crypto from 'node:crypto';
import fs from 'node:fs';
import { Readable } from 'node:stream';
import { config, isJellyfinConfigured } from './config.js';
import {
  buildDirectUrl,
  buildHlsUrl,
  buildSubtitleUrl,
  fetchLibraryItems,
  getJellyfinAuthHeaders,
  getPublicInfo,
  searchAndDownloadEnglishSubtitle,
} from './jellyfin.js';
import { buildChannelsFromLibrary, getChannelSchedule } from './scheduler.js';
import { loadCache, saveCache } from './store.js';
import { tracker } from './tracker.js';
import { preencoder } from './preencode.js';

const app = Fastify({ logger: true });

// In-memory state
let state = {
  lastSyncAt: null,
  lastSyncError: null,
  itemCount: 0,
  channels: [],
};

// Map shared deviceId -> upstream Jellyfin metadata
const activeStreamMeta = new Map();

// In-memory LRU segment cache so multiple viewers watching the same channel
// (or retries) read from RAM instead of hitting disk repeatedly.
const MAX_CACHE_BYTES = 48 * 1024 * 1024; // 48 MB cap
const MAX_SEGMENT_BYTES = 10 * 1024 * 1024; // don't cache single giant chunks > 10 MB
const segmentCache = new Map(); // key -> { buf: Buffer, contentType: string }
let segmentCacheBytes = 0;

function cacheGet(key) {
  const entry = segmentCache.get(key);
  if (!entry) return null;
  // Refresh LRU order
  segmentCache.delete(key);
  segmentCache.set(key, entry);
  return entry;
}

function cacheSet(key, buf, contentType) {
  if (!buf || buf.length === 0 || buf.length > MAX_SEGMENT_BYTES) return;
  if (segmentCache.has(key)) {
    segmentCacheBytes -= segmentCache.get(key).buf.length;
    segmentCache.delete(key);
  }
  while (segmentCacheBytes + buf.length > MAX_CACHE_BYTES && segmentCache.size > 0) {
    const oldestKey = segmentCache.keys().next().value;
    segmentCacheBytes -= segmentCache.get(oldestKey).buf.length;
    segmentCache.delete(oldestKey);
  }
  segmentCache.set(key, { buf, contentType });
  segmentCacheBytes += buf.length;
}

// Fictional sample channels shown only when JELLYFIN_API_KEY is not configured yet
const DEMO_CHANNELS = buildChannelsFromLibrary([
  { id: 'demo-1', type: 'Movie', title: 'Midnight Velocity', shortTitle: 'Midnight Velocity', episodeTag: null, genres: ['Action', 'Thriller'], rating: 'PG-13', year: 1994, overview: 'A late-night courier races across the city before dawn.', durationSec: 6960 },
  { id: 'demo-2', type: 'Movie', title: 'Harbor Chase', shortTitle: 'Harbor Chase', episodeTag: null, genres: ['Action'], rating: 'PG-13', year: 1992, overview: 'Two dockside investigators uncover a missing cargo manifest.', durationSec: 6420 },
  { id: 'demo-3', type: 'Movie', title: 'Canyon Drift', shortTitle: 'Canyon Drift', episodeTag: null, genres: ['Action', 'Adventure'], rating: 'PG-13', year: 1996, overview: 'A desert convoy takes a detour through uncharted mesas.', durationSec: 6780 },
  { id: 'demo-4', type: 'Movie', title: 'Signal Ridge', shortTitle: 'Signal Ridge', episodeTag: null, genres: ['Action', 'Science Fiction'], rating: 'PG-13', year: 1995, overview: 'Engineers race to restore a mountaintop relay station.', durationSec: 6600 },
  { id: 'demo-5', type: 'Movie', title: 'Night Express', shortTitle: 'Night Express', episodeTag: null, genres: ['Action', 'Crime'], rating: 'PG-13', year: 1993, overview: 'A cross-country sleeper train makes an unexpected stop.', durationSec: 6300 },
  { id: 'demo-6', type: 'Episode', title: 'Apartment 4B: The Broken Toaster', shortTitle: 'Apartment 4B', episodeTag: 'S02E04', genres: ['Comedy'], rating: 'TV-PG', year: 1994, overview: 'Four neighbors attempt one simple kitchen repair.', durationSec: 1800 },
  { id: 'demo-7', type: 'Episode', title: 'Corner Diner: Pancake Rush', shortTitle: 'Corner Diner', episodeTag: 'S01E08', genres: ['Comedy'], rating: 'TV-PG', year: 1995, overview: 'Sunday morning chaos hits the neighborhood breakfast counter.', durationSec: 1800 },
  { id: 'demo-8', type: 'Episode', title: 'Video Desk: Late Returns', shortTitle: 'Video Desk', episodeTag: 'S03E02', genres: ['Comedy'], rating: 'TV-PG', year: 1997, overview: 'A missing tape turns the rental shop upside down.', durationSec: 1800 },
  { id: 'demo-9', type: 'Episode', title: 'Starliner Horizon: Outer Ring', shortTitle: 'Starliner Horizon', episodeTag: 'S02E11', genres: ['Science Fiction'], rating: 'TV-PG', year: 1996, overview: 'A survey crew detects an echo from an empty sector.', durationSec: 2700 },
  { id: 'demo-10', type: 'Episode', title: 'Beacon Station: Static Line', shortTitle: 'Beacon Station', episodeTag: 'S01E05', genres: ['Mystery', 'Science Fiction'], rating: 'TV-PG', year: 1998, overview: 'Strange weather interrupts the overnight broadcast.', durationSec: 2700 },
  { id: 'demo-11', type: 'Episode', title: 'Pier Seven: Fogbound', shortTitle: 'Pier Seven', episodeTag: 'S04E01', genres: ['Drama', 'Mystery'], rating: 'TV-PG', year: 1993, overview: 'A coastal town prepares for the annual harbor regatta.', durationSec: 2700 },
]);

function getActiveChannels() {
  return state.channels.length > 0 ? state.channels : DEMO_CHANNELS;
}

async function syncLibrary() {
  if (!isJellyfinConfigured()) {
    state.lastSyncError = 'JELLYFIN_API_KEY is not set in .env (running demo schedule until configured)';
    return { ok: false, error: state.lastSyncError };
  }
  try {
    const items = await fetchLibraryItems();
    const channels = buildChannelsFromLibrary(items);
    state = {
      lastSyncAt: new Date().toISOString(),
      lastSyncError: null,
      itemCount: items.length,
      channels,
    };
    await saveCache(state);
    app.log.info(`Synced ${items.length} items across ${channels.length} channels from Jellyfin`);
    return { ok: true, itemCount: items.length, channelCount: channels.length };
  } catch (err) {
    state.lastSyncError = err.message;
    app.log.error(`Jellyfin sync failed: ${err.message}`);
    return { ok: false, error: err.message };
  }
}

let lastManualSyncAt = 0;

// Security headers for all responses
app.addHook('onSend', async (_req, reply, payload) => {
  reply.header('X-Content-Type-Options', 'nosniff');
  reply.header('X-Frame-Options', 'SAMEORIGIN');
  reply.header('Referrer-Policy', 'no-referrer');
  return payload;
});

// Static assets: hls.js served locally (works offline on LAN)
await app.register(fastifyStatic, {
  root: config.hlsDistDir,
  prefix: '/vendor/',
  decorateReply: false,
});

// Static assets: retro cable guide frontend
await app.register(fastifyStatic, {
  root: config.webDir,
  prefix: '/',
});

// --- API ROUTES ---

app.get('/api/status', async () => {
  let serverInfo = null;
  let reachable = false;
  try {
    serverInfo = await getPublicInfo();
    reachable = true;
  } catch {
    reachable = false;
  }
  return {
    configured: isJellyfinConfigured(),
    demoMode: state.channels.length === 0,
    reachable,
    serverName: serverInfo?.ServerName || null,
    serverVersion: serverInfo?.Version || null,
    lastSyncAt: state.lastSyncAt,
    lastSyncError: state.lastSyncError,
    itemCount: state.itemCount,
    channelCount: getActiveChannels().length,
    preencode: await preencoder.getStatus(),
    ...tracker.getSummary(),
  };
});

app.post('/api/sync', async (_req, reply) => {
  const now = Date.now();
  if (now - lastManualSyncAt < 30_000) {
    return reply.code(429).send({ ok: false, error: 'Sync cooldown active — try again in a few seconds' });
  }
  lastManualSyncAt = now;
  return syncLibrary();
});

app.get('/api/guide', async (req) => {
  const nowMs = Date.now();
  const rawOffset = Number(req.query.offsetMin || 0);
  // Allow looking ahead up to 24 hours (1440 min); clamp negatives to 0 (live)
  const offsetMin = Number.isFinite(rawOffset) ? Math.max(0, Math.min(1440, Math.floor(rawOffset))) : 0;
  const viewMs = nowMs + offsetMin * 60_000;

  const channels = getActiveChannels()
    .map((ch) => getChannelSchedule(ch, viewMs, 6))
    .filter(Boolean);

  return {
    nowMs,
    viewMs,
    offsetMin,
    demoMode: state.channels.length === 0,
    configured: isJellyfinConfigured(),
    channels,
    ...tracker.getSummary(),
  };
});

app.get('/api/tune/:channelId', async (req, reply) => {
  const { channelId } = req.params;
  const clientId = String(req.query.clientId || crypto.randomUUID());
  const channel = getActiveChannels().find((c) => c.id === channelId || String(c.num) === channelId);
  if (!channel) {
    return reply.code(404).send({ error: 'Channel not found' });
  }

  const schedule = getChannelSchedule(channel, Date.now(), 2);
  if (!schedule) {
    return reply.code(404).send({ error: 'Channel has no scheduled items' });
  }

  const rawQ = String(req.query.quality || 'balanced').toLowerCase();
  const validQ = new Set(['tiny', 'low', 'fast', 'balanced', 'high']);
  const quality = validQ.has(rawQ) ? rawQ : 'balanced';
  const isDemo = state.channels.length === 0 || !isJellyfinConfigured();
  // Shared per-channel+item deviceId so multiple viewers on the same channel share ONE Jellyfin stream!
  const baseDeviceId = `cablefin-${crypto.createHash('sha1').update(`${channel.id}:${schedule.now.id}`).digest('hex').slice(0, 12)}`;
  const deviceId = quality === 'balanced' ? baseDeviceId : `${baseDeviceId}-q${quality}`;

  // Use shorter 3s segments for movies / low rungs (cuts wait-to-first-frame in half); 6s for TV episodes.
  const segmentLength = ['tiny', 'low', 'fast'].includes(quality) || schedule.now.type === 'Movie' ? 3 : 6;

  if (!isDemo) {
    await tracker.tune(clientId, channel.id, baseDeviceId, schedule.now.id);
    if (activeStreamMeta.has(deviceId)) activeStreamMeta.delete(deviceId);
    while (activeStreamMeta.size >= 200) {
      activeStreamMeta.delete(activeStreamMeta.keys().next().value);
    }
    activeStreamMeta.set(deviceId, {
      itemId: schedule.now.id,
      mediaSourceId: schedule.now.mediaSourceId || schedule.now.id,
      videoCodec: schedule.now.videoCodec || '',
      segmentLength,
      quality,
      audioStreamIndex: schedule.now.audioStreamIndex ?? null,
      subtitleStreamIndex: schedule.now.subtitleStreamIndex ?? null,
      offsetSec: schedule.now.offsetSec,
      createdAt: Date.now(),
    });
  }

  const cacheSuffixMap = { tiny: '-240', low: '-360', fast: '-low', balanced: '', high: '' };
  const useExactCache = !isDemo && preencoder.hasProfileCached(schedule.now.id, quality);
  const isPreencoded = useExactCache;
  const cachedProfiles = isDemo
    ? []
    : ['tiny', 'low', 'fast', 'balanced'].filter((p) => preencoder.hasProfileCached(schedule.now.id, p));

  return {
    clientId,
    demoMode: isDemo,
    deviceId,
    quality,
    channel: {
      id: channel.id,
      num: channel.num,
      call: channel.call,
      name: channel.name,
    },
    now: schedule.now,
    next: schedule.upcoming[0] || null,
    segmentLength,
    preencoded: isPreencoded,
    cachedProfiles,
    preferDirect: isPreencoded || (['balanced', 'high'].includes(quality) && Boolean(schedule.now.directPlayable)),
    hlsUrl: isDemo ? null : `/api/hls/${encodeURIComponent(deviceId)}/main.m3u8`,
    directUrl: isDemo
      ? null
      : useExactCache
        ? `/api/cache/${encodeURIComponent(schedule.now.id)}${cacheSuffixMap[quality] || ''}.mp4`
        : `/api/direct/${encodeURIComponent(deviceId)}`,
    // Always expose subtitleUrl in live mode so Cablefin can fetch/download English subs on demand via Open Subtitles
    subtitleUrl: isDemo ? null : `/api/subtitles/${encodeURIComponent(deviceId)}/en.vtt`,
  };
});

/**
 * Proxies shared per-channel Jellyfin HLS playlists & .ts segments with RAM caching.
 */
app.get('/api/hls/:deviceId/*', async (req, reply) => {
  const { deviceId } = req.params;
  const subPath = String(req.params['*'] || 'main.m3u8');
  // Prevent path traversal / SSRF: allow only safe relative HLS segments under the tuned itemId
  if (
    subPath.includes('..') ||
    subPath.includes('\\') ||
    subPath.startsWith('/') ||
    !/^[a-zA-Z0-9._-]+(\/[a-zA-Z0-9._-]+)*$/.test(subPath)
  ) {
    return reply.code(400).send({ error: 'Invalid HLS path' });
  }
  const meta = activeStreamMeta.get(deviceId);
  if (!meta) {
    return reply.code(404).send({ error: 'Stream session expired' });
  }
  tracker.touchByDeviceId(deviceId);

  const isPlaylist = subPath.endsWith('.m3u8');
  const isSegment = subPath.endsWith('.ts') || subPath.endsWith('.mp4') || subPath.endsWith('.m4s');
  const cacheKey = isSegment ? `${deviceId}:${subPath}` : null;

  if (cacheKey) {
    const cached = cacheGet(cacheKey);
    if (cached) {
      reply.header('Content-Type', cached.contentType);
      reply.header('X-Cablefin-Cache', 'HIT');
      reply.header('Cache-Control', 'no-store');
      return reply.send(cached.buf);
    }
  }

  const queryIndex = req.raw.url.indexOf('?');
  const rawQuery = queryIndex >= 0 ? req.raw.url.slice(queryIndex + 1) : '';
  const safeParams = new URLSearchParams(rawQuery);
  safeParams.delete('api_key');

  let upstreamUrl;
  if (subPath === 'main.m3u8') {
    upstreamUrl = buildHlsUrl(
      meta.itemId,
      deviceId,
      meta.audioStreamIndex,
      meta.videoCodec,
      meta.segmentLength || 6,
      meta.quality || 'balanced'
    );
  } else {
    safeParams.set('api_key', config.jellyfinApiKey);
    const expectedOrigin = new URL(config.jellyfinUrl).origin;
    const expectedPrefix = `/Videos/${encodeURIComponent(meta.itemId)}/`;
    const candidate = new URL(`${config.jellyfinUrl}${expectedPrefix}${subPath}?${safeParams.toString()}`);
    if (candidate.origin !== expectedOrigin || !candidate.pathname.startsWith(expectedPrefix)) {
      return reply.code(400).send({ error: 'Invalid HLS target' });
    }
    upstreamUrl = candidate.toString();
  }

  try {
    const upstream = await fetch(upstreamUrl, {
      headers: getJellyfinAuthHeaders(),
    });
    if (!upstream.ok) {
      return reply.code(upstream.status).send({ error: `Jellyfin stream returned ${upstream.status}` });
    }
    const contentType = upstream.headers.get('content-type') || 'application/octet-stream';
    reply.header('Content-Type', contentType);
    reply.header('Cache-Control', 'no-store');

    if (isPlaylist) {
      let text = await upstream.text();
      text = text.replace(/([?&])api_key=[^&\r\n]+(&?)/g, (m, p1, p2) => (p2 ? p1 : ''));
      tracker.touchByDeviceId(deviceId);
      return reply.send(text);
    }

    if (cacheKey) {
      const buf = Buffer.from(await upstream.arrayBuffer());
      cacheSet(cacheKey, buf, contentType);
      tracker.touchByDeviceId(deviceId);
      reply.header('X-Cablefin-Cache', 'MISS');
      return reply.send(buf);
    }

    if (upstream.body) {
      tracker.touchByDeviceId(deviceId);
      return reply.send(Readable.fromWeb(upstream.body));
    }
    const buf = Buffer.from(await upstream.arrayBuffer());
    tracker.touchByDeviceId(deviceId);
    return reply.send(buf);
  } catch (err) {
    return reply.code(502).send({ error: err.message });
  }
});

// In-memory LRU cache for extracted English WebVTT subtitles (itemId -> vtt text)
const MAX_SUB_CACHE = 50;
const subtitleCache = new Map();

function subCacheGet(key) {
  const v = subtitleCache.get(key);
  if (!v) return null;
  subtitleCache.delete(key);
  subtitleCache.set(key, v);
  return v;
}

function subCacheSet(key, vtt) {
  if (!vtt) return;
  if (subtitleCache.has(key)) subtitleCache.delete(key);
  while (subtitleCache.size >= MAX_SUB_CACHE) {
    subtitleCache.delete(subtitleCache.keys().next().value);
  }
  subtitleCache.set(key, vtt);
}

// Deduplicate concurrent Open Subtitles downloads per itemId
const pendingSubDownloads = new Map();
// Track items where Open Subtitles already returned no match (avoid hammering API)
const noSubFound = new Set();

/**
 * Proxies a movie/episode backdrop (or primary/series image) so channel surfing shows
 * an instant real frame instead of a black screen, without exposing the Jellyfin API key.
 */
app.get('/api/thumb/:itemId', async (req, reply) => {
  const { itemId } = req.params;
  if (!/^[a-f0-9-]+$/i.test(String(itemId))) {
    return reply.code(400).send();
  }
  const base = `${config.jellyfinUrl}/Items/${encodeURIComponent(itemId)}/Images`;
  const candidates = [
    `${base}/Backdrop/0?maxWidth=960&quality=80&api_key=${encodeURIComponent(config.jellyfinApiKey)}`,
    `${base}/Primary?maxWidth=960&quality=80&api_key=${encodeURIComponent(config.jellyfinApiKey)}`,
  ];

  // If it's an episode with a seriesId, also allow falling back to the series backdrop
  for (const ch of state.channels) {
    const it = ch.items.find((x) => x.id === itemId);
    if (it?.seriesId) {
      candidates.push(
        `${config.jellyfinUrl}/Items/${encodeURIComponent(it.seriesId)}/Images/Backdrop/0?maxWidth=960&quality=80&api_key=${encodeURIComponent(config.jellyfinApiKey)}`,
        `${config.jellyfinUrl}/Items/${encodeURIComponent(it.seriesId)}/Images/Primary?maxWidth=960&quality=80&api_key=${encodeURIComponent(config.jellyfinApiKey)}`
      );
      break;
    }
  }

  for (const url of candidates) {
    try {
      const upstream = await fetch(url, { signal: AbortSignal.timeout(5000) });
      if (!upstream.ok) continue;
      const buf = Buffer.from(await upstream.arrayBuffer());
      reply.header('Content-Type', upstream.headers.get('content-type') || 'image/jpeg');
      reply.header('Cache-Control', 'public, max-age=86400');
      return reply.send(buf);
    } catch {}
  }
  return reply.code(404).send();
});

app.get('/api/subtitles/:deviceId/en.vtt', async (req, reply) => {
  const { deviceId } = req.params;
  const meta = activeStreamMeta.get(deviceId);
  if (!meta) {
    return reply.code(404).send({ error: 'Stream session expired' });
  }

  // If this item doesn't have an English subtitle track yet, download & save one via Open Subtitles on demand
  if (typeof meta.subtitleStreamIndex !== 'number') {
    if (noSubFound.has(meta.itemId)) {
      return reply.code(404).send({ error: 'No English subtitles found on Open Subtitles' });
    }
    let job = pendingSubDownloads.get(meta.itemId);
    if (!job) {
      app.log.info(`Searching Open Subtitles for item ${meta.itemId}...`);
      job = searchAndDownloadEnglishSubtitle(meta.itemId).finally(() => {
        pendingSubDownloads.delete(meta.itemId);
      });
      pendingSubDownloads.set(meta.itemId, job);
    }
    const found = await job;
    if (!found) {
      if (noSubFound.size >= 500) noSubFound.clear();
      noSubFound.add(meta.itemId);
      return reply.code(404).send({ error: 'No English subtitles found on Open Subtitles' });
    }
    meta.subtitleStreamIndex = found.subtitleStreamIndex;
    meta.mediaSourceId = found.mediaSourceId || meta.mediaSourceId;
    // Update in-memory channel cache so future tunes know immediately
    for (const ch of state.channels) {
      const it = ch.items.find((x) => x.id === meta.itemId);
      if (it) {
        it.subtitleStreamIndex = found.subtitleStreamIndex;
        it.mediaSourceId = meta.mediaSourceId;
      }
    }
    app.log.info(`Saved Open Subtitles track #${found.subtitleStreamIndex} for item ${meta.itemId}`);
  }

  const cacheKey = `${meta.itemId}:${meta.subtitleStreamIndex}`;
  const cached = subCacheGet(cacheKey);
  if (cached) {
    reply.header('Content-Type', 'text/vtt; charset=utf-8');
    reply.header('X-Cablefin-Sub-Cache', 'HIT');
    reply.header('Cache-Control', 'no-store');
    return reply.send(cached);
  }
  const upstreamUrl = buildSubtitleUrl(meta.itemId, meta.mediaSourceId, meta.subtitleStreamIndex);
  try {
    const upstream = await fetch(upstreamUrl, { headers: getJellyfinAuthHeaders() });
    if (!upstream.ok) {
      return reply.code(upstream.status).send({ error: `Jellyfin subtitles returned ${upstream.status}` });
    }
    let vtt = await upstream.text();
    // Strip Jellyfin's Region header so browsers render cues reliably at bottom-center
    vtt = vtt.replace(/^Region:.*(?:\r?\n|$)/gm, '').replace(/ region:[^\s\r\n]+/g, '');
    subCacheSet(cacheKey, vtt);
    reply.header('Content-Type', 'text/vtt; charset=utf-8');
    reply.header('X-Cablefin-Sub-Cache', 'MISS');
    reply.header('Cache-Control', 'no-store');
    return reply.send(vtt);
  } catch (err) {
    return reply.code(502).send({ error: err.message });
  }
});

/**
 * Serves pre-encoded fast-start H.264/AAC MP4s from PREENCODE_DIR with full HTTP 206 Range support.
 */
app.get('/api/cache/:filename', async (req, reply) => {
  const filename = String(req.params.filename || '');
  const m = /^([a-f0-9-]+)(?:-(low|360|240))?\.mp4$/i.exec(filename);
  if (!m) {
    return reply.code(400).send({ error: 'Invalid cache filename' });
  }
  const itemId = m[1];
  const tag = m[2] ? m[2].toLowerCase() : '';
  const profile = tag === '240' ? 'tiny' : tag === '360' ? 'low' : tag === 'low' ? 'fast' : 'balanced';
  const filePath = preencoder.cachePathFor(itemId, profile);
  if (!fs.existsSync(filePath)) {
    return reply.code(404).send({ error: 'Not cached' });
  }

  const stat = fs.statSync(filePath);
  const total = stat.size;
  const range = req.headers.range;
  reply.header('Content-Type', 'video/mp4');
  reply.header('Accept-Ranges', 'bytes');
  reply.header('X-Cablefin-Preencoded', 'HIT');

  if (range) {
    const m = /^bytes=(\d*)-(\d*)$/.exec(range);
    if (!m) return reply.code(416).send();
    const start = m[1] ? Number(m[1]) : 0;
    const end = m[2] ? Math.min(total - 1, Number(m[2])) : total - 1;
    if (start > end || start >= total) return reply.code(416).send();
    reply.code(206);
    reply.header('Content-Range', `bytes ${start}-${end}/${total}`);
    reply.header('Content-Length', end - start + 1);
    return reply.send(fs.createReadStream(filePath, { start, end }));
  }

  reply.header('Content-Length', total);
  return reply.send(fs.createReadStream(filePath));
});

app.get('/api/direct/:deviceId', async (req, reply) => {
  const { deviceId } = req.params;
  const meta = activeStreamMeta.get(deviceId);
  if (!meta) return reply.code(404).send({ error: 'Stream session expired' });

  const upstreamUrl = buildDirectUrl(meta.itemId);
  const headers = { ...getJellyfinAuthHeaders() };
  if (req.headers.range) headers.Range = req.headers.range;

  try {
    const upstream = await fetch(upstreamUrl, { headers });
    reply.code(upstream.status);
    for (const h of ['content-type', 'content-length', 'content-range', 'accept-ranges']) {
      const val = upstream.headers.get(h);
      if (val) reply.header(h, val);
    }
    if (upstream.body) {
      return reply.send(Readable.fromWeb(upstream.body));
    }
    return reply.send();
  } catch (err) {
    return reply.code(502).send({ error: err.message });
  }
});

app.post('/api/heartbeat', async (req) => {
  const clientId = req.body?.clientId;
  if (!clientId) return { ok: false };
  return { ok: tracker.heartbeat(String(clientId)) };
});

app.post('/api/leave', async (req) => {
  let clientId = req.body?.clientId;
  if (!clientId && typeof req.body === 'string') {
    try { clientId = JSON.parse(req.body).clientId; } catch {}
  }
  if (clientId) {
    await tracker.leave(String(clientId));
  }
  return { ok: true };
});

// Boot sequence
const cached = await loadCache();
if (cached && Array.isArray(cached.channels) && cached.channels.length > 0) {
  state = cached;
  app.log.info(`Loaded cached schedule: ${state.itemCount} items, ${state.channels.length} channels`);
}

if (isJellyfinConfigured()) {
  syncLibrary();
  setInterval(syncLibrary, config.syncIntervalMin * 60_000).unref();
  preencoder.start({
    getChannels: () => state.channels,
    getActiveViewers: () => tracker.getSummary().activeViewers,
  });
} else {
  app.log.warn('JELLYFIN_API_KEY not set — copy .env.example to .env and add your API key.');
}

await app.listen({ port: config.port, host: config.host });
console.log(`\nCablefin running at http://localhost:${config.port}`);
console.log(`Jellyfin target: ${config.jellyfinUrl} (${isJellyfinConfigured() ? 'API key configured' : 'demo mode — add JELLYFIN_API_KEY to .env'})\n`);
