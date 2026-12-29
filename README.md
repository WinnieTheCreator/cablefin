# Cablefin

![Cablefin — Your personal media library as 90s live cable TV](assets/cablefin-slide.png)

A fullscreen retro 90s cable-style live TV web app for your self-hosted Jellyfin server. Turn your own media library into always-on genre channels that sync globally on a shared schedule—without keeping your server busy when nobody is watching.

> **Support Cablefin**
> If you enjoy Cablefin and want to help keep development going, please consider supporting me on Patreon:
> **[https://www.patreon.com/cw/winniethecreator](https://www.patreon.com/cw/winniethecreator)**

## Features

- **Automatic Genre Channels:** Builds exclusive channels directly from your Jellyfin genres. Movies and TV shows are strictly separated onto their own channels, small genres merge automatically to prevent repeats, and large genres split into subchannels as your library grows.
- **Shared Live Schedule:** Deterministic virtual clock math puts every viewer at the exact same timestamp in a show or movie, with no cutoffs and full-length runtimes.
- **Zero-Idle On-Demand Streaming:** Nothing transcodes or streams until someone tunes in. Streams stop automatically when viewers leave or switch channels, and idle look-ahead pre-encoding can optionally cache upcoming titles when nobody is watching.
- **Interactive Guide:** Proportional 90-minute grid with live timeline cursor, gap-free backfill for already-airing programs, and forward browsing up to +24 hours.
- **Retro Broadcast HUD:** Minimal floating controls matching classic cable box overlays—speaker mute toggle, segmented volume meter, mouse-wheel volume, previous/next channel buttons, fullscreen toggle, and a bottom scrub bar with rewind and a `LIVE` resync button.
- **Subtitles:** Automatically picks English audio and English subtitles, fetches missing subtitles on demand via Jellyfin's remote subtitle providers (such as Open Subtitles), shows a `CC` loading indicator while muted, and shifts subtitles upward when the scrub bar is visible.
- **Mobile & Desktop Ready:** Responsive portrait/landscape layouts, touch targets, Media Session integration, native hardware volume routing, automatic fullscreen on phone rotation, and PWA manifest support.

## Setup

1. Install dependencies:
   ```bash
   npm install
   ```
2. Copy `.env.example` to `.env` and add your Jellyfin server URL and API key (create one in *Jellyfin Dashboard -> Administration -> API Keys*):
   ```env
   JELLYFIN_URL=http://localhost:8096
   JELLYFIN_API_KEY=your_api_key_here
   PORT=3000
   ```
3. Start Cablefin:
   ```bash
   npm start
   ```
4. Open `http://localhost:3000` (or `http://<your-host-ip>:3000` on your local network).

If `JELLYFIN_API_KEY` is not set yet, Cablefin runs with built-in fictional placeholder listings so you can explore the guide interface right away.

## Controls

| Input | Action |
| --- | --- |
| `↑` / `↓` or `‹` / `›` buttons | Switch channels |
| `F` or fullscreen button | Toggle fullscreen |
| `Esc` / `G` | Exit fullscreen |
| `M` or speaker icon | Mute / unmute |
| `←` / `→`, `-` / `+`, or mouse wheel over video | Adjust volume |
| `[` / `]` or `Shift+←` / `Shift+→` (or swipe header) | Browse guide ±30 minutes |
| Click clock badge | Return guide to live time |
| Scrub bar / `LIVE` button | Rewind current program / jump back to live |

## Notes

- Your Jellyfin API key stays strictly on the server—playlists, segments, subtitles, thumbnails, and direct streams are proxied through Cablefin's API routes.
- Force a library rescan anytime with `POST http://localhost:3000/api/sync`.
- Optional idle pre-encoding is disabled unless `PREENCODE_DIR` is configured in `.env`.
- Optional qBittorrent Alt Speed Limit throttling can be enabled with `QBITTORRENT_URL` in `.env`.

## Support

Want to support updates, bug fixes, and new features?
Join or tip on Patreon: **[https://www.patreon.com/cw/winniethecreator](https://www.patreon.com/cw/winniethecreator)**
