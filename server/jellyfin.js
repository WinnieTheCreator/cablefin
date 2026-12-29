import { config, isJellyfinConfigured } from './config.js';

const TICKS_PER_SECOND = 10_000_000;

function isEnglish(lang, title) {
  const l = (lang || '').toLowerCase();
  const t = (title || '').toLowerCase();
  return l === 'eng' || l === 'en' || l.startsWith('en-') || l.includes('english') || t.includes('english');
}

function pickEnglishAudioIndex(streams) {
  const audioStreams = streams.filter((s) => s.Type === 'Audio');
  if (audioStreams.length === 0) return null;
  const eng = audioStreams.filter((s) => isEnglish(s.Language, s.Title || s.DisplayTitle));
  if (eng.length === 0) return null;
  const nonCommentary = eng.filter((s) => !(s.Title || s.DisplayTitle || '').toLowerCase().includes('commentary'));
  const pool = nonCommentary.length > 0 ? nonCommentary : eng;
  const preferred = pool.find((s) => s.IsDefault) || pool[0];
  return typeof preferred.Index === 'number' ? preferred.Index : null;
}

function pickEnglishSubtitleIndex(streams) {
  const textCodecs = new Set(['subrip', 'srt', 'webvtt', 'vtt', 'ass', 'ssa', 'mov_text']);
  const subs = streams.filter((s) => s.Type === 'Subtitle' && isEnglish(s.Language, s.Title || s.DisplayTitle));
  if (subs.length === 0) return null;
  const score = (s) => {
    let pts = 0;
    const codec = (s.Codec || '').toLowerCase();
    const title = (s.Title || s.DisplayTitle || '').toLowerCase();
    if (textCodecs.has(codec)) pts += 100;
    if (!s.IsForced) pts += 20;
    if (!s.IsHearingImpaired && !title.includes('sdh')) pts += 5;
    if (s.IsDefault) pts += 3;
    return pts;
  };
  subs.sort((a, b) => score(b) - score(a));
  return typeof subs[0].Index === 'number' ? subs[0].Index : null;
}

function authHeaders() {
  return {
    'X-Emby-Token': config.jellyfinApiKey,
    'X-Emby-Authorization':
      `MediaBrowser Client="Cablefin", Device="Web", DeviceId="cablefin-server", Version="1.0.0", Token="${config.jellyfinApiKey}"`,
    Accept: 'application/json',
  };
}

export async function getPublicInfo() {
  const res = await fetch(`${config.jellyfinUrl}/System/Info/Public`, {
    signal: AbortSignal.timeout(5000),
  });
  if (!res.ok) throw new Error(`Jellyfin public info returned ${res.status}`);
  return res.json();
}

export async function resolveUserId() {
  if (config.jellyfinUserId) return config.jellyfinUserId;
  const res = await fetch(`${config.jellyfinUrl}/Users`, {
    headers: authHeaders(),
    signal: AbortSignal.timeout(8000),
  });
  if (!res.ok) {
    throw new Error(`Jellyfin /Users returned ${res.status} — check JELLYFIN_API_KEY in .env`);
  }
  const users = await res.json();
  if (!Array.isArray(users) || users.length === 0) {
    throw new Error('No users found on Jellyfin server');
  }
  const admin = users.find((u) => u?.Policy?.IsAdministrator) || users[0];
  return admin.Id;
}

export async function fetchLibraryItems() {
  if (!isJellyfinConfigured()) {
    throw new Error('JELLYFIN_API_KEY is not set');
  }
  const userId = await resolveUserId();
  const params = new URLSearchParams({
    Recursive: 'true',
    IncludeItemTypes: 'Movie,Episode',
    Fields: 'Genres,RunTimeTicks,SeriesId,SeriesName,ParentIndexNumber,IndexNumber,Overview,OfficialRating,ProductionYear,MediaSources',
    IsMissing: 'false',
    SortBy: 'SeriesName,ParentIndexNumber,IndexNumber,SortName',
  });

  const url = `${config.jellyfinUrl}/Users/${encodeURIComponent(userId)}/Items?${params.toString()}`;
  const res = await fetch(url, {
    headers: authHeaders(),
    signal: AbortSignal.timeout(30000),
  });
  if (!res.ok) {
    throw new Error(`Jellyfin /Items returned ${res.status}`);
  }
  const data = await res.json();
  const items = Array.isArray(data.Items) ? data.Items : [];

  return items
    .filter((it) => it.RunTimeTicks && it.RunTimeTicks > TICKS_PER_SECOND * 120)
    .map((it) => {
      const durationSec = Math.round(it.RunTimeTicks / TICKS_PER_SECOND);
      const isEpisode = it.Type === 'Episode';
      const episodeTag = isEpisode
        ? `S${String(it.ParentIndexNumber || 1).padStart(2, '0')}E${String(it.IndexNumber || 1).padStart(2, '0')}`
        : null;
      const ms = Array.isArray(it.MediaSources) ? it.MediaSources[0] : null;
      const streams = Array.isArray(ms?.MediaStreams) ? ms.MediaStreams : [];
      const vStream = streams.find((s) => s.Type === 'Video') || null;
      const aStream = streams.find((s) => s.Type === 'Audio') || null;
      const container = (ms?.Container || '').toLowerCase();
      const videoCodec = (vStream?.Codec || '').toLowerCase();
      const audioCodec = (aStream?.Codec || '').toLowerCase();
      const audioStreamIndex = pickEnglishAudioIndex(streams);
      const subtitleStreamIndex = pickEnglishSubtitleIndex(streams);
      const mediaSourceId = ms?.Id || it.Id;
  const audioTrackCount = streams.filter((s) => s.Type === 'Audio').length;
      const directPlayable =
        ['mp4', 'm4v', 'mov', 'webm'].some((c) => container.includes(c)) &&
        ['h264', 'avc1', 'vp8', 'vp9', 'av1'].includes(videoCodec) &&
        ['aac', 'mp3', 'opus', 'vorbis', ''].includes(audioCodec) &&
        (audioStreamIndex === null || audioTrackCount <= 1);

      return {
        id: it.Id,
        type: it.Type,
        title: isEpisode && it.SeriesName ? `${it.SeriesName}: ${it.Name}` : it.Name,
        shortTitle: isEpisode && it.SeriesName ? it.SeriesName : it.Name,
        episodeTag,
        seriesId: it.SeriesId || null,
        season: it.ParentIndexNumber || null,
        episode: it.IndexNumber || null,
        genres: Array.isArray(it.Genres) ? it.Genres : [],
        rating: it.OfficialRating || (isEpisode ? 'TV-PG' : 'NR'),
        year: it.ProductionYear || null,
        overview: it.Overview || '',
        durationSec,
        container,
        videoCodec,
        audioCodec,
        mediaSourceId,
        audioStreamIndex,
        subtitleStreamIndex,
        directPlayable,
      };
    });
}

/**
 * Smooth-first HLS stream (max 1 FFmpeg process per channel).
 * - 'balanced' (default): H.264 stream-copies; HEVC/AV1 transcodes to 720p @ 2.5 Mbps (fast on low-power CPUs).
 * - 'fast' (anti-buffer drop): forces 480p @ 1.2 Mbps even for bloated H.264 files so playback stays smooth.
 * - 'high': 1080p @ 4.5 Mbps.
 */
export function buildHlsUrl(
  itemId,
  deviceId,
  audioStreamIndex = null,
  videoCodec = '',
  segmentLength = 6,
  quality = 'balanced'
) {
  const isH264 = ['h264', 'avc1'].includes((videoCodec || '').toLowerCase());
  const validQ = new Set(['tiny', 'low', 'fast', 'balanced', 'high']);
  const q = validQ.has(quality) ? quality : 'balanced';
  const allowCopy = (q === 'balanced' || q === 'high') && isH264;

  const profiles = {
    tiny: { maxWidth: '426', maxHeight: '240', videoBitrate: '400000', audioBitrate: '64000' },
    low: { maxWidth: '640', maxHeight: '360', videoBitrate: '750000', audioBitrate: '96000' },
    fast: { maxWidth: '854', maxHeight: '480', videoBitrate: '1200000', audioBitrate: '128000' },
    balanced: { maxWidth: '1280', maxHeight: '720', videoBitrate: '2500000', audioBitrate: '160000' },
    high: { maxWidth: '1920', maxHeight: '1080', videoBitrate: '4500000', audioBitrate: '192000' },
  };
  const p = profiles[q];

  const params = new URLSearchParams({
    DeviceId: deviceId,
    MediaSourceId: itemId,
    VideoCodec: 'h264',
    AudioCodec: 'aac',
    AudioBitrate: p.audioBitrate,
    AudioSampleRate: '48000',
    MaxAudioChannels: '2',
    PlaySessionId: deviceId,
    SegmentContainer: 'ts',
    MinSegments: '1',
    SegmentLength: String(['tiny', 'low', 'fast'].includes(q) ? Math.min(3, segmentLength) : segmentLength),
    BreakOnNonKeyFrames: 'false',
    EnableAutoStreamCopy: allowCopy ? 'true' : 'false',
    AllowVideoStreamCopy: allowCopy ? 'true' : 'false',
    AllowAudioStreamCopy: allowCopy ? 'true' : 'false',
    TranscodingMaxAudioChannels: '2',
    api_key: config.jellyfinApiKey,
  });

  if (!allowCopy) {
    params.set('MaxWidth', p.maxWidth);
    params.set('MaxHeight', p.maxHeight);
    params.set('VideoBitrate', p.videoBitrate);
  }

  if (typeof audioStreamIndex === 'number') {
    params.set('AudioStreamIndex', String(audioStreamIndex));
  }

  return `${config.jellyfinUrl}/Videos/${encodeURIComponent(itemId)}/main.m3u8?${params.toString()}`;
}

/**
 * Builds Jellyfin's WebVTT subtitle URL for a given subtitle stream index.
 */
export function buildSubtitleUrl(itemId, mediaSourceId, subtitleStreamIndex) {
  const msId = mediaSourceId || itemId;
  return `${config.jellyfinUrl}/Videos/${encodeURIComponent(itemId)}/${encodeURIComponent(msId)}/Subtitles/${subtitleStreamIndex}/Stream.vtt?api_key=${encodeURIComponent(config.jellyfinApiKey)}`;
}

/**
 * Searches Jellyfin's remote subtitle providers (Open Subtitles), downloads the best
 * English match directly into Jellyfin (saved permanently on disk), and returns the
 * newly discovered subtitle stream index (or null if none found).
 */
export async function searchAndDownloadEnglishSubtitle(itemId) {
  if (!isJellyfinConfigured()) return null;
  try {
    // 1. Search remote English subtitles via installed plugins (Open Subtitles)
    const searchRes = await fetch(
      `${config.jellyfinUrl}/Items/${encodeURIComponent(itemId)}/RemoteSearch/Subtitles/eng`,
      { headers: authHeaders(), signal: AbortSignal.timeout(15000) }
    );
    if (!searchRes.ok) return null;
    const results = await searchRes.json();
    if (!Array.isArray(results) || results.length === 0) return null;

    // Pick best match: hash match first, then highest download count, prefer SRT/VTT
    const sorted = [...results].sort((a, b) => {
      if (Boolean(a.IsHashMatch) !== Boolean(b.IsHashMatch)) return a.IsHashMatch ? -1 : 1;
      const aFmt = ['srt', 'vtt', 'subrip'].includes((a.Format || '').toLowerCase()) ? 1 : 0;
      const bFmt = ['srt', 'vtt', 'subrip'].includes((b.Format || '').toLowerCase()) ? 1 : 0;
      if (aFmt !== bFmt) return bFmt - aFmt;
      return (b.DownloadCount || 0) - (a.DownloadCount || 0);
    });

    const best = sorted[0];
    if (!best?.Id) return null;

    // 2. Tell Jellyfin to download and save this subtitle permanently
    const dlRes = await fetch(
      `${config.jellyfinUrl}/Items/${encodeURIComponent(itemId)}/RemoteSearch/Subtitles/${encodeURIComponent(best.Id)}`,
      { method: 'POST', headers: authHeaders(), signal: AbortSignal.timeout(20000) }
    );
    if (!dlRes.ok) return null;

    // 3. Poll item metadata briefly so Jellyfin registers the newly saved subtitle stream index
    const userId = await resolveUserId();
    for (let i = 0; i < 6; i++) {
      await new Promise((r) => setTimeout(r, 800));
      const itemRes = await fetch(
        `${config.jellyfinUrl}/Users/${encodeURIComponent(userId)}/Items/${encodeURIComponent(itemId)}?Fields=MediaSources`,
        { headers: authHeaders(), signal: AbortSignal.timeout(8000) }
      );
      if (!itemRes.ok) continue;
      const item = await itemRes.json();
      const ms = Array.isArray(item.MediaSources) ? item.MediaSources[0] : null;
      const streams = Array.isArray(ms?.MediaStreams) ? ms.MediaStreams : [];
      const subIdx = pickEnglishSubtitleIndex(streams);
      if (typeof subIdx === 'number') {
        return { subtitleStreamIndex: subIdx, mediaSourceId: ms?.Id || itemId };
      }
    }
    return null;
  } catch {
    return null;
  }
}

/**
 * Direct-play URL (zero FFmpeg, instant HTTP Range 206 seeking for browser-native containers).
 */
export function buildDirectUrl(itemId) {
  const params = new URLSearchParams({
    Static: 'true',
    MediaSourceId: itemId,
    api_key: config.jellyfinApiKey,
  });
  return `${config.jellyfinUrl}/Videos/${encodeURIComponent(itemId)}/stream?${params.toString()}`;
}

/**
 * Tells Jellyfin to immediately stop any active FFmpeg transcode for this device/play session.
 */
export async function stopActiveEncoding(deviceId, playSessionId) {
  if (!isJellyfinConfigured() || !deviceId) return;
  try {
    const params = new URLSearchParams({ deviceId });
    if (playSessionId) params.set('playSessionId', playSessionId);
    await fetch(`${config.jellyfinUrl}/Videos/ActiveEncodings?${params.toString()}`, {
      method: 'DELETE',
      headers: authHeaders(),
      signal: AbortSignal.timeout(4000),
    });
  } catch {
    // Non-fatal
  }
}

/**
 * Stops both SD and HD tier transcodes associated with a viewer's base deviceId.
 */
export async function stopAbrEncodings(baseDeviceId) {
  if (!isJellyfinConfigured() || !baseDeviceId) return;
  await Promise.allSettled([
    stopActiveEncoding(baseDeviceId, baseDeviceId),
    stopActiveEncoding(`${baseDeviceId}-sd`, `${baseDeviceId}-sd`),
    stopActiveEncoding(`${baseDeviceId}-hd`, `${baseDeviceId}-hd`),
    stopActiveEncoding(`${baseDeviceId}-qtiny`, `${baseDeviceId}-qtiny`),
    stopActiveEncoding(`${baseDeviceId}-qlow`, `${baseDeviceId}-qlow`),
    stopActiveEncoding(`${baseDeviceId}-qfast`, `${baseDeviceId}-qfast`),
    stopActiveEncoding(`${baseDeviceId}-qhigh`, `${baseDeviceId}-qhigh`),
  ]);
}

export function getJellyfinAuthHeaders() {
  return authHeaders();
}
