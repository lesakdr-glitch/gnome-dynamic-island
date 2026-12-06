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
        this._session = new Soup.Session({
            user_agent: USER_AGENT,
            timeout: 5,
            max_conns: 8,
            max_conns_per_host: 6,
        });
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
        const key = `${cleanArtist.toLowerCase()}::${cleanTitle.toLowerCase()}`;

        if (key === this._trackKey)
            return;

        this._trackKey = key;
        this._parsed = { synced: false, lines: [] };
        this._cancelInFlight();
        this._onUpdate?.();

        const hash = GLib.compute_checksum_for_bytes(
            GLib.ChecksumType.SHA256,
            new TextEncoder().encode(key)
        );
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
        const requests = [];
        const step1Url = `${LRCLIB_GET_URL}?${buildQuery({
            artist_name: meta.artist,
            track_name: meta.title,
            album_name: meta.album,
            duration: meta.durationSec > 0 ? meta.durationSec : undefined,
        })}`;
        requests.push({ kind: 'get', url: step1Url });

        const changed = meta.cleanTitle !== meta.title || meta.cleanArtist !== meta.artist;
        if (changed) {
            const step2Url = `${LRCLIB_GET_URL}?${buildQuery({
                artist_name: meta.cleanArtist,
                track_name: meta.cleanTitle,
                duration: !meta.isSpeedVariant && meta.durationSec > 0 ? meta.durationSec : undefined,
            })}`;
            requests.push({ kind: 'get', url: step2Url });
        }

        const q = [meta.cleanArtist, meta.cleanTitle].filter(Boolean).join(' ').trim();
        if (q) {
            const searchUrl = `${LRCLIB_SEARCH_URL}?${buildQuery({ q })}`;
            requests.push({ kind: 'search', url: searchUrl });
        }

        let settled = false;
        let pendingGet = requests.filter((r) => r.kind === 'get').length;
        let pendingTotal = requests.length;
        let bestGetPayload = null;
        let bestSearchPayload = null;
        let anyHttpOk = false;

        const finish = (payload, saveOk) => {
            if (settled || this._destroyed || cancellable.is_cancelled() || this._trackKey !== key)
                return;
            settled = true;
            cancellable.cancel();
            const finalPayload = payload || { syncedLyrics: '', plainLyrics: '' };
            if (saveOk)
                this._saveToCache(cachePath, finalPayload);
            this._applyPayload(finalPayload);
        };

        for (const req of requests) {
            this._httpGetJson(req.url, cancellable, (status, data) => {
                if (settled || this._destroyed || cancellable.is_cancelled() || this._trackKey !== key)
                    return;
                pendingTotal--;
                if (req.kind === 'get')
                    pendingGet--;
                if (status === Soup.Status.OK)
                    anyHttpOk = true;

                if (status === Soup.Status.OK && data) {
                    if (req.kind === 'get' && (data.syncedLyrics || data.plainLyrics)) {
                        const cand = {
                            syncedLyrics: data.syncedLyrics || '',
                            plainLyrics: data.plainLyrics || '',
                        };
                        if (cand.syncedLyrics) {
                            finish(cand, true);
                            return;
                        }
                        if (!bestGetPayload)
                            bestGetPayload = cand;
                    } else if (req.kind === 'search') {
                        const best = this._pickSearchResult(
                            data,
                            meta.cleanTitle,
                            meta.cleanArtist,
                            meta.durationSec,
                            meta.isSpeedVariant
                        );
                        if (best) {
                            bestSearchPayload = {
                                syncedLyrics: best.syncedLyrics || '',
                                plainLyrics: best.plainLyrics || '',
                            };
                        }
                    }
                }

                // Prefer exact /api/get; once all /api/get requests finish, use synced search result immediately
                if (pendingGet <= 0 && bestSearchPayload?.syncedLyrics) {
                    finish(bestSearchPayload, true);
                    return;
                }

                if (pendingTotal <= 0) {
                    const winner = bestGetPayload || bestSearchPayload;
                    finish(winner, anyHttpOk || status === Soup.Status.NOT_FOUND);
                }
            });
        }
    }

    _pickSearchResult(list, cleanTitle, cleanArtist, durationSec, isSpeedVariant) {
        if (!Array.isArray(list) || list.length === 0)
            return null;

        const norm = (s) => String(s || '')
            .toLowerCase()
            .replace(/[^\p{L}\p{N}\s]/gu, ' ')
            .replace(/\s+/g, ' ')
            .trim();

        const targetTitle = norm(cleanTitle);
        const targetArtist = norm(cleanArtist);
        if (!targetTitle)
            return null;

        const targetTokens = new Set(targetTitle.split(' ').filter(Boolean));
        let best = null;
        let bestScore = -Infinity;

        for (const item of list) {
            if (!item || (!item.syncedLyrics && !item.plainLyrics))
                continue;

            const itemTitle = norm(item.trackName || item.name || '');
            const itemArtist = norm(item.artistName || '');
            if (!itemTitle)
                continue;

            // Require title match so unrelated songs by the same artist are never picked
            let titleScore = 0;
            if (itemTitle === targetTitle) {
                titleScore = 600;
            } else if (itemTitle.includes(targetTitle) || targetTitle.includes(itemTitle)) {
                titleScore = 350;
            } else {
                const itemTokens = new Set(itemTitle.split(' ').filter(Boolean));
                let overlap = 0;
                for (const tk of targetTokens) {
                    if (itemTokens.has(tk))
                        overlap++;
                }
                const ratio = overlap / Math.max(targetTokens.size, itemTokens.size, 1);
                if (ratio < 0.6)
                    continue;
                titleScore = Math.round(300 * ratio);
            }

            const artistMatch = Boolean(
                targetArtist &&
                (itemArtist === targetArtist || itemArtist.includes(targetArtist) || targetArtist.includes(itemArtist))
            );
            if (targetArtist && !artistMatch && titleScore < 600)
                continue;

            let score = titleScore + (item.syncedLyrics ? 300 : 50) + (artistMatch ? 200 : 0);

            if (!isSpeedVariant && durationSec > 0 && typeof item.duration === 'number') {
                const diff = Math.abs(item.duration - durationSec);
                if (diff <= 5)
                    score += 150;
                else
                    score -= Math.min(120, diff);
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

        const t = Math.max(0, positionSec) + 0.35;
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
                const estSpan = Math.min(rawSpan, Math.max(1.1, words.length * 0.36));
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
