import fs from 'node:fs/promises';
import path from 'node:path';
import { config } from './config.js';

const CACHE_FILE = path.join(config.dataDir, 'cablefin-cache.json');

export async function loadCache() {
  try {
    const raw = await fs.readFile(CACHE_FILE, 'utf8');
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

export async function saveCache(payload) {
  await fs.mkdir(config.dataDir, { recursive: true });
  await fs.writeFile(CACHE_FILE, JSON.stringify(payload), 'utf8');
}
