import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import Soup from 'gi://Soup?version=3.0';

const LRCLIB_GET_URL = 'https://lrclib.net/api/get';
const LRCLIB_SEARCH_URL = 'https://lrclib.net/api/search';
const USER_AGENT = 'gnome-atoll/1.0';
const LRC_TAG_RE = /\[(\d{1,3}):(\d{2})(?:\.(\d{1,3}))?\]/g;

export function parseLrc(lrcText, plainText = '') {
    if (typeof lrcText === 'string' && lrcText.trim().length > 0) {
        const parsed = [];
        for (const rawLine of lrcText.split(/\r?\n/)) {
            LRC_TAG_RE.lastIndex = 0;
            const times = [];
            let match;
            let lastIdx = 0;
            while ((match = LRC_TAG_RE.exec(rawLine)) !== null) {
                const min = parseInt(match[1], 10);
                const sec = parseInt(match[2], 10);
                const fracRaw = match[3] ?? '0';
                const frac = parseInt(fracRaw, 10) / Math.pow(10, fracRaw.length);
                times.push(min * 60 + sec + frac);
                lastIdx = LRC_TAG_RE.lastIndex;
            }
            if (times.length === 0)
                continue;
            const text = rawLine.slice(lastIdx).trim();
            for (const time of times)
                parsed.push({ time, text });
        }
        if (parsed.length > 0) {
            parsed.sort((a, b) => a.time - b.time);
            return { synced: true, lines: parsed };
        }
    }

    if (typeof plainText === 'string' && plainText.trim().length > 0) {
        const lines = plainText
            .split(/\r?\n/)
            .map((s) => s.trim())
            .filter((s) => s.length > 0)
            .map((text, idx) => ({ time: idx, text }));
        if (lines.length > 0)
            return { synced: false, lines };
    }

    return { synced: false, lines: [] };
}

function buildQuery(params) {
    const parts = [];
    for (const [k, v] of Object.entries(params)) {
        if (v === undefined || v === null || v === '')
            continue;
        const ek = GLib.Uri.escape_string(String(k), null, true);
        const ev = GLib.Uri.escape_string(String(v), null, true);
        parts.push(`${ek}=${ev}`);
    }
    return parts.join('&');
}

export class LyricsManager {
    constructor(onUpdate) {
        this._onUpdate = onUpdate;
        this._destroyed = false;
        this._session = new Soup.Session({ user_agent: USER_AGENT, timeout: 10 });
        this._cancellable = null;
        this._trackKey = '';
        this._parsed = { synced: false, lines: [] };
        this._cacheDir = GLib.build_filenamev([GLib.get_user_cache_dir(), 'gnome-atoll', 'lyrics']);
        this._ensureCacheDir();
    }

    _ensureCacheDir() {
        try {
            GLib.mkdir_with_parents(this._cacheDir, 0o755);
        } catch (_e) {}
    }

    _cancelInFlight() {
        if (this._cancellable) {
            this._cancellable.cancel();
            this._cancellable = null;
        }
    }

    clear() {
        this._cancelInFlight();
        if (this._trackKey !== '' || this._parsed.lines.length > 0) {
            this._trackKey = '';
            this._parsed = { synced: false, lines: [] };
            this._onUpdate?.();
        }
    }

    setTrack(media) {
        if (this._destroyed)
            return;
        if (!media || !media.title) {
            this.clear();
            return;
        }

        const title = String(media.title || '').trim();
        const artist = String(media.artist || '').trim();
        const album = String(media.album || '').trim();
        const durationSec = media.lengthUs > 0 ? Math.round(media.lengthUs / 1e6) : 0;
        const key = `${artist}\0${title}\0${album}\0${durationSec}`;

        if (key === this._trackKey)
            return;

        this._trackKey = key;
        this._parsed = { synced: false, lines: [] };
        this._cancelInFlight();
        this._onUpdate?.();

        const hash = GLib.compute_checksum_for_string(GLib.ChecksumType.SHA256, key, -1);
        const cachePath = GLib.build_filenamev([this._cacheDir, `${hash}.json`]);
        const cancellable = new Gio.Cancellable();
        this._cancellable = cancellable;

        this._loadFromCache(cachePath, cancellable, (cached) => {
            if (this._destroyed || cancellable.is_cancelled() || this._trackKey !== key)
                return;
            if (cached) {
                this._applyPayload(cached);
                return;
            }
            this._fetchFromApi({ artist, title, album, durationSec }, cachePath, key, cancellable);
        });
    }

    _loadFromCache(cachePath, cancellable, cb) {
        const file = Gio.File.new_for_path(cachePath);
        file.load_contents_async(cancellable, (src, res) => {
            if (this._destroyed || cancellable.is_cancelled()) {
                cb(null);
                return;
            }
            try {
                const [ok, bytes] = src.load_contents_finish(res);
                if (!ok) {
                    cb(null);
                    return;
                }
                const text = new TextDecoder('utf-8').decode(bytes);
                cb(JSON.parse(text));
            } catch (_e) {
                cb(null);
            }
        });
    }

    _saveToCache(cachePath, payload) {
        if (this._destroyed)
            return;
        this._ensureCacheDir();
        try {
            const file = Gio.File.new_for_path(cachePath);
            const data = new TextEncoder().encode(JSON.stringify(payload));
            file.replace_contents_async(
                data,
                null,
                false,
                Gio.FileCreateFlags.REPLACE_DESTINATION,
                null,
                (src, res) => {
                    try {
                        src.replace_contents_finish(res);
                    } catch (_e) {}
                }
            );
        } catch (_e) {}
    }

    _httpGetJson(url, cancellable, cb) {
        if (this._destroyed || !this._session) {
            cb(0, null);
            return;
        }
        const msg = Soup.Message.new('GET', url);
        if (!msg) {
            cb(0, null);
            return;
        }
        msg.get_request_headers().replace('User-Agent', USER_AGENT);
        this._session.send_and_read_async(msg, GLib.PRIORITY_DEFAULT, cancellable, (sess, res) => {
            if (this._destroyed || cancellable.is_cancelled()) {
                cb(0, null);
                return;
            }
            try {
                const bytes = sess.send_and_read_finish(res);
                const status = msg.get_status();
                if (status !== Soup.Status.OK || !bytes) {
                    cb(status, null);
                    return;
                }
                const raw = new TextDecoder('utf-8').decode(bytes.get_data());
                cb(status, JSON.parse(raw));
            } catch (_e) {
                cb(msg.get_status() || 0, null);
            }
        });
    }

    _fetchFromApi(meta, cachePath, key, cancellable) {
        const query = buildQuery({
            artist_name: meta.artist,
            track_name: meta.title,
            album_name: meta.album,
            duration: meta.durationSec > 0 ? meta.durationSec : undefined,
        });
        const getUrl = `${LRCLIB_GET_URL}?${query}`;

        this._httpGetJson(getUrl, cancellable, (status, data) => {
            if (this._destroyed || cancellable.is_cancelled() || this._trackKey !== key)
                return;
            if (status === Soup.Status.OK && data && (data.syncedLyrics || data.plainLyrics)) {
                const payload = {
                    syncedLyrics: data.syncedLyrics || '',
                    plainLyrics: data.plainLyrics || '',
                };
                this._saveToCache(cachePath, payload);
                this._applyPayload(payload);
                return;
            }

            if (status === Soup.Status.NOT_FOUND || status === Soup.Status.OK) {
                const q = [meta.artist, meta.title].filter(Boolean).join(' ').trim();
                if (!q) {
                    this._saveToCache(cachePath, { syncedLyrics: '', plainLyrics: '' });
                    return;
                }
                const searchUrl = `${LRCLIB_SEARCH_URL}?${buildQuery({ q })}`;
                this._httpGetJson(searchUrl, cancellable, (s2, list) => {
                    if (this._destroyed || cancellable.is_cancelled() || this._trackKey !== key)
                        return;
                    const best = this._pickSearchResult(list, meta.durationSec);
                    const payload = best
                        ? { syncedLyrics: best.syncedLyrics || '', plainLyrics: best.plainLyrics || '' }
                        : { syncedLyrics: '', plainLyrics: '' };
                    if (s2 === Soup.Status.OK)
                        this._saveToCache(cachePath, payload);
                    this._applyPayload(payload);
                });
            }
        });
    }

    _pickSearchResult(list, durationSec) {
        if (!Array.isArray(list) || list.length === 0)
            return null;
        let best = null;
        let bestScore = -Infinity;
        for (const item of list) {
            if (!item || (!item.syncedLyrics && !item.plainLyrics))
                continue;
            let score = item.syncedLyrics ? 100 : 10;
            if (durationSec > 0 && typeof item.duration === 'number')
                score -= Math.min(50, Math.abs(item.duration - durationSec));
            if (score > bestScore) {
                bestScore = score;
                best = item;
            }
        }
        return best;
    }

    _applyPayload(payload) {
        if (this._destroyed)
            return;
        this._parsed = parseLrc(payload?.syncedLyrics, payload?.plainLyrics);
        this._onUpdate?.();
    }

    get hasLyrics() {
        return this._parsed.lines.length > 0;
    }

    get isSynced() {
        return Boolean(this._parsed.synced && this._parsed.lines.length > 0);
    }

    getLinesAt(positionSec) {
        const { synced, lines } = this._parsed;
        if (lines.length === 0)
            return { current: '', next: '', synced: false, hasLyrics: false };

        if (!synced) {
            return {
                current: lines[0]?.text ?? '',
                next: lines[1]?.text ?? '',
                synced: false,
                hasLyrics: true,
            };
        }

        const t = Math.max(0, positionSec) + 0.15;
        let activeIdx = -1;
        let lo = 0;
        let hi = lines.length - 1;
        while (lo <= hi) {
            const mid = (lo + hi) >> 1;
            if (lines[mid].time <= t) {
                activeIdx = mid;
                lo = mid + 1;
            } else {
                hi = mid - 1;
            }
        }

        if (activeIdx < 0) {
            return {
                current: '',
                next: lines[0]?.text ?? '',
                synced: true,
                hasLyrics: true,
            };
        }

        return {
            current: lines[activeIdx]?.text ?? '',
            next: lines[activeIdx + 1]?.text ?? '',
            synced: true,
            hasLyrics: true,
        };
    }

    destroy() {
        this._destroyed = true;
        this._cancelInFlight();
        if (this._session) {
            try {
                this._session.abort();
            } catch (_e) {}
            this._session = null;
        }
        this._parsed = { synced: false, lines: [] };
        this._onUpdate = null;
    }
}
