import Gio from 'gi://Gio';
import GLib from 'gi://GLib';

const MPRIS_PREFIX = 'org.mpris.MediaPlayer2.';
const MPRIS_PATH = '/org/mpris/MediaPlayer2';
const MPRIS_PLAYER_IFACE = 'org.mpris.MediaPlayer2.Player';
const MPRIS_ROOT_IFACE = 'org.mpris.MediaPlayer2';
const PROPS_IFACE = 'org.freedesktop.DBus.Properties';

export class MprisManager {
    constructor(onUpdate) {
        this._onUpdate = onUpdate;
        this._players = new Map();
        this._activeBus = null;
        this._manualBus = null;
        this._nameOwnerSub = 0;
        this._propsSub = 0;
        this._seekedSub = 0;
        this._destroyed = false;

        this._nameOwnerSub = Gio.DBus.session.signal_subscribe(
            'org.freedesktop.DBus',
            'org.freedesktop.DBus',
            'NameOwnerChanged',
            '/org/freedesktop/DBus',
            null,
            Gio.DBusSignalFlags.NONE,
            (_conn, _sender, _path, _iface, _signal, params) => {
                if (this._destroyed)
                    return;
                const [name, _oldOwner, newOwner] = params.deepUnpack();
                if (!name.startsWith(MPRIS_PREFIX))
                    return;
                if (newOwner) {
                    this._inspectPlayer(name);
                } else {
                    this._players.delete(name);
                    if (this._manualBus === name)
                        this._manualBus = null;
                    this._pickActivePlayer();
                    this._onUpdate();
                }
            }
        );

        this._propsSub = Gio.DBus.session.signal_subscribe(
            null,
            PROPS_IFACE,
            'PropertiesChanged',
            MPRIS_PATH,
            MPRIS_PLAYER_IFACE,
            Gio.DBusSignalFlags.NONE,
            (_conn, sender, _path, _iface, _signal, params) => {
                if (this._destroyed)
                    return;
                const target = this._findBusByUniqueOrName(sender);
                if (!target) {
                    this._discoverPlayers();
                    return;
                }
                const [_ifn, changed] = params.deepUnpack();
                const info = this._players.get(target);
                if (!info)
                    return;
                if (changed.PlaybackStatus !== undefined) {
                    info.playbackStatus = String(changed.PlaybackStatus.deepUnpack() ?? 'Stopped');
                    info.positionAtMonoUs = GLib.get_monotonic_time();
                }
                if (changed.Rate !== undefined)
                    info.rate = Number(changed.Rate.deepUnpack()) || 1.0;
                if (changed.Metadata !== undefined)
                    this._applyMetadata(info, changed.Metadata.deepUnpack());
                if (changed.CanGoNext !== undefined)
                    info.canGoNext = Boolean(changed.CanGoNext.deepUnpack());
                if (changed.CanGoPrevious !== undefined)
                    info.canGoPrevious = Boolean(changed.CanGoPrevious.deepUnpack());
                if (changed.Shuffle !== undefined)
                    info.shuffle = Boolean(changed.Shuffle.deepUnpack());
                if (changed.LoopStatus !== undefined)
                    info.loopStatus = String(changed.LoopStatus.deepUnpack() ?? 'None');
                this._pickActivePlayer();
                this._onUpdate();
                if (changed.PlaybackStatus !== undefined || changed.Metadata !== undefined || changed.Rate !== undefined) {
                    this.pollPosition(() => {
                        if (!this._destroyed && target === this._activeBus)
                            this._onUpdate();
                    }, info);
                }
            }
        );

        this._seekedSub = Gio.DBus.session.signal_subscribe(
            null,
            MPRIS_PLAYER_IFACE,
            'Seeked',
            MPRIS_PATH,
            null,
            Gio.DBusSignalFlags.NONE,
            (_conn, sender, _path, _iface, _signal, params) => {
                if (this._destroyed)
                    return;
                const target = this._findBusByUniqueOrName(sender);
                if (!target)
                    return;
                const info = this._players.get(target);
                if (!info)
                    return;
                const [posUs] = params.deepUnpack();
                info.positionUs = Number(posUs) || 0;
                info.positionAtMonoUs = GLib.get_monotonic_time();
                if (target === this._activeBus)
                    this._onUpdate();
            }
        );

        this._discoverPlayers();
    }

    _findBusByUniqueOrName(sender) {
        if (this._players.has(sender))
            return sender;
        for (const [bus, info] of this._players.entries()) {
            if (info.owner === sender)
                return bus;
        }
        return null;
    }

    _discoverPlayers() {
        Gio.DBus.session.call(
            'org.freedesktop.DBus',
            '/org/freedesktop/DBus',
            'org.freedesktop.DBus',
            'ListNames',
            null,
            new GLib.VariantType('(as)'),
            Gio.DBusCallFlags.NONE,
            -1,
            null,
            (conn, res) => {
                if (this._destroyed)
                    return;
                try {
                    const [names] = conn.call_finish(res).deepUnpack();
                    for (const name of names) {
                        if (name.startsWith(MPRIS_PREFIX))
                            this._inspectPlayer(name);
                    }
                } catch (_e) {}
            }
        );
    }

    _inspectPlayer(busName) {
        Gio.DBus.session.call(
            'org.freedesktop.DBus',
            '/org/freedesktop/DBus',
            'org.freedesktop.DBus',
            'GetNameOwner',
            new GLib.Variant('(s)', [busName]),
            new GLib.VariantType('(s)'),
            Gio.DBusCallFlags.NONE,
            -1,
            null,
            (conn, res) => {
                if (this._destroyed)
                    return;
                let owner = '';
                try {
                    [owner] = conn.call_finish(res).deepUnpack();
                } catch (_e) {
                    return;
                }

                const info = this._players.get(busName) ?? {
                    busName,
                    owner,
                    identity: busName.slice(MPRIS_PREFIX.length).split('.')[0],
                    desktopEntry: '',
                    playbackStatus: 'Stopped',
                    title: '',
                    artist: '',
                    album: '',
                    artUrl: '',
                    trackId: '',
                    lengthUs: 0,
                    positionUs: 0,
                    positionAtMonoUs: GLib.get_monotonic_time(),
                    rate: 1.0,
                    canGoNext: true,
                    canGoPrevious: true,
                    shuffle: false,
                    loopStatus: 'None',
                };
                info.owner = owner;
                this._players.set(busName, info);

                Gio.DBus.session.call(
                    busName,
                    MPRIS_PATH,
                    PROPS_IFACE,
                    'GetAll',
                    new GLib.Variant('(s)', [MPRIS_ROOT_IFACE]),
                    new GLib.VariantType('(a{sv})'),
                    Gio.DBusCallFlags.NONE,
                    -1,
                    null,
                    (c2, r2) => {
                        if (this._destroyed)
                            return;
                        try {
                            const [rootProps] = c2.call_finish(r2).deepUnpack();
                            if (rootProps.Identity)
                                info.identity = String(rootProps.Identity.deepUnpack());
                            if (rootProps.DesktopEntry)
                                info.desktopEntry = String(rootProps.DesktopEntry.deepUnpack());
                        } catch (_e) {}
                    }
                );

                Gio.DBus.session.call(
                    busName,
                    MPRIS_PATH,
                    PROPS_IFACE,
                    'GetAll',
                    new GLib.Variant('(s)', [MPRIS_PLAYER_IFACE]),
                    new GLib.VariantType('(a{sv})'),
                    Gio.DBusCallFlags.NONE,
                    -1,
                    null,
                    (c3, r3) => {
                        if (this._destroyed)
                            return;
                        try {
                            const [props] = c3.call_finish(r3).deepUnpack();
                            if (props.PlaybackStatus !== undefined)
                                info.playbackStatus = String(props.PlaybackStatus.deepUnpack() ?? 'Stopped');
                            if (props.Metadata !== undefined)
                                this._applyMetadata(info, props.Metadata.deepUnpack());
                            if (props.Position !== undefined) {
                                info.positionUs = Number(props.Position.deepUnpack()) || 0;
                                info.positionAtMonoUs = GLib.get_monotonic_time();
                            }
                            if (props.Rate !== undefined)
                                info.rate = Number(props.Rate.deepUnpack()) || 1.0;
                            if (props.CanGoNext !== undefined)
                                info.canGoNext = Boolean(props.CanGoNext.deepUnpack());
                            if (props.CanGoPrevious !== undefined)
                                info.canGoPrevious = Boolean(props.CanGoPrevious.deepUnpack());
                            if (props.Shuffle !== undefined)
                                info.shuffle = Boolean(props.Shuffle.deepUnpack());
                            if (props.LoopStatus !== undefined)
                                info.loopStatus = String(props.LoopStatus.deepUnpack() ?? 'None');
                            this._pickActivePlayer();
                            this._onUpdate();
                        } catch (_e) {}
                    }
                );
            }
        );
    }

    _applyMetadata(info, rawMeta) {
        const unpackVal = (k) => {
            const v = rawMeta[k];
            if (v === undefined || v === null)
                return undefined;
            return v instanceof GLib.Variant ? v.recursiveUnpack() : v;
        };
        const title = unpackVal('xesam:title');
        const artists = unpackVal('xesam:artist');
        const album = unpackVal('xesam:album');
        const artUrl = unpackVal('mpris:artUrl');
        const trackId = unpackVal('mpris:trackid');
        const len = unpackVal('mpris:length');

        info.title = typeof title === 'string' ? title : '';
        if (Array.isArray(artists))
            info.artist = artists.filter(Boolean).join(', ');
        else if (typeof artists === 'string')
            info.artist = artists;
        else
            info.artist = '';

        info.album = typeof album === 'string' ? album : '';
        info.artUrl = typeof artUrl === 'string' ? artUrl : '';
        info.trackId = typeof trackId === 'string' ? trackId : '';
        info.lengthUs = Number(len) || 0;
    }

    _pickActivePlayer() {
        if (this._manualBus && this._players.has(this._manualBus)) {
            this._activeBus = this._manualBus;
            return;
        }
        this._manualBus = null;

        let playing = null;
        let pausedWithTrack = null;
        let fallback = null;

        for (const info of this._players.values()) {
            if (info.playbackStatus === 'Playing') {
                playing = info;
                break;
            }
            if (!pausedWithTrack && info.playbackStatus === 'Paused' && info.title)
                pausedWithTrack = info;
            if (!fallback && info.title)
                fallback = info;
        }
        const chosen = playing ?? pausedWithTrack ?? fallback;
        this._activeBus = chosen ? chosen.busName : null;
    }

    getPlayers() {
        const list = [];
        for (const info of this._players.values()) {
            if (info.title || info.playbackStatus !== 'Stopped' || info.busName === this._activeBus)
                list.push(info);
        }
        return list.length > 0 ? list : Array.from(this._players.values());
    }

    get playerCount() {
        return this.getPlayers().length;
    }

    setActivePlayer(busName) {
        if (!busName || !this._players.has(busName))
            return false;
        this._manualBus = busName;
        this._activeBus = busName;
        this._onUpdate();
        this.pollPosition(() => {
            if (!this._destroyed && this._activeBus === busName)
                this._onUpdate();
        }, this._players.get(busName));
        return true;
    }

    cyclePlayer() {
        const list = this.getPlayers();
        if (list.length <= 1)
            return this.active;
        const idx = list.findIndex((p) => p.busName === this._activeBus);
        const next = list[(idx + 1) % list.length];
        this.setActivePlayer(next.busName);
        return next;
    }

    get active() {
        return this._activeBus ? this._players.get(this._activeBus) ?? null : null;
    }

    getInterpolatedPositionUs(info = this.active) {
        if (!info)
            return 0;
        if (info.playbackStatus !== 'Playing')
            return info.positionUs || 0;
        const rate = info.rate > 0 ? info.rate : 1.0;
        const anchor = info.positionAtMonoUs || GLib.get_monotonic_time();
        const dtUs = Math.max(0, GLib.get_monotonic_time() - anchor);
        const est = (info.positionUs || 0) + dtUs * rate;
        return info.lengthUs > 0 ? Math.min(info.lengthUs, est) : est;
    }

    pollPosition(cb, targetInfo = null) {
        const info = targetInfo ?? this.active;
        if (!info)
            return;
        Gio.DBus.session.call(
            info.busName,
            MPRIS_PATH,
            PROPS_IFACE,
            'Get',
            new GLib.Variant('(ss)', [MPRIS_PLAYER_IFACE, 'Position']),
            new GLib.VariantType('(v)'),
            Gio.DBusCallFlags.NONE,
            -1,
            null,
            (conn, res) => {
                if (this._destroyed)
                    return;
                try {
                    const [v] = conn.call_finish(res).deepUnpack();
                    info.positionUs = Number(v.deepUnpack()) || 0;
                    info.positionAtMonoUs = GLib.get_monotonic_time();
                    cb(info);
                } catch (_e) {}
            }
        );
    }

    playPause() {
        this._callPlayer('PlayPause');
    }

    next() {
        this._callPlayer('Next');
    }

    previous() {
        this._callPlayer('Previous');
    }

    toggleShuffle() {
        const info = this.active;
        if (!info)
            return;
        const next = !info.shuffle;
        Gio.DBus.session.call(
            info.busName,
            MPRIS_PATH,
            PROPS_IFACE,
            'Set',
            new GLib.Variant('(ssv)', [MPRIS_PLAYER_IFACE, 'Shuffle', new GLib.Variant('b', next)]),
            null,
            Gio.DBusCallFlags.NONE,
            -1,
            null,
            () => {
                info.shuffle = next;
                this._onUpdate();
            }
        );
    }

    cycleLoop() {
        const info = this.active;
        if (!info)
            return;
        const order = ['None', 'Playlist', 'Track'];
        const next = order[(order.indexOf(info.loopStatus) + 1) % order.length];
        Gio.DBus.session.call(
            info.busName,
            MPRIS_PATH,
            PROPS_IFACE,
            'Set',
            new GLib.Variant('(ssv)', [MPRIS_PLAYER_IFACE, 'LoopStatus', new GLib.Variant('s', next)]),
            null,
            Gio.DBusCallFlags.NONE,
            -1,
            null,
            () => {
                info.loopStatus = next;
                this._onUpdate();
            }
        );
    }

    seekRatio(ratio) {
        const info = this.active;
        if (!info || info.lengthUs <= 0 || !info.trackId)
            return;
        const posUs = Math.max(0, Math.min(info.lengthUs, Math.round(ratio * info.lengthUs)));
        Gio.DBus.session.call(
            info.busName,
            MPRIS_PATH,
            MPRIS_PLAYER_IFACE,
            'SetPosition',
            new GLib.Variant('(ox)', [info.trackId, posUs]),
            null,
            Gio.DBusCallFlags.NONE,
            -1,
            null,
            () => {
                info.positionUs = posUs;
                info.positionAtMonoUs = GLib.get_monotonic_time();
                this._onUpdate();
            }
        );
    }

    _callPlayer(method) {
        const info = this.active;
        if (!info)
            return;
        Gio.DBus.session.call(
            info.busName,
            MPRIS_PATH,
            MPRIS_PLAYER_IFACE,
            method,
            null,
            null,
            Gio.DBusCallFlags.NONE,
            -1,
            null,
            null
        );
    }

    destroy() {
        this._destroyed = true;
        if (this._nameOwnerSub) {
            Gio.DBus.session.signal_unsubscribe(this._nameOwnerSub);
            this._nameOwnerSub = 0;
        }
        if (this._propsSub) {
            Gio.DBus.session.signal_unsubscribe(this._propsSub);
            this._propsSub = 0;
        }
        if (this._seekedSub) {
            Gio.DBus.session.signal_unsubscribe(this._seekedSub);
            this._seekedSub = 0;
        }
        this._players.clear();
        this._activeBus = null;
        this._manualBus = null;
    }
}
