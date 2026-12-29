import 'dotenv/config';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const ROOT_DIR = path.resolve(__dirname, '..');

export const config = {
  jellyfinUrl: (process.env.JELLYFIN_URL || 'http://localhost:8096').replace(/\/+$/, ''),
  jellyfinApiKey: (process.env.JELLYFIN_API_KEY || '').trim(),
  jellyfinUserId: (process.env.JELLYFIN_USER_ID || '').trim(),
  port: Number(process.env.PORT || 3000),
  host: process.env.HOST || '0.0.0.0',
  syncIntervalMin: Math.max(5, Number(process.env.SYNC_INTERVAL_MIN || 360)),
  idleTimeoutSec: Math.max(10, Number(process.env.IDLE_TIMEOUT_SEC || 25)),
  dataDir: path.join(ROOT_DIR, 'data'),
  webDir: path.join(ROOT_DIR, 'web'),
  hlsDistDir: path.join(ROOT_DIR, 'node_modules', 'hls.js', 'dist'),
  preencodeDir: (process.env.PREENCODE_DIR || '').trim(),
  preencodeMaxGB: Math.max(5, Number(process.env.PREENCODE_MAX_GB || 50)),
  preencodeFfmpeg: (process.env.PREENCODE_FFMPEG || 'ffmpeg').trim(),
  preencodeEnabled: (process.env.PREENCODE_ENABLED || 'true').toLowerCase() !== 'false',
};

export function isJellyfinConfigured() {
  return Boolean(config.jellyfinUrl && config.jellyfinApiKey);
}
