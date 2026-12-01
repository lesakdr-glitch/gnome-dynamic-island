import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import Soup from 'gi://Soup?version=3.0';

const LRCLIB_GET_URL = 'https://lrclib.net/api/get';
const LRCLIB_SEARCH_URL = 'https://lrclib.net/api/search';
const USER_AGENT = 'gnome-atoll/1.0';
const LRC_TAG_RE = /\[(\d{1,3}):(\d{2})(?:\.(\d{1,3}))?\]/g;
const WORD_TAG_RE = /<(\d{1,3}):(\d{2})(?:\.(\d{1,3}))?>/g;

function parseWordTimedSegment(rawSegment) {
    WORD_TAG_RE.lastIndex = 0;
    const tags = [];
    let m;
    while ((m = WORD_TAG_RE.exec(rawSegment)) !== null) {
        const min = parseInt(m[1], 10);
        const sec = parseInt(m[2], 10);
        const fracRaw = m[3] ?? '0';
        const frac = parseInt(fracRaw, 10) / Math.pow(10, fracRaw.length);
        tags.push({ idx: m.index, end: WORD_TAG_RE.lastIndex, time: min * 60 + sec + frac });
    }
    if (tags.length === 0)
        return { text: rawSegment.trim(), wordEntries: null };

    const wordEntries = [];
    for (let i = 0; i < tags.length; i++) {
        const start = tags[i].end;
        const end = i + 1 < tags.length ? tags[i + 1].idx : rawSegment.length;
        const chunk = rawSegment.slice(start, end).trim();
        if (!chunk)
            continue;
        for (const w of chunk.split(/\s+/).filter(Boolean))
            wordEntries.push({ time: tags[i].time, text: w });
    }
    const cleanText = rawSegment.replace(WORD_TAG_RE, '').replace(/\s{2,}/g, ' ').trim();
    return { text: cleanText, wordEntries: wordEntries.length > 0 ? wordEntries : null };
}

const SPEED_VARIANT_RE = /\b(slowed|speed\s*up|sped\s*up|nightcore|reverb)\b/i;
const BRACKET_NOISE_RE = /\s*[\(\[]\s*(?:slowed|speed\s*up|sped\s*up|reverb|nightcore|remix|official|lyric(?:\s+video)?|lyrics|audio|music\s+video|video|visualizer|explicit|clean|prod\.?|feat\.?|ft\.?|featuring|clip|клип|премьера|сниппет)[^\)\]]*[\)\]]/gi;
const FEAT_TAIL_RE = /\s+(?:feat\.?|ft\.?|featuring)\s+.*$/i;
const CHANNEL_TAIL_RE = /\s*(?:\||\/\/|—)\s*.*$/;
const TOPIC_SUFFIX_RE = /\s*-\s*Topic$/i;

export function cleanMetadata(title = '', artist = '') {
    const rawTitle = String(title || '').trim();
    const rawArtist = String(artist || '').trim();
    const isSpeedVariant = SPEED_VARIANT_RE.test(rawTitle) || SPEED_VARIANT_RE.test(rawArtist);

    const cleanField = (str, stripTopic) => {
        let s = str;
        if (stripTopic)
            s = s.replace(TOPIC_SUFFIX_RE, '');
        s = s.replace(CHANNEL_TAIL_RE, '');
        s = s.replace(BRACKET_NOISE_RE, '');
        s = s.replace(FEAT_TAIL_RE, '');
        s = s.replace(/\s{2,}/g, ' ').replace(/[\s\-–]+$/g, '').trim();
        return s;
    };

    const cleanTitle = cleanField(rawTitle, false) || rawTitle;
    const cleanArtist = cleanField(rawArtist, true) || rawArtist.replace(TOPIC_SUFFIX_RE, '').trim();

    return { cleanTitle, cleanArtist, isSpeedVariant };
}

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
            const { text, wordEntries } = parseWordTimedSegment(rawLine.slice(lastIdx));
            for (const time of times)
                parsed.push({ time, text, wordEntries });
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
        const { cleanTitle, cleanArtist, isSpeedVariant } = cleanMetadata(title, artist);
        const key = `${cleanArtist.toLowerCase()}\0${cleanTitle.toLowerCase()}`;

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
            this._fetchFromApi(
                { artist, title, album, durationSec, cleanArtist, cleanTitle, isSpeedVariant },
                cachePath,
                key,
                cancellable
            );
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
        const step1Url = `${LRCLIB_GET_URL}?${buildQuery({
            artist_name: meta.artist,
            track_name: meta.title,
            album_name: meta.album,
            duration: meta.durationSec > 0 ? meta.durationSec : undefined,
        })}`;

        const runStep3Search = () => {
            if (this._destroyed || cancellable.is_cancelled() || this._trackKey !== key)
                return;
            const q = [meta.cleanArtist, meta.cleanTitle].filter(Boolean).join(' ').trim();
            if (!q) {
                this._saveToCache(cachePath, { syncedLyrics: '', plainLyrics: '' });
                return;
            }
            const searchUrl = `${LRCLIB_SEARCH_URL}?${buildQuery({ q })}`;
            this._httpGetJson(searchUrl, cancellable, (s3, list) => {
                if (this._destroyed || cancellable.is_cancelled() || this._trackKey !== key)
                    return;
                const best = this._pickSearchResult(
                    list,
                    meta.cleanTitle,
                    meta.cleanArtist,
                    meta.durationSec,
                    meta.isSpeedVariant
                );
                const payload = best
                    ? { syncedLyrics: best.syncedLyrics || '', plainLyrics: best.plainLyrics || '' }
                    : { syncedLyrics: '', plainLyrics: '' };
                if (s3 === Soup.Status.OK)
                    this._saveToCache(cachePath, payload);
                this._applyPayload(payload);
            });
        };

        const runStep2Clean = () => {
            if (this._destroyed || cancellable.is_cancelled() || this._trackKey !== key)
                return;
            const changed = meta.cleanTitle !== meta.title || meta.cleanArtist !== meta.artist;
            if (!changed) {
                runStep3Search();
                return;
            }
            const step2Url = `${LRCLIB_GET_URL}?${buildQuery({
                artist_name: meta.cleanArtist,
                track_name: meta.cleanTitle,
                duration: !meta.isSpeedVariant && meta.durationSec > 0 ? meta.durationSec : undefined,
            })}`;
            this._httpGetJson(step2Url, cancellable, (s2, data2) => {
                if (this._destroyed || cancellable.is_cancelled() || this._trackKey !== key)
                    return;
                if (s2 === Soup.Status.OK && data2 && (data2.syncedLyrics || data2.plainLyrics)) {
                    const payload = {
                        syncedLyrics: data2.syncedLyrics || '',
                        plainLyrics: data2.plainLyrics || '',
                    };
                    this._saveToCache(cachePath, payload);
                    this._applyPayload(payload);
                    return;
                }
                runStep3Search();
            });
        };

        this._httpGetJson(step1Url, cancellable, (s1, data1) => {
            if (this._destroyed || cancellable.is_cancelled() || this._trackKey !== key)
                return;
            if (s1 === Soup.Status.OK && data1 && (data1.syncedLyrics || data1.plainLyrics)) {
                const payload = {
                    syncedLyrics: data1.syncedLyrics || '',
                    plainLyrics: data1.plainLyrics || '',
                };
                this._saveToCache(cachePath, payload);
                this._applyPayload(payload);
                return;
            }
            if (s1 === Soup.Status.NOT_FOUND || s1 === Soup.Status.OK)
                runStep2Clean();
        });
    }

    _pickSearchResult(list, cleanTitle, cleanArtist, durationSec, isSpeedVariant) {
        if (!Array.isArray(list) || list.length === 0)
            return null;
        const targetTitle = cleanTitle.toLowerCase();
        const targetArtist = cleanArtist.toLowerCase();
        let best = null;
        let bestScore = -Infinity;

        for (const item of list) {
            if (!item || (!item.syncedLyrics && !item.plainLyrics))
                continue;
            let score = item.syncedLyrics ? 1000 : 100;
            const itemTitle = String(item.trackName || item.name || '').trim().toLowerCase();
            const itemArtist = String(item.artistName || '').trim().toLowerCase();

            const titleExact = targetTitle && itemTitle === targetTitle;
            const artistExact = targetArtist && (itemArtist === targetArtist || itemArtist.includes(targetArtist) || targetArtist.includes(itemArtist));
            if (titleExact)
                score += 200;
            if (artistExact)
                score += 200;

            if (!isSpeedVariant && durationSec > 0 && typeof item.duration === 'number') {
                const diff = Math.abs(item.duration - durationSec);
                if (diff <= 5)
                    score += 150;
                else
                    score -= Math.min(100, diff);
            }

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

        const t = Math.max(0, positionSec) + 0.12;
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
                lineIndex: -1,
                words: [],
                activeWordIdx: -1,
            };
        }

        const line = lines[activeIdx];
        const current = line?.text ?? '';
        let words = [];
        let activeWordIdx = -1;

        if (line?.wordEntries && line.wordEntries.length > 0) {
            words = line.wordEntries.map((e) => e.text);
            for (let i = 0; i < line.wordEntries.length; i++) {
                if (line.wordEntries[i].time <= t)
                    activeWordIdx = i;
                else
                    break;
            }
            if (activeWordIdx < 0)
                activeWordIdx = 0;
        } else if (current) {
            words = current.split(/\s+/).filter(Boolean);
            if (words.length > 0) {
                const nextTime = activeIdx + 1 < lines.length ? lines[activeIdx + 1].time : line.time + 5.5;
                const rawSpan = Math.max(0.7, nextTime - line.time);
                const estSpan = Math.min(rawSpan, Math.max(1.4, words.length * 0.44));
                const elapsed = Math.max(0, t - line.time);
                const progress = Math.max(0, Math.min(0.999, elapsed / estSpan));

                const weights = words.map((w) => Math.max(2, w.replace(/[^\p{L}\p{N}]/gu, '').length));
                const totalW = weights.reduce((a, b) => a + b, 0);
                let acc = 0;
                activeWordIdx = words.length - 1;
                for (let i = 0; i < words.length; i++) {
                    acc += weights[i] / totalW;
                    if (progress < acc) {
                        activeWordIdx = i;
                        break;
                    }
                }
            }
        }

        return {
            current,
            next: lines[activeIdx + 1]?.text ?? '',
            synced: true,
            hasLyrics: true,
            lineIndex: activeIdx,
            words,
            activeWordIdx,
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
