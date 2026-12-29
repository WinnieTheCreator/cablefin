/**
 * Genre-only dynamic channel generator.
 * - Every movie and every TV series is assigned exclusively to ONE genre channel (zero overlap).
 * - Uses real Jellyfin genres automatically — new genres you add become new channels.
 * - Automatically splits large genres into multiple channels when they exceed SPLIT_THRESHOLD items
 *   (and contain multiple distinct series/movies), so the guide scales naturally as your library grows.
 */

const SPLIT_THRESHOLD = 3000; // Only split a genre once it exceeds 3,000 items (avoids flooding with duplicate channels)
const MIN_MOVIE_UNITS = 5;   // Merge movie genres with fewer than 5 distinct movies
const MIN_TV_UNITS = 3;      // Merge TV genres with fewer than 3 distinct series

// Friendly call signs & names for common Jellyfin genres
const GENRE_META = {
  action: { call: 'ACTN', name: 'Action' },
  adventure: { call: 'ADVN', name: 'Adventure' },
  animation: { call: 'ANIM', name: 'Animation' },
  anime: { call: 'ANME', name: 'Anime' },
  biography: { call: 'BIOG', name: 'Biography' },
  comedy: { call: 'CMDY', name: 'Comedy' },
  crime: { call: 'CRIM', name: 'Crime' },
  documentary: { call: 'DOCU', name: 'Documentary' },
  drama: { call: 'DRMA', name: 'Drama' },
  family: { call: 'FAML', name: 'Family' },
  fantasy: { call: 'FNTS', name: 'Fantasy' },
  history: { call: 'HIST', name: 'History' },
  horror: { call: 'HORR', name: 'Horror' },
  kids: { call: 'KIDS', name: 'Kids' },
  music: { call: 'MUSC', name: 'Music' },
  musical: { call: 'MUSL', name: 'Musical' },
  mystery: { call: 'MYST', name: 'Mystery' },
  romance: { call: 'ROMC', name: 'Romance' },
  'science fiction': { call: 'SCIF', name: 'Sci-Fi' },
  'sci-fi': { call: 'SCIF', name: 'Sci-Fi' },
  sport: { call: 'SPRT', name: 'Sports' },
  sports: { call: 'SPRT', name: 'Sports' },
  suspense: { call: 'SUSP', name: 'Suspense' },
  thriller: { call: 'THRL', name: 'Thriller' },
  war: { call: 'WAR', name: 'War' },
  western: { call: 'WEST', name: 'Western' },
};

function slugify(s) {
  return String(s).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'misc';
}

function genreInfo(rawGenre) {
  const key = String(rawGenre).trim().toLowerCase();
  const known = GENRE_META[key];
  if (known) return { key, call: known.call, name: known.name };
  const cleanName = String(rawGenre).trim();
  const call = cleanName.replace(/[^A-Za-z]/g, '').toUpperCase().slice(0, 4) || 'TV';
  return { key, call, name: cleanName };
}

function canonicalGenre(rawGenre) {
  const key = String(rawGenre).trim().toLowerCase();
  if (key === 'sci-fi') return 'science fiction';
  if (key === 'sports') return 'sport';
  return key;
}

/**
 * Deterministic seeded shuffle so channel lineups stay stable across restarts.
 */
function seededShuffle(arr, seed) {
  const out = [...arr];
  let s = seed >>> 0;
  const rand = () => {
    s = (s * 1664525 + 1013904223) >>> 0;
    return s / 0x100000000;
  };
  for (let i = out.length - 1; i > 0; i--) {
    const j = Math.floor(rand() * (i + 1));
    [out[i], out[j]] = [out[j], out[i]];
  }
  return out;
}

/**
 * Interleaves items so the same TV series NEVER plays twice in a row
 * (whenever the channel has 2 or more distinct shows/movies).
 */
function interleaveBySeries(items, seed) {
  const groups = new Map();
  for (const it of items) {
    const key =
      it.type === 'Episode'
        ? `s:${it.seriesId || it.shortTitle || it.id}`
        : `m:${it.id}`;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(it);
  }

  // Shuffle episodes inside each series
  const buckets = [];
  let idx = 0;
  for (const [key, list] of groups.entries()) {
    buckets.push({ key, list: seededShuffle(list, seed + idx * 131) });
    idx++;
  }

  // Strict round-robin rotation across distinct series/movies:
  // keeps repeating the smaller shows when needed so the SAME show NEVER plays twice in a row.
  const out = [];
  const totalNeeded = items.length;
  const maxLen = Math.max(...buckets.map((b) => b.list.length));
  const cursors = buckets.map(() => 0);

  if (buckets.length === 1) {
    return buckets[0].list;
  }

  // Round-robin pass for at least enough slots to cover the largest series without any repeat
  const targetLen = Math.min(totalNeeded * 2, buckets.length * maxLen);
  for (let round = 0; out.length < targetLen && round < maxLen * 2; round++) {
    for (let i = 0; i < buckets.length; i++) {
      const b = buckets[i];
      out.push(b.list[cursors[i] % b.list.length]);
      cursors[i] += 1;
      if (out.length >= targetLen) break;
    }
  }

  return out;
}

/**
 * Groups units exclusively into genres, merges small buckets until every bucket
 * has at least `minUnits` distinct shows/movies, and returns raw genre channel specs.
 */
function buildTypedBuckets(units, genreLabels, minUnits) {
  if (!units.length) return [];

  // Assign each unit exclusively to ONE genre (fewest-genre units first, balanced tie-break)
  units.sort((a, b) => {
    if (a.genreList.length !== b.genreList.length) {
      return a.genreList.length - b.genreList.length;
    }
    return a.key.localeCompare(b.key);
  });

  const genreBuckets = new Map(); // genreKey -> unit[]
  const genreItemCounts = new Map(); // genreKey -> total item count

  for (const u of units) {
    let targetGenre = 'other';
    if (u.genreList.length > 0) {
      let best = u.genreList[0];
      let bestCount = genreItemCounts.get(best) || 0;
      for (let i = 1; i < u.genreList.length; i++) {
        const g = u.genreList[i];
        const c = genreItemCounts.get(g) || 0;
        if (c < bestCount) {
          best = g;
          bestCount = c;
        }
      }
      targetGenre = best;
    } else if (!genreLabels.has('other')) {
      genreLabels.set('other', { key: 'other', call: 'MISC', name: 'General' });
    }

    if (!genreBuckets.has(targetGenre)) genreBuckets.set(targetGenre, []);
    genreBuckets.get(targetGenre).push(u);
    genreItemCounts.set(targetGenre, (genreItemCounts.get(targetGenre) || 0) + u.items.length);
  }

  // Repeatedly merge the smallest bucket below `minUnits` into its best sibling genre
  // of the SAME media type (preferring genres the unit actually belongs to).
  while (genreBuckets.size > 1) {
    const undersized = Array.from(genreBuckets.entries())
      .filter(([, list]) => list.length < minUnits)
      .sort((a, b) => a[1].length - b[1].length || (genreItemCounts.get(a[0]) || 0) - (genreItemCounts.get(b[0]) || 0));

    if (undersized.length === 0) break;

    const [srcKey, srcUnits] = undersized[0];
    // Move each unit to the best matching remaining genre (keeps genre accuracy highest)
    for (const u of srcUnits) {
      const remaining = Array.from(genreBuckets.keys()).filter((k) => k !== srcKey);
      const matching = u.genreList.filter((g) => g !== srcKey && genreBuckets.has(g));
      const pool = matching.length > 0 ? matching : remaining;
      pool.sort((a, b) => {
        const diffLen = (genreBuckets.get(a)?.length || 0) - (genreBuckets.get(b)?.length || 0);
        if (diffLen !== 0) return diffLen;
        return (genreItemCounts.get(a) || 0) - (genreItemCounts.get(b) || 0);
      });
      const target = pool[0];
      genreBuckets.get(target).push(u);
      genreItemCounts.set(target, (genreItemCounts.get(target) || 0) + u.items.length);
    }
    genreBuckets.delete(srcKey);
    genreItemCounts.delete(srcKey);
  }

  // Sort alphabetically by genre name
  return Array.from(genreBuckets.entries())
    .sort((a, b) => {
      const la = genreLabels.get(a[0])?.name || a[0];
      const lb = genreLabels.get(b[0])?.name || b[0];
      return la.localeCompare(lb);
    })
    .map(([genreKey, genreUnits]) => ({
      genreKey,
      meta: genreLabels.get(genreKey) || genreInfo(genreKey),
      units: genreUnits,
    }));
}

function ratingTier(rawRating) {
  const r = String(rawRating || '').trim().toUpperCase().replace(/\s+/g, '-');
  if (r === 'R' || r === 'NC-17' || r === 'TV-MA' || r === 'MA' || r === '18+' || r === 'X') {
    return 'mature';
  }
  return 'general';
}

/**
 * Builds genre-only channels from library items with:
 * - Strict separation: movies and TV shows NEVER share a channel
 * - Strict separation: mature (R / TV-MA) and general (PG / PG-13 / TV-PG / TV-14) NEVER share a channel
 * - Zero overlap across channels (each movie / TV series belongs to ONE channel)
 * - Automatic merging of small genres so every channel has a varied schedule
 * - Automatic multi-channel splitting for large genres
 */
export function buildChannelsFromLibrary(items) {
  if (!Array.isArray(items) || items.length === 0) return [];

  // 1. Group items into exclusive units (one unit per TV series, one unit per movie).
  const unitMap = new Map();
  for (const item of items) {
    const key =
      item.type === 'Episode'
        ? `series:${item.seriesId || item.shortTitle || item.id}`
        : `movie:${item.id}`;
    let unit = unitMap.get(key);
    if (!unit) {
      unit = { key, type: item.type, rep: item, items: [], genres: new Set(), ratingTier: 'general' };
      unitMap.set(key, unit);
    }
    unit.items.push(item);
    if (ratingTier(item.rating) === 'mature') {
      unit.ratingTier = 'mature';
    }
    for (const g of item.genres || []) {
      const cg = canonicalGenre(g);
      if (cg) unit.genres.add(cg);
    }
  }

  const genreLabels = new Map();
  for (const item of items) {
    for (const g of item.genres || []) {
      const cg = canonicalGenre(g);
      if (cg && !genreLabels.has(cg)) {
        genreLabels.set(cg, genreInfo(cg));
      }
    }
  }

  const allUnits = Array.from(unitMap.values()).map((u) => ({
    ...u,
    genreList: Array.from(u.genres),
  }));

  // 2. Partition independently by (mediaType x ratingTier) — zero mixing ever!
  const tvGenSpecs = buildTypedBuckets(
    allUnits.filter((u) => u.type === 'Episode' && u.ratingTier === 'general'),
    genreLabels,
    MIN_TV_UNITS
  );
  const tvMatSpecs = buildTypedBuckets(
    allUnits.filter((u) => u.type === 'Episode' && u.ratingTier === 'mature'),
    genreLabels,
    MIN_TV_UNITS
  );
  const movGenSpecs = buildTypedBuckets(
    allUnits.filter((u) => u.type !== 'Episode' && u.ratingTier === 'general'),
    genreLabels,
    MIN_MOVIE_UNITS
  );
  const movMatSpecs = buildTypedBuckets(
    allUnits.filter((u) => u.type !== 'Episode' && u.ratingTier === 'mature'),
    genreLabels,
    MIN_MOVIE_UNITS
  );

  // Track base genre name collisions across the 4 pools for clean readable names
  const nameCounts = new Map();
  for (const spec of [...tvGenSpecs, ...tvMatSpecs, ...movGenSpecs, ...movMatSpecs]) {
    nameCounts.set(spec.genreKey, (nameCounts.get(spec.genreKey) || 0) + 1);
  }

  const built = [];
  let channelNum = 2;

  function emitSpecs(specs, kind, tier) {
    const isMovie = kind === 'movie';
    const isMature = tier === 'mature';
    const minUnits = isMovie ? MIN_MOVIE_UNITS : MIN_TV_UNITS;
    const tierBadge = isMature ? (isMovie ? ' (R)' : ' (MA)') : '';
    const tierCall = isMature ? (isMovie ? 'R' : 'M') : (isMovie ? 'F' : 'T');

    for (const { genreKey, meta, units: genreUnits } of specs) {
      if (!genreUnits || genreUnits.length === 0) continue;
      const totalItems = genreUnits.reduce((acc, u) => acc + u.items.length, 0);

      // Only split when EVERY subchannel still keeps >= minUnits distinct shows/movies
      let parts = 1;
      if (totalItems >= SPLIT_THRESHOLD && genreUnits.length >= minUnits * 2) {
        parts = Math.min(2, Math.floor(genreUnits.length / minUnits));
      }

      const clash = (nameCounts.get(genreKey) || 0) > 1;
      const typeLabel = clash ? (isMovie ? ' Movies' : ' TV') : '';
      const displayGenre = `${meta.name}${typeLabel}${tierBadge}`;
      const callBase = clash || isMature ? `${meta.call.slice(0, 3)}${tierCall}` : meta.call;

      if (parts === 1) {
        const flat = genreUnits.flatMap((u) => u.items);
        const lineup = interleaveBySeries(flat, channelNum * 9973);
        built.push({
          id: `${slugify(meta.name)}-${kind}-${tier}`,
          genre: displayGenre,
          mediaType: kind,
          ratingTier: tier,
          num: channelNum,
          call: callBase,
          name: displayGenre,
          itemCount: lineup.length,
          totalDurationSec: lineup.reduce((acc, x) => acc + x.durationSec, 0),
          items: lineup,
        });
        channelNum += 2;
      } else {
        const subBuckets = Array.from({ length: parts }, () => []);
        const subCounts = new Array(parts).fill(0);
        const bySize = [...genreUnits].sort((a, b) => b.items.length - a.items.length);
        for (const u of bySize) {
          let minIdx = 0;
          for (let i = 1; i < parts; i++) {
            if (subCounts[i] < subCounts[minIdx]) minIdx = i;
          }
          subBuckets[minIdx].push(...u.items);
          subCounts[minIdx] += u.items.length;
        }

        for (let i = 0; i < parts; i++) {
          if (subBuckets[i].length === 0) continue;
          const suffix = i + 1;
          const lineup = interleaveBySeries(subBuckets[i], (channelNum + i) * 9973);
          built.push({
            id: `${slugify(meta.name)}-${kind}-${tier}-${suffix}`,
            genre: displayGenre,
            mediaType: kind,
            ratingTier: tier,
            num: channelNum,
            call: `${callBase.slice(0, 3)}${suffix}`,
            name: `${displayGenre} ${suffix}`,
            itemCount: lineup.length,
            totalDurationSec: lineup.reduce((acc, x) => acc + x.durationSec, 0),
            items: lineup,
          });
          channelNum += 2;
        }
      }
    }
  }

  emitSpecs(tvGenSpecs, 'tv', 'general');
  emitSpecs(tvMatSpecs, 'tv', 'mature');
  emitSpecs(movGenSpecs, 'movie', 'general');
  emitSpecs(movMatSpecs, 'movie', 'mature');

  return built;
}

/**
 * Compute what is playing on a channel at a given timestamp `atMs`
 * using deterministic virtual-clock math. Shows play to their FULL length.
 */
export function getChannelSchedule(channel, atMs = Date.now(), countAhead = 6) {
  const items = channel.items;
  if (!items || items.length === 0) return null;

  const totalSec = channel.totalDurationSec || items.reduce((s, x) => s + x.durationSec, 0);
  if (totalSec <= 0) return null;

  const atSec = Math.floor(atMs / 1000);
  const phase = (channel.num * 1733) % totalSec;
  let cursor = (atSec + phase) % totalSec;

  let activeIdx = 0;
  let offsetSec = 0;
  for (let i = 0; i < items.length; i++) {
    if (cursor < items[i].durationSec) {
      activeIdx = i;
      offsetSec = cursor;
      break;
    }
    cursor -= items[i].durationSec;
  }

  const slots = [];
  let startMs = atMs - offsetSec * 1000;
  for (let k = 0; k < countAhead; k++) {
    const it = items[(activeIdx + k) % items.length];
    const endMs = startMs + it.durationSec * 1000;
    slots.push({
      ...it,
      startMs: Math.round(startMs),
      endMs: Math.round(endMs),
    });
    startMs = endMs;
  }

  // Include previous slots back to at least 60 minutes before atMs so the
  // proportional guide window never shows empty gaps on the left edge.
  const previous = [];
  const floorMs = atMs - 60 * 60_000;
  let prevEndMs = atMs - offsetSec * 1000;
  for (let k = 1; k <= Math.min(4, items.length) && prevEndMs > floorMs; k++) {
    const it = items[(activeIdx - k + items.length) % items.length];
    const prevStartMs = prevEndMs - it.durationSec * 1000;
    previous.unshift({
      ...it,
      startMs: Math.round(prevStartMs),
      endMs: Math.round(prevEndMs),
    });
    prevEndMs = prevStartMs;
  }

  const current = slots[0];
  return {
    id: channel.id,
    genre: channel.genre || channel.name,
    num: channel.num,
    call: channel.call,
    name: channel.name,
    itemCount: channel.itemCount,
    previous,
    now: {
      ...current,
      offsetSec,
      remainingSec: Math.max(0, current.durationSec - offsetSec),
    },
    upcoming: slots.slice(1),
  };
}
