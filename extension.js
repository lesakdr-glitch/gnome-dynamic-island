import Clutter from 'gi://Clutter';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import Pango from 'gi://Pango';
import Shell from 'gi://Shell';
import St from 'gi://St';

import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import * as Volume from 'resource:///org/gnome/shell/ui/status/volume.js';
import { Extension } from 'resource:///org/gnome/shell/extensions/extension.js';

import {
    ArtworkThumb,
    EqualizerBars,
    StatsChart,
    drawAtollNotchBackdrop,
    loadArtworkPixbufAsync,
} from './notch_shape.js';
import { MprisManager } from './mpris.js';
import { LyricsManager } from './lyrics.js';
import { SystemStatsMonitor } from './stats.js';

const GAMEMODE_BUS = 'com.feralinteractive.GameMode';
const GAMEMODE_PATH = '/com/feralinteractive/GameMode';
const PROPS_IFACE = 'org.freedesktop.DBus.Properties';

const GAME_WINDOW_RE = /(?:^|[\s._-])(dota2?|cs2|hl2_linux|tf_linux|gamescope|lutris|heroic|minecraft|steam_app_\d+|.*game.*)(?:$|[\s._-])|\.exe$/i;

const W_IDLE = 164;
const W_TIMER = 252;
const W_MEDIA = 304;
const W_MEDIA_TIMER = 364;
const W_HUD = 318;
const W_NOTIF = 368;
const W_EXPANDED = 640;

const H_HUD = 40;
const H_NOTIF = 42;
const H_EXPANDED = 220;
const H_EXPANDED_LYRICS = 256;
const H_EXPANDED_TIMER = 240;
const H_EXPANDED_SINKS = 262;
const H_EXPANDED_SINKS_LYRICS = 298;
const H_EXPANDED_STATS = 324;

function fmtSeconds(sec) {
    const s = Math.max(0, Math.floor(sec));
    const m = Math.floor(s / 60);
    const r = s % 60;
    return `${String(m).padStart(2, '0')}:${String(r).padStart(2, '0')}`;
}

function findPreservedWordIndices(oldWords, newWords) {
    const n = oldWords.length;
    const m = newWords.length;
    if (n === 0 || m === 0)
        return new Set();
    const dp = Array.from({ length: n + 1 }, () => new Array(m + 1).fill(0));
    for (let i = n - 1; i >= 0; i--) {
        const oi = oldWords[i].toLowerCase();
        for (let j = m - 1; j >= 0; j--) {
            if (oi === newWords[j].toLowerCase())
                dp[i][j] = 1 + dp[i + 1][j + 1];
            else
                dp[i][j] = Math.max(dp[i + 1][j], dp[i][j + 1]);
        }
    }
    const kept = new Set();
    let i = 0;
    let j = 0;
    while (i < n && j < m) {
        if (oldWords[i].toLowerCase() === newWords[j].toLowerCase()) {
            kept.add(j);
            i++;
            j++;
        } else if (dp[i + 1][j] >= dp[i][j + 1]) {
            i++;
        } else {
            j++;
        }
    }
    return kept;
}

export default class AtollDynamicIslandExtension extends Extension {
    enable() {
        this._destroyed = false;
        this._expanded = false;
        this._activeTab = 'home';
        this._sinkPickerOpen = false;

        this._curW = W_IDLE;
        this._curH = this._getCollapsedHeight();
        this._topR = 9;
        this._botR = 16;

        this._signals = [];
        this._notifSources = new Map();
        this._notifications = [];
        this._unreadCount = 0;
        this._bannerNotif = null;
        this._bannerTimerId = 0;

        this._hudState = null;
        this._hudTimerId = 0;

        this._timerTotalSec = 300;
        this._timerRemainingSec = 300;
        this._timerRunning = false;
        this._timerTickId = 0;

        this._posTimerId = 0;
        this._wordAnimTimerId = 0;
        this._winSyncTimerId = 0;
        this._leaveTimerId = 0;
        this._lastMiniText = '';
        this._lastMiniLineText = '';
        this._lastMiniWords = [];
        this._lastMiniWordIdx = -1;
        this._lastArtUrl = null;
        this._artPixbuf = null;
        this._accentRgb = [130, 170, 255];
        this._accentSecondaryRgb = [130, 170, 255];
        this._hovered = false;

        this._settings = this.getSettings();
        this._showCameraLens = this._settings.get_boolean('show-camera-lens');
        this._collapsedSyncedLyrics = this._settings.get_boolean('collapsed-synced-lyrics');
        this._maxCollapsedWidthPct = this._settings.get_int('max-collapsed-width-percent');
        this._privacyIndicatorEnabled = this._settings.get_boolean('privacy-indicator');
        this._autoHideGames = this._settings.get_boolean('auto-hide-games');
        this._volumeOsdEnabled = this._settings.get_boolean('volume-osd');

        this._settingsSigIds = [
            this._settings.connect('changed::show-camera-lens', () => {
                this._showCameraLens = this._settings.get_boolean('show-camera-lens');
                this._backdrop?.queue_repaint();
            }),
            this._settings.connect('changed::collapsed-synced-lyrics', () => {
                this._collapsedSyncedLyrics = this._settings.get_boolean('collapsed-synced-lyrics');
                this._syncPosTimer();
                this._refreshView();
            }),
            this._settings.connect('changed::max-collapsed-width-percent', () => {
                this._maxCollapsedWidthPct = this._settings.get_int('max-collapsed-width-percent');
                this._refreshView();
            }),
            this._settings.connect('changed::privacy-indicator', () => {
                this._privacyIndicatorEnabled = this._settings.get_boolean('privacy-indicator');
                if (this._privacyIndicatorEnabled) {
                    this._initCameraMonitor();
                    this._updateMicState();
                } else {
                    this._destroyCameraMonitor();
                    this._micActive = false;
                    this._cameraActive = false;
                }
                this._applyPrivacyChange();
            }),
            this._settings.connect('changed::auto-hide-games', () => {
                this._autoHideGames = this._settings.get_boolean('auto-hide-games');
                this._syncFullscreenAndPosition(true);
            }),
            this._settings.connect('changed::volume-osd', () => {
                this._volumeOsdEnabled = this._settings.get_boolean('volume-osd');
            }),
        ];

        this._micActive = false;
        this._cameraActive = false;
        this._camPollId = 0;
        this._camCancellable = null;
        this._camCheckBusy = false;
        this._hasFuser = Boolean(GLib.find_program_in_path('fuser'));

        this._stageGrabId = 0;
        this._origOsd = null;
        this._mixer = null;
        this._mixerSignals = [];
        this._defaultSink = null;
        this._sinkSignals = [];
        this._gameModeActive = false;
        this._gmSubId = 0;
        this._gmWatchId = 0;
        this._winSignals = new Map();

        this._buildUI();
        this._initMixer();
        this._initCameraMonitor();
        this._initOsdHook();
        this._initNotificationListener();

        this._mpris = new MprisManager(() => this._onMprisChanged());
        this._lyrics = new LyricsManager(() => {
            if (!this._destroyed) {
                this._syncPosTimer();
                this._refreshView();
            }
        });
        this._stats = new SystemStatsMonitor(() => this._renderStatsValues());

        this._connect(Main.layoutManager, 'monitors-changed', () => this._syncFullscreenAndPosition(false));
        this._connect(global.display, 'in-fullscreen-changed', () => this._syncFullscreenAndPosition(false));
        this._connect(global.display, 'notify::focus-window', () => this._syncFullscreenAndPosition(false));
        this._connect(global.display, 'window-created', (_d, win) => {
            this._watchWindow(win);
            this._syncFullscreenAndPosition(false);
        });
        this._connect(global.workspace_manager, 'active-workspace-changed', () => this._syncFullscreenAndPosition(false));
        this._connect(Main.overview, 'showing', () => {
            if (this._expanded)
                this._collapse();
            this._syncFullscreenAndPosition(false);
        });
        this._connect(Main.overview, 'hidden', () => this._syncFullscreenAndPosition(false));

        for (const actor of global.get_window_actors())
            this._watchWindow(actor.meta_window);

        this._initGameModeMonitor();

        this._stageGrabId = global.stage.connect('captured-event', (_stage, event) => {
            if (!this._expanded)
                return Clutter.EVENT_PROPAGATE;
            const type = event.type();
            if (type === Clutter.EventType.KEY_PRESS && event.get_key_symbol() === Clutter.KEY_Escape) {
                this._collapse();
                return Clutter.EVENT_STOP;
            }
            if (type === Clutter.EventType.BUTTON_PRESS) {
                const [px, py] = event.get_coords();
                const [rx, ry] = this._root.get_transformed_position();
                const [rw, rh] = this._root.get_transformed_size();
                if (px < rx || px > rx + rw || py < ry || py > ry + rh)
                    this._collapse();
            }
            return Clutter.EVENT_PROPAGATE;
        });

        this._syncFullscreenAndPosition(false);
        this._refreshView();
    }

    disable() {
        this._destroyed = true;
        this._stopLeaveTimer();
        this._stopBannerTimer();
        this._stopHudTimer();
        this._stopPosTimer();
        this._stopTimerTick();
        if (this._winSyncTimerId) {
            GLib.source_remove(this._winSyncTimerId);
            this._winSyncTimerId = 0;
        }

        if (this._stageGrabId) {
            try { global.stage.disconnect(this._stageGrabId); } catch (_e) {}
            this._stageGrabId = 0;
        }

        this._restoreOsdHook();
        this._destroyNotificationListener();
        this._destroyCameraMonitor();
        this._destroyMixer();

        if (this._settings && this._settingsSigIds) {
            for (const id of this._settingsSigIds) {
                try { this._settings.disconnect(id); } catch (_e) {}
            }
            this._settingsSigIds = [];
        }
        this._settings = null;

        this._mpris?.destroy();
        this._mpris = null;

        this._lyrics?.destroy();
        this._lyrics = null;
        this._clearMiniWordActors();
        this._miniTitle?.remove_all_transitions();
        this._heroAppBtn?.remove_all_transitions();
        this._playerTooltip?.remove_all_transitions();
        this._heroTitle?.remove_all_transitions();
        this._heroArtist?.remove_all_transitions();
        this._lastMiniText = '';

        this._stats?.destroy();
        this._stats = null;

        if (this._gmSubId) {
            Gio.DBus.session.signal_unsubscribe(this._gmSubId);
            this._gmSubId = 0;
        }
        if (this._gmWatchId) {
            Gio.bus_unwatch_name(this._gmWatchId);
            this._gmWatchId = 0;
        }
        for (const [win, ids] of this._winSignals.entries()) {
            for (const id of ids) {
                try { win.disconnect(id); } catch (_e) {}
            }
        }
        this._winSignals.clear();

        for (const [obj, id] of this._signals) {
            try { obj.disconnect(id); } catch (_e) {}
        }
        this._signals = [];

        if (this._root) {
            try { Main.layoutManager.removeChrome(this._root); } catch (_e) {}
            this._root.destroy();
            this._root = null;
        }
        this._backdrop = null;
        this._artPixbuf = null;
    }

    _getCollapsedHeight() {
        const ph = Math.round(Main.panel?.height || 40);
        return Math.max(36, Math.min(44, ph));
    }

    _connect(obj, sig, cb) {
        const id = obj.connect(sig, cb);
        this._signals.push([obj, id]);
    }

    _buildUI() {
        const ch = this._getCollapsedHeight();
        this._root = new St.Widget({
            style_class: 'atoll-root',
            layout_manager: new Clutter.BinLayout(),
            reactive: true,
            track_hover: true,
            clip_to_allocation: true,
            width: W_IDLE,
            height: ch,
        });

        this._backdrop = new St.DrawingArea({
            x_expand: true,
            y_expand: true,
        });
        this._backdrop.connect('repaint', (area) => {
            const cr = area.get_context();
            const [w, h] = area.get_surface_size();
            const isIdle = !this._expanded && !this._hudState && !this._bannerNotif && !this._mpris?.active && !this._timerRunning;
            let lensMode = 'none';
            if (isIdle) {
                if (this._privacyIndicatorEnabled && this._cameraActive)
                    lensMode = 'camera';
                else if (this._privacyIndicatorEnabled && this._micActive)
                    lensMode = 'mic';
                else if (this._showCameraLens)
                    lensMode = 'lens';
            }
            const isCollapsedMedia = !this._expanded && !this._hudState && !this._bannerNotif && Boolean(this._mpris?.active);
            const isExpandedHome = this._expanded && this._activeTab === 'home' && Boolean(this._mpris?.active);
            const showGlow = isExpandedHome || isCollapsedMedia;
            const glow = showGlow ? this._accentRgb : null;
            const glow2 = showGlow ? this._accentSecondaryRgb : null;
            drawAtollNotchBackdrop(cr, w, h, this._topR, this._botR, lensMode, glow, glow2, isCollapsedMedia);
            cr.$dispose();
        });
        this._root.connect('notify::allocation', () => {
            this._backdrop?.queue_repaint();
        });
        this._root.add_child(this._backdrop);

        this._content = new St.Widget({
            style_class: 'atoll-content',
            layout_manager: new Clutter.BinLayout(),
            x_expand: true,
            y_expand: true,
        });
        this._root.add_child(this._content);

        this._root.connect('enter-event', () => {
            this._hovered = true;
            this._stopLeaveTimer();
        });
        this._root.connect('leave-event', () => {
            this._hovered = false;
            if (this._expanded && !this._sinkPickerOpen)
                this._scheduleLeaveCollapse();
        });
        this._root.connect('button-press-event', (_actor, event) => {
            if (!this._expanded && event.get_button() === 1) {
                if (this._bannerNotif && !this._bannerNotif._destroyed) {
                    this._activeTab = 'notifications';
                    this._bannerNotif = null;
                    this._stopBannerTimer();
                } else {
                    this._activeTab = 'home';
                }
                this._expand();
                return Clutter.EVENT_STOP;
            }
            return Clutter.EVENT_PROPAGATE;
        });

        // Collapsed Media / Timer pill
        this._collapsedMediaBox = new St.BoxLayout({
            style_class: 'atoll-collapsed-media',
            x_expand: true,
            y_expand: true,
            y_align: Clutter.ActorAlign.CENTER,
            visible: false,
        });
        this._miniArt = new ArtworkThumb(22, 6, false);
        this._miniTextWrap = new St.Widget({
            layout_manager: new Clutter.BinLayout(),
            x_expand: true,
            y_align: Clutter.ActorAlign.CENTER,
            clip_to_allocation: true,
        });
        this._miniTitle = new St.Label({
            style_class: 'atoll-mini-title',
            x_expand: true,
            y_align: Clutter.ActorAlign.CENTER,
        });
        this._miniTitle.clutter_text.ellipsize = Pango.EllipsizeMode.END;
        this._miniTitle.clutter_text.single_line_mode = true;
        this._miniWordsBox = new St.BoxLayout({
            style_class: 'atoll-mini-words',
            y_align: Clutter.ActorAlign.CENTER,
            visible: false,
        });
        this._miniTextWrap.add_child(this._miniTitle);
        this._miniTextWrap.add_child(this._miniWordsBox);

        this._miniTimerPill = new St.Label({
            style_class: 'atoll-timer-pill-badge',
            y_align: Clutter.ActorAlign.CENTER,
            visible: false,
        });
        this._miniTimerPill.clutter_text.ellipsize = Pango.EllipsizeMode.NONE;
        this._miniEq = new EqualizerBars(4, 20, 14);
        this._miniPrivacyDot = new St.Widget({
            style_class: 'atoll-privacy-dot-mic',
            y_align: Clutter.ActorAlign.CENTER,
            visible: false,
        });
        this._collapsedMediaBox.add_child(this._miniArt);
        this._collapsedMediaBox.add_child(this._miniTextWrap);
        this._collapsedMediaBox.add_child(this._miniTimerPill);
        this._collapsedMediaBox.add_child(this._miniEq);
        this._collapsedMediaBox.add_child(this._miniPrivacyDot);
        this._content.add_child(this._collapsedMediaBox);

        // Collapsed Inline HUD (Volume / Color)
        this._collapsedHudBox = new St.BoxLayout({
            style_class: 'atoll-collapsed-hud',
            x_expand: true,
            y_expand: true,
            y_align: Clutter.ActorAlign.CENTER,
            visible: false,
        });
        this._hudIcon = new St.Icon({ icon_size: 15, style_class: 'atoll-hud-label' });
        this._hudSwatch = new St.Widget({ style_class: 'atoll-swatch', visible: false, y_align: Clutter.ActorAlign.CENTER });
        this._hudLabel = new St.Label({
            style_class: 'atoll-hud-label',
            x_expand: true,
            y_align: Clutter.ActorAlign.CENTER,
        });
        this._hudLabel.clutter_text.ellipsize = Pango.EllipsizeMode.END;
        this._hudTrack = new St.Widget({
            style_class: 'atoll-hud-track',
            layout_manager: new Clutter.FixedLayout(),
            y_align: Clutter.ActorAlign.CENTER,
        });
        this._hudFill = new St.Widget({ style_class: 'atoll-hud-fill', width: 55 });
        this._hudTrack.add_child(this._hudFill);
        this._hudVal = new St.Label({ style_class: 'atoll-hud-value', y_align: Clutter.ActorAlign.CENTER });
        this._collapsedHudBox.add_child(this._hudIcon);
        this._collapsedHudBox.add_child(this._hudSwatch);
        this._collapsedHudBox.add_child(this._hudLabel);
        this._collapsedHudBox.add_child(this._hudTrack);
        this._collapsedHudBox.add_child(this._hudVal);
        this._content.add_child(this._collapsedHudBox);

        // Collapsed Live Notification Pill
        this._collapsedNotifBox = new St.BoxLayout({
            style_class: 'atoll-collapsed-notif',
            x_expand: true,
            y_expand: true,
            y_align: Clutter.ActorAlign.CENTER,
            visible: false,
        });
        this._notifPillIcon = new St.Icon({ icon_size: 20, y_align: Clutter.ActorAlign.CENTER });
        const notifPillTextCol = new St.BoxLayout({
            orientation: Clutter.Orientation.VERTICAL,
            x_expand: true,
            y_align: Clutter.ActorAlign.CENTER,
        });
        this._notifPillTitle = new St.Label({ style_class: 'atoll-notif-pill-title' });
        this._notifPillTitle.clutter_text.ellipsize = Pango.EllipsizeMode.END;
        this._notifPillBody = new St.Label({ style_class: 'atoll-notif-pill-body' });
        this._notifPillBody.clutter_text.ellipsize = Pango.EllipsizeMode.END;
        notifPillTextCol.add_child(this._notifPillTitle);
        notifPillTextCol.add_child(this._notifPillBody);
        const notifDot = new St.Widget({ style_class: 'atoll-notif-dot', y_align: Clutter.ActorAlign.CENTER });
        this._collapsedNotifBox.add_child(this._notifPillIcon);
        this._collapsedNotifBox.add_child(notifPillTextCol);
        this._collapsedNotifBox.add_child(notifDot);
        this._content.add_child(this._collapsedNotifBox);

        // Expanded Atoll UI
        this._expandedBox = new St.BoxLayout({
            style_class: 'atoll-expanded-shell',
            orientation: Clutter.Orientation.VERTICAL,
            x_expand: true,
            y_expand: true,
            visible: false,
        });
        this._buildExpandedHeader();
        this._buildSinkStrip();
        this._buildHomeView();
        this._buildNotificationsView();
        this._buildTimerView();
        this._buildStatsView();

        this._content.add_child(this._expandedBox);

        Main.layoutManager.addTopChrome(this._root, {
            affectsStruts: false,
            trackFullscreen: true,
        });
    }

    _buildExpandedHeader() {
        const header = new St.BoxLayout({
            style_class: 'atoll-header',
            x_expand: true,
            y_align: Clutter.ActorAlign.CENTER,
        });

        // Icon-only top tab bar
        const tabs = new St.BoxLayout({ style_class: 'atoll-tab-strip' });
        this._tabButtons = {};
        const defs = [
            ['home', 'go-home-symbolic'],
            ['notifications', 'message-indicator-symbolic'],
            ['timer', 'alarm-symbolic'],
            ['stats', 'applications-system-symbolic'],
        ];
        for (const [id, iconName] of defs) {
            const btn = new St.Button({ style_class: 'atoll-tab-btn', reactive: true });
            const row = new St.BoxLayout({ style: 'spacing: 4px;' });
            row.add_child(new St.Icon({ icon_name: iconName, icon_size: 16 }));
            let badge = null;
            if (id === 'notifications') {
                badge = new St.Label({ style_class: 'atoll-tab-badge', text: '0', visible: false, y_align: Clutter.ActorAlign.CENTER });
                row.add_child(badge);
            }
            btn.set_child(row);
            btn.connect('clicked', () => this._switchTab(id));
            tabs.add_child(btn);
            this._tabButtons[id] = { btn, badge };
        }
        header.add_child(tabs);
        header.add_child(new St.Widget({ x_expand: true }));

        const colorBtn = new St.Button({
            style_class: 'atoll-util-btn',
            reactive: true,
            child: new St.Icon({ icon_name: 'color-select-symbolic', icon_size: 15 }),
        });
        colorBtn.connect('clicked', () => this._pickScreenColor());
        header.add_child(colorBtn);

        this._sinkBtn = new St.Button({
            style_class: 'atoll-util-btn',
            reactive: true,
            child: new St.Icon({ icon_name: 'audio-speakers-symbolic', icon_size: 15 }),
        });
        this._sinkBtn.connect('clicked', () => {
            this._sinkPickerOpen = !this._sinkPickerOpen;
            this._renderSinkList();
            this._refreshView();
        });
        header.add_child(this._sinkBtn);

        this._volBtn = new St.Button({
            style_class: 'atoll-util-btn',
            reactive: true,
        });
        const volRow = new St.BoxLayout({ style: 'spacing: 4px;' });
        this._volIcon = new St.Icon({ icon_name: 'audio-volume-high-symbolic', icon_size: 15 });
        this._volLabel = new St.Label({ text: '--%', y_align: Clutter.ActorAlign.CENTER });
        volRow.add_child(this._volIcon);
        volRow.add_child(this._volLabel);
        this._volBtn.set_child(volRow);
        this._volBtn.connect('clicked', () => this._toggleMute());
        this._volBtn.connect('scroll-event', (_a, event) => {
            const dir = event.get_scroll_direction();
            if (dir === Clutter.ScrollDirection.UP)
                this._nudgeVolume(0.04);
            else if (dir === Clutter.ScrollDirection.DOWN)
                this._nudgeVolume(-0.04);
            return Clutter.EVENT_STOP;
        });
        header.add_child(this._volBtn);

        const closeBtn = new St.Button({
            style_class: 'atoll-util-btn',
            reactive: true,
            child: new St.Icon({ icon_name: 'preview-close-symbolic', icon_size: 15 }),
        });
        closeBtn.connect('clicked', () => this._collapse());
        header.add_child(closeBtn);

        this._expandedBox.add_child(header);
    }

    _buildSinkStrip() {
        this._sinkStrip = new St.BoxLayout({
            style_class: 'atoll-sink-strip',
            visible: false,
            x_expand: true,
        });
        this._expandedBox.add_child(this._sinkStrip);
    }

    _buildHomeView() {
        this._homeContainer = new St.Widget({
            layout_manager: new Clutter.BinLayout(),
            x_expand: true,
            y_expand: true,
        });

        this._homeMediaBox = new St.BoxLayout({
            style_class: 'atoll-home-box',
            x_expand: true,
            y_expand: true,
            y_align: Clutter.ActorAlign.CENTER,
        });
        const artWrap = new St.Widget({
            layout_manager: new Clutter.FixedLayout(),
            width: 118,
            height: 118,
            y_align: Clutter.ActorAlign.CENTER,
        });
        this._heroArt = new ArtworkThumb(114, 14, true);
        this._heroAppBadge = new St.Icon({
            icon_size: 24,
            width: 24,
            height: 24,
        });
        this._heroAppBtn = new St.Button({
            style_class: 'atoll-app-badge-btn',
            x: 84,
            y: 84,
            width: 32,
            height: 32,
            reactive: true,
            track_hover: true,
            child: this._heroAppBadge,
        });
        this._heroAppBtn.set_pivot_point(0.5, 0.5);

        this._playerTooltip = new St.Label({
            style_class: 'atoll-player-tooltip',
            x: 4,
            y: 90,
            visible: false,
        });
        this._playerTooltip.clutter_text.ellipsize = Pango.EllipsizeMode.END;
        this._playerTooltip.clutter_text.single_line_mode = true;

        this._heroAppBtn.connect('enter-event', () => {
            if (this._destroyed)
                return;
            this._heroAppBtn.remove_all_transitions();
            this._heroAppBtn.ease({
                scale_x: 1.08,
                scale_y: 1.08,
                duration: 140,
                mode: Clutter.AnimationMode.EASE_OUT_QUAD,
            });
            if (this._playerTooltip && this._playerTooltip.text) {
                this._playerTooltip.remove_all_transitions();
                this._playerTooltip.visible = true;
                this._playerTooltip.opacity = 0;
                this._playerTooltip.translation_y = 4;
                this._playerTooltip.ease({
                    opacity: 255,
                    translation_y: 0,
                    duration: 160,
                    mode: Clutter.AnimationMode.EASE_OUT_QUAD,
                });
            }
        });
        this._heroAppBtn.connect('leave-event', () => {
            if (this._destroyed)
                return;
            this._heroAppBtn.remove_all_transitions();
            this._heroAppBtn.ease({
                scale_x: 1.0,
                scale_y: 1.0,
                duration: 140,
                mode: Clutter.AnimationMode.EASE_OUT_QUAD,
            });
            if (this._playerTooltip) {
                this._playerTooltip.remove_all_transitions();
                this._playerTooltip.ease({
                    opacity: 0,
                    duration: 130,
                    mode: Clutter.AnimationMode.EASE_OUT_QUAD,
                    onComplete: () => {
                        if (!this._destroyed && this._playerTooltip && !this._heroAppBtn?.hover)
                            this._playerTooltip.visible = false;
                    },
                });
            }
        });
        this._heroAppBtn.connect('clicked', () => {
            if (this._destroyed || !this._mpris || this._mpris.playerCount <= 1)
                return;
            this._mpris.cyclePlayer();
            for (const actor of [this._heroTitle, this._heroArtist, this._heroArt]) {
                if (!actor)
                    continue;
                actor.remove_all_transitions();
                actor.opacity = 135;
                actor.ease({
                    opacity: 255,
                    duration: 190,
                    mode: Clutter.AnimationMode.EASE_OUT_CUBIC,
                });
            }
        });

        artWrap.add_child(this._heroArt);
        artWrap.add_child(this._heroAppBtn);
        artWrap.add_child(this._playerTooltip);
        this._homeMediaBox.add_child(artWrap);

        const rightCol = new St.BoxLayout({
            orientation: Clutter.Orientation.VERTICAL,
            x_expand: true,
            y_align: Clutter.ActorAlign.CENTER,
            style: 'spacing: 2px;',
        });

        this._heroTitle = new St.Label({ style_class: 'atoll-media-title' });
        this._heroTitle.clutter_text.ellipsize = Pango.EllipsizeMode.END;
        this._heroTitle.clutter_text.single_line_mode = true;
        this._heroArtist = new St.Label({ style_class: 'atoll-media-artist' });
        this._heroArtist.clutter_text.ellipsize = Pango.EllipsizeMode.END;
        this._heroArtist.clutter_text.single_line_mode = true;
        rightCol.add_child(this._heroTitle);
        rightCol.add_child(this._heroArtist);

        this._lyricsBox = new St.BoxLayout({
            orientation: Clutter.Orientation.VERTICAL,
            style_class: 'atoll-lyrics-box',
            x_expand: true,
            visible: false,
        });
        this._lyricCurrent = new St.Label({ style_class: 'atoll-lyric-current' });
        this._lyricCurrent.clutter_text.ellipsize = Pango.EllipsizeMode.END;
        this._lyricNext = new St.Label({ style_class: 'atoll-lyric-next' });
        this._lyricNext.clutter_text.ellipsize = Pango.EllipsizeMode.END;
        this._lyricsBox.add_child(this._lyricCurrent);
        this._lyricsBox.add_child(this._lyricNext);
        rightCol.add_child(this._lyricsBox);

        // Full-width scrubber + timestamps tucked below left/right
        const scrubCol = new St.BoxLayout({
            orientation: Clutter.Orientation.VERTICAL,
            style_class: 'atoll-scrubber-col',
            x_expand: true,
        });
        this._scrubBtn = new St.Button({
            style_class: 'atoll-scrubber-track',
            x_expand: true,
            reactive: true,
        });
        const scrubBin = new St.Widget({ layout_manager: new Clutter.FixedLayout(), x_expand: true, height: 4 });
        this._scrubFill = new St.Widget({ style_class: 'atoll-scrubber-fill', width: 0 });
        scrubBin.add_child(this._scrubFill);
        this._scrubBtn.set_child(scrubBin);
        this._scrubBtn.connect('notify::width', () => {
            if (this._destroyed || !this._expanded || this._activeTab !== 'home')
                return;
            const info = this._mpris?.active;
            if (info)
                this._renderHomeMedia(info);
        });
        this._scrubBtn.connect('button-press-event', (_a, event) => {
            const [sx] = this._scrubBtn.get_transformed_position();
            const [sw] = this._scrubBtn.get_transformed_size();
            const [px] = event.get_coords();
            if (sw > 4)
                this._mpris?.seekRatio(Math.max(0, Math.min(1, (px - sx) / sw)));
            return Clutter.EVENT_STOP;
        });

        const timesRow = new St.BoxLayout({ x_expand: true });
        this._lblElapsed = new St.Label({ style_class: 'atoll-time-label', text: '0:00' });
        this._lblDuration = new St.Label({ style_class: 'atoll-time-label', text: '0:00' });
        timesRow.add_child(this._lblElapsed);
        timesRow.add_child(new St.Widget({ x_expand: true }));
        timesRow.add_child(this._lblDuration);
        scrubCol.add_child(this._scrubBtn);
        scrubCol.add_child(timesRow);
        rightCol.add_child(scrubCol);

        // Centered 5-control row: Shuffle, Prev, Play, Next, Repeat
        const ctrlRow = new St.BoxLayout({
            style_class: 'atoll-controls-row',
            x_expand: true,
            y_align: Clutter.ActorAlign.CENTER,
        });
        ctrlRow.add_child(new St.Widget({ x_expand: true }));

        this._shuffleIcon = new St.Icon({ icon_name: 'media-playlist-shuffle-symbolic', icon_size: 16 });
        this._shuffleBtn = new St.Button({ style_class: 'atoll-ctrl-bare', reactive: true, child: this._shuffleIcon });
        this._shuffleBtn.connect('clicked', () => this._mpris?.toggleShuffle());

        const prevBtn = new St.Button({
            style_class: 'atoll-ctrl-bare',
            reactive: true,
            child: new St.Icon({ icon_name: 'media-skip-backward-symbolic', icon_size: 19 }),
        });
        prevBtn.connect('clicked', () => this._mpris?.previous());

        this._playBtn = new St.Button({ style_class: 'atoll-ctrl-bare', reactive: true });
        this._playIcon = new St.Icon({ icon_name: 'media-playback-start-symbolic', icon_size: 26 });
        this._playBtn.set_child(this._playIcon);
        this._playBtn.connect('clicked', () => this._mpris?.playPause());

        const nextBtn = new St.Button({
            style_class: 'atoll-ctrl-bare',
            reactive: true,
            child: new St.Icon({ icon_name: 'media-skip-forward-symbolic', icon_size: 19 }),
        });
        nextBtn.connect('clicked', () => this._mpris?.next());

        this._repeatIcon = new St.Icon({ icon_name: 'media-playlist-repeat-symbolic', icon_size: 16 });
        this._repeatBtn = new St.Button({ style_class: 'atoll-ctrl-bare', reactive: true, child: this._repeatIcon });
        this._repeatBtn.connect('clicked', () => this._mpris?.cycleLoop());

        this._heroEq = new EqualizerBars(4, 20, 15);
        ctrlRow.add_child(this._shuffleBtn);
        ctrlRow.add_child(prevBtn);
        ctrlRow.add_child(this._playBtn);
        ctrlRow.add_child(nextBtn);
        ctrlRow.add_child(this._repeatBtn);
        ctrlRow.add_child(new St.Widget({ x_expand: true }));
        ctrlRow.add_child(this._heroEq);
        rightCol.add_child(ctrlRow);

        this._homeMediaBox.add_child(rightCol);
        this._homeContainer.add_child(this._homeMediaBox);

        // Clean Idle State
        this._homeIdleBox = new St.BoxLayout({
            style_class: 'atoll-idle-cards',
            x_expand: true,
            y_expand: true,
            y_align: Clutter.ActorAlign.CENTER,
            visible: false,
        });
        const cardAudio = new St.BoxLayout({
            style_class: 'atoll-idle-card',
            orientation: Clutter.Orientation.VERTICAL,
            x_expand: true,
        });
        cardAudio.add_child(new St.Label({ style_class: 'atoll-idle-card-title', text: 'Вывод звука' }));
        this._idleAudioVal = new St.Label({ style_class: 'atoll-idle-card-val', text: 'Системный выход' });
        this._idleAudioVal.clutter_text.ellipsize = Pango.EllipsizeMode.END;
        cardAudio.add_child(this._idleAudioVal);

        const cardNotifs = new St.Button({ style_class: 'atoll-idle-card', reactive: true, x_expand: true });
        const cardNotifsBox = new St.BoxLayout({ orientation: Clutter.Orientation.VERTICAL, style: 'spacing: 4px;' });
        cardNotifsBox.add_child(new St.Label({ style_class: 'atoll-idle-card-title', text: 'Уведомления' }));
        this._idleNotifVal = new St.Label({ style_class: 'atoll-idle-card-val', text: 'Нет новых' });
        cardNotifsBox.add_child(this._idleNotifVal);
        cardNotifs.set_child(cardNotifsBox);
        cardNotifs.connect('clicked', () => this._switchTab('notifications'));

        const cardTimer = new St.Button({ style_class: 'atoll-idle-card', reactive: true, x_expand: true });
        const cardTimerBox = new St.BoxLayout({ orientation: Clutter.Orientation.VERTICAL, style: 'spacing: 4px;' });
        cardTimerBox.add_child(new St.Label({ style_class: 'atoll-idle-card-title', text: 'Таймер' }));
        this._idleTimerVal = new St.Label({ style_class: 'atoll-idle-card-val', text: '5:00' });
        cardTimerBox.add_child(this._idleTimerVal);
        cardTimer.set_child(cardTimerBox);
        cardTimer.connect('clicked', () => this._switchTab('timer'));

        this._homeIdleBox.add_child(cardAudio);
        this._homeIdleBox.add_child(cardNotifs);
        this._homeIdleBox.add_child(cardTimer);
        this._homeContainer.add_child(this._homeIdleBox);

        this._expandedBox.add_child(this._homeContainer);
    }

    _buildNotificationsView() {
        this._notifTabBox = new St.BoxLayout({
            orientation: Clutter.Orientation.VERTICAL,
            x_expand: true,
            y_expand: true,
            visible: false,
            style: 'spacing: 6px;',
        });

        const topBar = new St.BoxLayout({ x_expand: true });
        this._notifCountHeader = new St.Label({
            style_class: 'atoll-idle-card-title',
            text: 'Уведомления',
            x_expand: true,
            y_align: Clutter.ActorAlign.CENTER,
        });
        const clearAllBtn = new St.Button({
            style_class: 'atoll-preset-btn',
            reactive: true,
            label: 'Очистить всё',
        });
        clearAllBtn.connect('clicked', () => this._clearAllNotifications());
        topBar.add_child(this._notifCountHeader);
        topBar.add_child(clearAllBtn);
        this._notifTabBox.add_child(topBar);

        this._notifListBox = new St.BoxLayout({
            style_class: 'atoll-notif-list',
            orientation: Clutter.Orientation.VERTICAL,
            x_expand: true,
        });
        const scroll = new St.ScrollView({
            hscrollbar_policy: St.PolicyType.NEVER,
            vscrollbar_policy: St.PolicyType.AUTOMATIC,
            x_expand: true,
            y_expand: true,
            child: this._notifListBox,
        });
        this._notifTabBox.add_child(scroll);

        this._notifEmptyLabel = new St.Label({
            style_class: 'atoll-empty-hint',
            text: 'Активных уведомлений нет',
            x_align: Clutter.ActorAlign.CENTER,
            y_align: Clutter.ActorAlign.CENTER,
            y_expand: true,
        });
        this._notifTabBox.add_child(this._notifEmptyLabel);
        this._expandedBox.add_child(this._notifTabBox);
    }

    _buildTimerView() {
        this._timerTabBox = new St.BoxLayout({
            style_class: 'atoll-timer-panel',
            orientation: Clutter.Orientation.VERTICAL,
            x_expand: true,
            y_expand: true,
            visible: false,
            x_align: Clutter.ActorAlign.CENTER,
            y_align: Clutter.ActorAlign.CENTER,
        });

        this._timerDisplay = new St.Label({
            style_class: 'atoll-timer-clock',
            text: '05:00',
            x_align: Clutter.ActorAlign.CENTER,
        });
        this._timerDisplay.clutter_text.ellipsize = Pango.EllipsizeMode.NONE;
        this._timerTabBox.add_child(this._timerDisplay);

        const presetsRow = new St.BoxLayout({ style: 'spacing: 6px;', x_align: Clutter.ActorAlign.CENTER });
        for (const [sec, lbl] of [[30, '30с'], [60, '1м'], [300, '5м'], [600, '10м'], [1500, '25м']]) {
            const pBtn = new St.Button({
                style_class: 'atoll-preset-btn',
                reactive: true,
                label: lbl,
            });
            pBtn.connect('clicked', () => {
                this._stopTimerTick();
                this._timerRunning = false;
                this._timerTotalSec = sec;
                this._timerRemainingSec = sec;
                this._renderTimerUI();
                this._refreshView();
            });
            presetsRow.add_child(pBtn);
        }

        const minusMinBtn = new St.Button({ style_class: 'atoll-preset-btn', reactive: true, label: '-1м' });
        minusMinBtn.connect('clicked', () => {
            this._timerRemainingSec = Math.max(1, this._timerRemainingSec - 60);
            this._renderTimerUI();
        });
        const minusTenBtn = new St.Button({ style_class: 'atoll-preset-btn', reactive: true, label: '-10с' });
        minusTenBtn.connect('clicked', () => {
            this._timerRemainingSec = Math.max(1, this._timerRemainingSec - 10);
            this._renderTimerUI();
        });
        const plusTenBtn = new St.Button({ style_class: 'atoll-preset-btn', reactive: true, label: '+10с' });
        plusTenBtn.connect('clicked', () => {
            this._timerRemainingSec += 10;
            this._renderTimerUI();
        });
        const plusMinBtn = new St.Button({ style_class: 'atoll-preset-btn', reactive: true, label: '+1м' });
        plusMinBtn.connect('clicked', () => {
            this._timerRemainingSec += 60;
            this._renderTimerUI();
        });

        this._timerStartBtn = new St.Button({
            style_class: 'atoll-timer-primary-btn',
            reactive: true,
            label: 'Старт',
        });
        this._timerStartBtn.connect('clicked', () => this._toggleCountdown());

        const resetBtn = new St.Button({ style_class: 'atoll-preset-btn', reactive: true, label: 'Сброс' });
        resetBtn.connect('clicked', () => {
            this._stopTimerTick();
            this._timerRunning = false;
            this._timerRemainingSec = this._timerTotalSec;
            this._renderTimerUI();
            this._refreshView();
        });

        const actionRow = new St.BoxLayout({ style: 'spacing: 6px;', x_align: Clutter.ActorAlign.CENTER });
        actionRow.add_child(minusMinBtn);
        actionRow.add_child(minusTenBtn);
        actionRow.add_child(this._timerStartBtn);
        actionRow.add_child(resetBtn);
        actionRow.add_child(plusTenBtn);
        actionRow.add_child(plusMinBtn);

        this._timerTabBox.add_child(presetsRow);
        this._timerTabBox.add_child(actionRow);
        this._expandedBox.add_child(this._timerTabBox);
    }

    _buildStatsView() {
        // 3-top + 2-bottom mirrored layout
        this._statsTabBox = new St.BoxLayout({
            style_class: 'atoll-stats-root',
            orientation: Clutter.Orientation.VERTICAL,
            x_expand: true,
            y_expand: true,
            visible: false,
        });

        const statusRow = new St.BoxLayout({ x_expand: true, style: 'spacing: 6px;' });
        statusRow.add_child(new St.Widget({ x_expand: true }));
        statusRow.add_child(new St.Widget({ style_class: 'atoll-live-dot', y_align: Clutter.ActorAlign.CENTER }));
        statusRow.add_child(new St.Label({ style_class: 'atoll-live-text', text: 'Live', y_align: Clutter.ActorAlign.CENTER }));
        this._statsTabBox.add_child(statusRow);

        const topRow = new St.BoxLayout({ style_class: 'atoll-stats-row', x_expand: true });
        const mkTopCard = (title, rgb, dotColor) => {
            const card = new St.BoxLayout({
                style_class: 'atoll-stat-card',
                orientation: Clutter.Orientation.VERTICAL,
                x_expand: true,
            });
            const head = new St.BoxLayout({ style_class: 'atoll-stat-head' });
            const dot = new St.Widget({ style: `width: 7px; height: 7px; border-radius: 99px; background-color: ${dotColor};`, y_align: Clutter.ActorAlign.CENTER });
            head.add_child(dot);
            head.add_child(new St.Label({ style_class: 'atoll-stat-label', text: title }));
            const val = new St.Label({ style_class: 'atoll-stat-val', text: '0.0%', x_align: Clutter.ActorAlign.CENTER });
            const chart = new StatsChart(rgb, 48, false);
            card.add_child(head);
            card.add_child(val);
            card.add_child(chart);
            topRow.add_child(card);
            return { val, chart };
        };

        this._cpuCard = mkTopCard('CPU', [59, 130, 246], '#3b82f6');
        this._ramCard = mkTopCard('Memory', [74, 222, 128], '#4ade80');
        this._gpuCard = mkTopCard('GPU', [168, 85, 247], '#a855f7');
        this._statsTabBox.add_child(topRow);

        const botRow = new St.BoxLayout({ style_class: 'atoll-stats-row', x_expand: true });
        const mkDualCard = (title, rgbA, rgbB, dotColor) => {
            const card = new St.BoxLayout({
                style_class: 'atoll-stat-card',
                orientation: Clutter.Orientation.VERTICAL,
                x_expand: true,
            });
            const head = new St.BoxLayout({ style_class: 'atoll-stat-head' });
            head.add_child(new St.Widget({ style: `width: 7px; height: 7px; border-radius: 99px; background-color: ${dotColor};`, y_align: Clutter.ActorAlign.CENTER }));
            head.add_child(new St.Label({ style_class: 'atoll-stat-label', text: title }));
            const dualSub = new St.Label({ style_class: 'atoll-stat-dual-sub', text: ' ', x_align: Clutter.ActorAlign.CENTER });
            const chart = new StatsChart(rgbA, 48, true);
            card.add_child(head);
            card.add_child(dualSub);
            card.add_child(chart);
            botRow.add_child(card);
            return { dualSub, chart, rgbB };
        };

        this._netCard = mkDualCard('Network', [251, 146, 60], [239, 68, 68], '#fb923c');
        this._diskCard = mkDualCard('Disk', [56, 189, 248], [250, 204, 21], '#38bdf8');
        this._statsTabBox.add_child(botRow);

        this._expandedBox.add_child(this._statsTabBox);
    }

    _renderStatsValues() {
        if (!this._stats || !this._expanded || this._activeTab !== 'stats')
            return;
        const s = this._stats;
        this._cpuCard.val.text = s.cpuTemp !== null
            ? `${s.cpuPct.toFixed(1)}% · ${s.cpuTemp}°`
            : `${s.cpuPct.toFixed(1)}%`;
        this._cpuCard.chart.setData(s.cpuHistory, 100);

        this._ramCard.val.text = `${s.ramPct.toFixed(1)}%`;
        this._ramCard.chart.setData(s.ramHistory, 100);

        if (s.gpuPct !== null) {
            this._gpuCard.val.text = s.gpuTemp !== null
                ? `${s.gpuPct.toFixed(1)}% · ${s.gpuTemp}°`
                : `${s.gpuPct.toFixed(1)}%`;
            this._gpuCard.chart.setData(s.gpuHistory, 100);
        } else if (s.gpuTemp !== null) {
            this._gpuCard.val.text = `${s.gpuTemp}°`;
        } else {
            this._gpuCard.val.text = 'Н/Д';
        }

        const peakNet = Math.max(0.5, ...s.netDownHistory, ...s.netUpHistory);
        this._netCard.dualSub.text = `↓${s.netDownMBs.toFixed(1)} MB/s  ·  ↑${s.netUpMBs.toFixed(1)} MB/s`;
        this._netCard.chart.setData(s.netDownHistory, peakNet, s.netUpHistory, this._netCard.rgbB);

        const peakDisk = Math.max(1.0, ...s.diskReadHistory, ...s.diskWriteHistory);
        this._diskCard.dualSub.text = `R ${s.diskReadMBs.toFixed(1)} MB/s  ·  W ${s.diskWriteMBs.toFixed(1)} MB/s`;
        this._diskCard.chart.setData(s.diskReadHistory, peakDisk, s.diskWriteHistory, this._diskCard.rgbB);
    }

    _switchTab(tabId) {
        this._activeTab = tabId;
        this._sinkPickerOpen = false;
        this._sinkStrip.visible = false;

        this._homeContainer.visible = tabId === 'home';
        this._notifTabBox.visible = tabId === 'notifications';
        this._timerTabBox.visible = tabId === 'timer';
        this._statsTabBox.visible = tabId === 'stats';

        if (tabId === 'notifications') {
            this._unreadCount = 0;
            this._renderNotificationsList();
        }
        if (tabId === 'stats')
            this._stats?.start();
        else
            this._stats?.stop();

        this._refreshView();
    }

    _expand() {
        if (this._expanded)
            return;
        this._expanded = true;
        this._bannerNotif = null;
        this._stopBannerTimer();
        this._hudState = null;
        this._stopHudTimer();
        this._switchTab(this._activeTab);
        this._syncPosTimer();
    }

    _collapse() {
        if (!this._expanded)
            return;
        this._expanded = false;
        this._sinkPickerOpen = false;
        this._sinkStrip.visible = false;
        this._stopLeaveTimer();
        this._stats?.stop();
        this._syncPosTimer();
        this._refreshView();
    }

    _scheduleLeaveCollapse() {
        this._stopLeaveTimer();
        this._leaveTimerId = GLib.timeout_add(GLib.PRIORITY_DEFAULT_IDLE, 650, () => {
            this._leaveTimerId = 0;
            if (!this._hovered && this._expanded && !this._sinkPickerOpen)
                this._collapse();
            return GLib.SOURCE_REMOVE;
        });
    }

    _stopLeaveTimer() {
        if (this._leaveTimerId) {
            GLib.source_remove(this._leaveTimerId);
            this._leaveTimerId = 0;
        }
    }

    _scheduleWinSync() {
        if (this._destroyed || this._winSyncTimerId)
            return;
        this._winSyncTimerId = GLib.timeout_add(GLib.PRIORITY_DEFAULT_IDLE, 60, () => {
            this._winSyncTimerId = 0;
            if (!this._destroyed)
                this._syncFullscreenAndPosition(false);
            return GLib.SOURCE_REMOVE;
        });
    }

    _watchWindow(win) {
        if (!win || this._winSignals.has(win))
            return;
        const sync = () => this._syncFullscreenAndPosition(false);
        const debouncedSync = () => this._scheduleWinSync();
        const ids = [
            win.connect('notify::fullscreen', sync),
            win.connect('notify::minimized', sync),
            win.connect('size-changed', debouncedSync),
            win.connect('position-changed', debouncedSync),
            win.connect('workspace-changed', sync),
            win.connect('unmanaging', () => {
                const list = this._winSignals.get(win);
                if (list) {
                    for (const id of list) {
                        try { win.disconnect(id); } catch (_e) {}
                    }
                    this._winSignals.delete(win);
                }
                sync();
            }),
        ];
        this._winSignals.set(win, ids);
    }

    _initGameModeMonitor() {
        this._gmSubId = Gio.DBus.session.signal_subscribe(
            GAMEMODE_BUS,
            PROPS_IFACE,
            'PropertiesChanged',
            GAMEMODE_PATH,
            null,
            Gio.DBusSignalFlags.NONE,
            (_conn, _sender, _path, _iface, _signal, params) => {
                try {
                    const [ifaceName, changed] = params.deepUnpack();
                    if (ifaceName === GAMEMODE_BUS && changed.ClientCount !== undefined) {
                        this._gameModeActive = (Number(changed.ClientCount.unpack()) || 0) > 0;
                        this._syncFullscreenAndPosition(false);
                    }
                } catch (_e) {}
            }
        );

        this._gmWatchId = Gio.bus_watch_name(
            Gio.BusType.SESSION,
            GAMEMODE_BUS,
            Gio.BusNameWatcherFlags.NONE,
            () => this._queryGameModeCount(),
            () => {
                this._gameModeActive = false;
                this._syncFullscreenAndPosition(false);
            }
        );
        this._queryGameModeCount();
    }

    _queryGameModeCount() {
        Gio.DBus.session.call(
            GAMEMODE_BUS,
            GAMEMODE_PATH,
            PROPS_IFACE,
            'Get',
            new GLib.Variant('(ss)', [GAMEMODE_BUS, 'ClientCount']),
            new GLib.VariantType('(v)'),
            Gio.DBusCallFlags.NONE,
            -1,
            null,
            (conn, res) => {
                if (this._destroyed)
                    return;
                try {
                    const [v] = conn.call_finish(res).deepUnpack();
                    this._gameModeActive = (Number(v.deepUnpack()) || 0) > 0;
                    this._syncFullscreenAndPosition(false);
                } catch (_e) {}
            }
        );
    }

    _shouldHideForGame() {
        if (!this._autoHideGames)
            return false;
        if (this._gameModeActive)
            return true;

        const mon = Main.layoutManager.primaryMonitor;
        if (!mon || mon.inFullscreen)
            return true;

        if (Main.overview.visible)
            return false;

        const activeWs = global.workspace_manager.get_active_workspace();
        const primaryIdx = Main.layoutManager.primaryIndex;
        const focusWin = global.display.focus_window;

        for (const win of activeWs.list_windows()) {
            if (win.minimized || win.get_monitor() !== primaryIdx)
                continue;
            if (win.is_fullscreen())
                return true;

            const rect = win.get_frame_rect();
            // Borderless fullscreen window covering top panel
            if (rect.width >= mon.width - 12 && rect.height >= mon.height - 12 && rect.y <= mon.y + 4)
                return true;

            const ident = `${win.get_wm_class() || ''} ${win.get_wm_class_instance() || ''} ${win.get_gtk_application_id() || ''} ${win.get_sandboxed_app_id() || ''} ${win.get_title() || ''}`;
            if (GAME_WINDOW_RE.test(ident)) {
                const large = rect.width >= mon.width * 0.75 && rect.height >= mon.height * 0.75;
                if (win === focusWin || large)
                    return true;
            }
        }
        return false;
    }

    _syncFullscreenAndPosition(animate = true) {
        const mon = Main.layoutManager.primaryMonitor;
        if (!mon)
            return;
        const hidden = this._shouldHideForGame();
        if (hidden) {
            if (this._expanded) {
                this._expanded = false;
                this._sinkPickerOpen = false;
            }
            this._root.visible = false;
            this._stats?.stop();
            this._stopPosTimer();
            this._stopBannerTimer();
            this._stopHudTimer();
            this._miniEq?.setActiveVisible(false);
            this._heroEq?.setActiveVisible(false);
            return;
        }
        const wasHidden = !this._root.visible;
        this._root.visible = true;

        const targetX = mon.x + Math.round((mon.width - this._curW) * 0.5);
        const targetY = mon.y;
        const [curX, curY] = this._root.get_position();
        const [curW, curH] = this._root.get_size();
        const geomChanged = Math.round(curX) !== targetX || Math.round(curY) !== targetY ||
            Math.round(curW) !== this._curW || Math.round(curH) !== this._curH;

        if (wasHidden && !this._expanded && this._mpris?.active && !this._hudState && !this._bannerNotif)
            this._miniEq?.setActiveVisible(true);

        if (!geomChanged)
            return;

        this._root.remove_all_transitions();
        if (animate && !wasHidden) {
            this._root.ease({
                x: targetX,
                y: targetY,
                width: this._curW,
                height: this._curH,
                duration: 200,
                mode: Clutter.AnimationMode.EASE_OUT_CUBIC,
            });
        } else {
            this._root.set_position(targetX, targetY);
            this._root.set_size(this._curW, this._curH);
            this._backdrop?.queue_repaint();
        }
    }

    _refreshView() {
        if (!this._root)
            return;

        const mon = Main.layoutManager.primaryMonitor;
        const media = this._mpris?.active ?? null;
        const isPlaying = media?.playbackStatus === 'Playing';
        const colH = this._getCollapsedHeight();

        if (this._expanded) {
            this._collapsedMediaBox.visible = false;
            this._collapsedHudBox.visible = false;
            this._collapsedNotifBox.visible = false;
            this._expandedBox.visible = true;

            this._curW = W_EXPANDED;
            if (this._activeTab === 'stats')
                this._curH = this._sinkPickerOpen ? H_EXPANDED_STATS + 38 : H_EXPANDED_STATS;
            else if (this._activeTab === 'timer')
                this._curH = this._sinkPickerOpen ? H_EXPANDED_TIMER + 38 : H_EXPANDED_TIMER;
            else if (this._activeTab === 'home' && media && this._lyrics?.hasLyrics)
                this._curH = this._sinkPickerOpen ? H_EXPANDED_SINKS_LYRICS : H_EXPANDED_LYRICS;
            else
                this._curH = this._sinkPickerOpen ? H_EXPANDED_SINKS : H_EXPANDED;
            this._topR = 14;
            this._botR = 24;

            for (const [id, item] of Object.entries(this._tabButtons)) {
                item.btn.style_class = id === this._activeTab ? 'atoll-tab-btn-active' : 'atoll-tab-btn';
                if (item.badge) {
                    item.badge.text = String(this._notifications.length);
                    item.badge.visible = this._notifications.length > 0;
                }
            }
            this._sinkBtn.style_class = this._sinkPickerOpen ? 'atoll-util-btn-active' : 'atoll-util-btn';
            this._sinkStrip.visible = this._sinkPickerOpen;
            this._renderHomeMedia(media);
            this._renderTimerUI();
        } else {
            this._expandedBox.visible = false;

            if (this._hudState) {
                this._collapsedMediaBox.visible = false;
                this._collapsedNotifBox.visible = false;
                this._collapsedHudBox.visible = true;
                this._renderHudPill();
                this._curW = W_HUD;
                this._curH = Math.max(colH, H_HUD);
                this._topR = 9;
                this._botR = 17;
            } else if (this._bannerNotif && !this._bannerNotif._destroyed) {
                this._collapsedMediaBox.visible = false;
                this._collapsedHudBox.visible = false;
                this._collapsedNotifBox.visible = true;
                this._renderNotifBanner();
                this._curW = W_NOTIF;
                this._curH = Math.max(colH, H_NOTIF);
                this._topR = 9;
                this._botR = 18;
            } else if (media || this._timerRunning) {
                this._collapsedHudBox.visible = false;
                this._collapsedNotifBox.visible = false;
                this._collapsedMediaBox.visible = true;

                this._miniArt.visible = Boolean(media);
                this._miniEq.visible = Boolean(media);
                this._miniTimerPill.visible = this._timerRunning;
                if (this._timerRunning)
                    this._miniTimerPill.text = fmtSeconds(this._timerRemainingSec);

                this._syncMiniPrivacyDot();
                const collapsedInfo = this._updateCollapsedMediaText(media, false);
                this._curW = this._calcCollapsedMediaWidth(
                    media,
                    collapsedInfo.text,
                    collapsedInfo.wordCount
                );
                this._curH = colH;
                this._topR = 9;
                this._botR = 16;
            } else {
                this._collapsedMediaBox.visible = false;
                this._collapsedHudBox.visible = false;
                this._collapsedNotifBox.visible = false;
                this._curW = W_IDLE;
                this._curH = colH;
                this._topR = 9;
                this._botR = 16;
            }
        }

        const allowAnim = Boolean(mon && !this._shouldHideForGame());
        this._miniEq?.setPlaying(Boolean(isPlaying));
        this._miniEq?.setActiveVisible(allowAnim && !this._expanded && Boolean(media) && !this._hudState && !this._bannerNotif);
        this._heroEq?.setPlaying(Boolean(isPlaying));
        this._heroEq?.setActiveVisible(allowAnim && this._expanded && this._activeTab === 'home' && Boolean(media));

        this._syncFullscreenAndPosition(true);
    }

    _onMprisChanged() {
        const media = this._mpris?.active ?? null;
        if (media)
            this._lyrics?.setTrack(media);
        else
            this._lyrics?.clear();
        if (media && media.artUrl && media.artUrl !== this._lastArtUrl) {
            this._lastArtUrl = media.artUrl;
            loadArtworkPixbufAsync(media.artUrl, (pixbuf, accent, secondary) => {
                if (this._destroyed)
                    return;
                this._artPixbuf = pixbuf;
                if (accent)
                    this._accentRgb = accent;
                this._accentSecondaryRgb = secondary || accent || this._accentRgb;
                this._miniArt?.setPixbuf(pixbuf, this._accentRgb);
                this._heroArt?.setPixbuf(pixbuf, this._accentRgb);
                this._miniEq?.setAccent(this._accentRgb);
                this._heroEq?.setAccent(this._accentRgb);
                this._backdrop?.queue_repaint();
            });
        } else if (!media || !media.artUrl) {
            this._lastArtUrl = null;
            this._artPixbuf = null;
            this._accentRgb = [130, 170, 255];
            this._accentSecondaryRgb = [130, 170, 255];
            this._miniArt?.setPixbuf(null, this._accentRgb);
            this._heroArt?.setPixbuf(null, this._accentRgb);
            this._miniEq?.setAccent(this._accentRgb);
            this._heroEq?.setAccent(this._accentRgb);
            this._backdrop?.queue_repaint();
        }

        this._syncPosTimer();
        this._refreshView();
    }

    _clearMiniWordActors() {
        if (this._miniWordsBox) {
            for (const child of this._miniWordsBox.get_children())
                child.remove_all_transitions();
            this._miniWordsBox.destroy_all_children();
        }
        this._lastMiniLineText = '';
        this._lastMiniWords = [];
        this._lastMiniWordIdx = -1;
    }

    _syncMiniPrivacyDot() {
        if (!this._miniPrivacyDot)
            return;
        if (!this._privacyIndicatorEnabled) {
            this._miniPrivacyDot.visible = false;
            return;
        }
        if (this._cameraActive) {
            this._miniPrivacyDot.style_class = 'atoll-privacy-dot-cam';
            this._miniPrivacyDot.visible = true;
        } else if (this._micActive) {
            this._miniPrivacyDot.style_class = 'atoll-privacy-dot-mic';
            this._miniPrivacyDot.visible = true;
        } else {
            this._miniPrivacyDot.visible = false;
        }
    }

    _calcCollapsedMediaWidth(media, text, wordCount = 0) {
        const showDot = this._privacyIndicatorEnabled && (this._cameraActive || this._micActive);
        const privacyExtra = showDot ? 18 : 0;
        const minW = (media
            ? (this._timerRunning ? W_MEDIA_TIMER : W_MEDIA)
            : W_TIMER) + privacyExtra;

        // Keep regular titles / YouTube videos compact with clean "..." ellipsis;
        // dynamically expand only when showing multi-word synced lyrics.
        if (wordCount <= 0 || !text || !this._miniTitle?.clutter_text)
            return minW;

        const mon = Main.layoutManager.primaryMonitor;
        const pct = Math.max(25, Math.min(70, this._maxCollapsedWidthPct || 42)) / 100;
        const maxW = mon ? Math.max(minW, Math.round(mon.width * pct)) : 640;

        let textPx = 0;
        try {
            const layout = this._miniTitle.clutter_text.create_pango_layout(text);
            [textPx] = layout.get_pixel_size();
        } catch (_e) {
            textPx = text.length * 7;
        }

        const timerExtra = this._timerRunning ? 66 : 0;
        const chromeW = (media ? 94 : 46) + timerExtra + privacyExtra;
        const wordsPad = wordCount > 1 ? (wordCount - 1) * 1.5 + 14 : 10;
        return Math.max(minW, Math.min(maxW, Math.ceil(chromeW + textPx + wordsPad)));
    }

    _resolveCollapsedLyrics(media) {
        if (!media || !this._collapsedSyncedLyrics || !this._lyrics?.isSynced)
            return null;
        const posUs = this._mpris ? this._mpris.getInterpolatedPositionUs(media) : (media.positionUs || 0);
        const posSec = posUs > 0 ? posUs / 1e6 : 0;
        const lrc = this._lyrics.getLinesAt(posSec);
        if (lrc.synced && lrc.current && lrc.current.trim().length > 0 && lrc.words.length > 0)
            return lrc;
        return null;
    }

    _updateCollapsedMediaText(media, animate = true) {
        if (!this._miniTitle || !this._miniWordsBox || this._destroyed)
            return { text: '', wordCount: 0 };

        const lrc = this._resolveCollapsedLyrics(media);
        if (lrc) {
            this._miniTitle.visible = false;
            this._miniWordsBox.visible = true;
            this._lastMiniText = '';

            const isNewLine = lrc.current !== this._lastMiniLineText;
            const prevWords = this._lastMiniWords;
            const newWords = lrc.words;

            if (isNewLine) {
                const preserved = animate ? findPreservedWordIndices(prevWords, newWords) : null;
                this._miniWordsBox.destroy_all_children();
                let staggerIdx = 0;

                for (let i = 0; i < newWords.length; i++) {
                    const state = i < lrc.activeWordIdx
                        ? 'past'
                        : i === lrc.activeWordIdx ? 'active' : 'next';
                    const targetOp = state === 'active' ? 255 : state === 'past' ? 225 : 135;
                    const targetScale = state === 'active' ? 1.09 : 1.0;
                    const targetY = state === 'active' ? -2.0 : 0;

                    const lbl = new St.Label({
                        text: newWords[i],
                        style_class: `atoll-mini-word atoll-word-${state}`,
                        y_align: Clutter.ActorAlign.CENTER,
                    });
                    lbl.set_pivot_point(0.5, 0.5);
                    lbl._wordState = state;
                    this._miniWordsBox.add_child(lbl);

                    if (animate && this._collapsedMediaBox?.visible && !this._expanded && !preserved?.has(i)) {
                        lbl.opacity = 0;
                        lbl.translation_y = 5;
                        lbl.set_scale(0.95, 0.95);
                        const delay = Math.min(90, staggerIdx * 14);
                        staggerIdx++;
                        lbl.ease({
                            opacity: targetOp,
                            translation_y: targetY,
                            scale_x: targetScale,
                            scale_y: targetScale,
                            duration: 140,
                            delay,
                            mode: Clutter.AnimationMode.EASE_OUT_CUBIC,
                        });
                    } else {
                        lbl.opacity = targetOp;
                        lbl.translation_y = targetY;
                        lbl.set_scale(targetScale, targetScale);
                    }
                }

                this._lastMiniLineText = lrc.current;
                this._lastMiniWords = newWords;
                this._lastMiniWordIdx = lrc.activeWordIdx;

                if (animate && this._collapsedMediaBox?.visible && !this._expanded) {
                    const nextW = this._calcCollapsedMediaWidth(media, lrc.current, newWords.length);
                    if (nextW !== this._curW) {
                        this._curW = nextW;
                        this._syncFullscreenAndPosition(true);
                    }
                }
            } else if (lrc.activeWordIdx !== this._lastMiniWordIdx) {
                this._lastMiniWordIdx = lrc.activeWordIdx;
                const children = this._miniWordsBox.get_children();
                for (let i = 0; i < children.length; i++) {
                    const lbl = children[i];
                    const nextState = i < lrc.activeWordIdx
                        ? 'past'
                        : i === lrc.activeWordIdx ? 'active' : 'next';
                    if (lbl._wordState === nextState)
                        continue;
                    lbl._wordState = nextState;
                    lbl.style_class = `atoll-mini-word atoll-word-${nextState}`;

                    const targetOp = nextState === 'active' ? 255 : nextState === 'past' ? 225 : 135;
                    const targetScale = nextState === 'active' ? 1.09 : 1.0;
                    const targetY = nextState === 'active' ? -2.0 : 0;

                    lbl.remove_all_transitions();
                    if (animate && this._collapsedMediaBox?.visible && !this._expanded) {
                        lbl.ease({
                            opacity: targetOp,
                            translation_y: targetY,
                            scale_x: targetScale,
                            scale_y: targetScale,
                            duration: nextState === 'active' ? 115 : 140,
                            mode: Clutter.AnimationMode.EASE_OUT_CUBIC,
                        });
                    } else {
                        lbl.opacity = targetOp;
                        lbl.translation_y = targetY;
                        lbl.set_scale(targetScale, targetScale);
                    }
                }
            }

            return { text: lrc.current, wordCount: newWords.length };
        }

        // Non-synced fallback (intro, instrumental break, plainLyrics, no lyrics, or timer)
        this._miniWordsBox.visible = false;
        this._clearMiniWordActors();
        this._miniTitle.visible = true;

        const nextText = media
            ? (media.title || media.identity || 'Воспроизведение')
            : 'Таймер активен';
        if (nextText !== this._lastMiniText) {
            this._lastMiniText = nextText;
            this._miniTitle.remove_all_transitions();
            this._miniTitle.text = nextText;
            if (animate && this._collapsedMediaBox?.visible && !this._expanded) {
                this._miniTitle.opacity = 0;
                this._miniTitle.translation_y = 5;
                this._miniTitle.ease({
                    opacity: 255,
                    translation_y: 0,
                    duration: 240,
                    mode: Clutter.AnimationMode.EASE_OUT_CUBIC,
                });
                const nextW = this._calcCollapsedMediaWidth(media, nextText, 0);
                if (nextW !== this._curW) {
                    this._curW = nextW;
                    this._syncFullscreenAndPosition(true);
                }
            } else {
                this._miniTitle.opacity = 255;
                this._miniTitle.translation_y = 0;
            }
        }

        return { text: nextText, wordCount: 0 };
    }

    _renderHomeMedia(media) {
        if (media) {
            this._homeMediaBox.visible = true;
            this._homeIdleBox.visible = false;

            this._heroTitle.text = media.title || 'Без названия';
            this._heroArtist.text = media.artist || media.album || media.identity || '';

            const isPlaying = media.playbackStatus === 'Playing';
            this._playIcon.icon_name = isPlaying ? 'media-playback-pause-symbolic' : 'media-playback-start-symbolic';

            const durSec = media.lengthUs > 0 ? media.lengthUs / 1e6 : 0;
            const posUs = this._mpris ? this._mpris.getInterpolatedPositionUs(media) : (media.positionUs || 0);
            const posSec = posUs > 0 ? posUs / 1e6 : 0;
            this._lblElapsed.text = fmtSeconds(posSec);
            this._lblDuration.text = fmtSeconds(durSec);

            const lrc = this._lyrics?.getLinesAt(posSec);
            if (lrc && lrc.hasLyrics) {
                this._lyricsBox.visible = true;
                this._lyricCurrent.text = lrc.current || '♪';
                this._lyricNext.text = lrc.next || '';
                this._lyricNext.visible = Boolean(lrc.next);
            } else {
                this._lyricsBox.visible = false;
            }

            const [sw] = this._scrubBtn.get_size();
            const trackW = sw > 40 ? sw : 420;
            const frac = durSec > 0 ? Math.max(0, Math.min(1, posSec / durSec)) : 0;
            this._scrubFill.width = Math.max(0, Math.round(trackW * frac));
            const [r, g, b] = this._accentRgb;
            this._scrubFill.style = `background-color: rgb(${r}, ${g}, ${b}); border-radius: 99px; height: 4px;`;

            this._heroAppBadge.gicon = this._resolvePlayerGIcon(media);
            const players = this._mpris?.getPlayers() ?? [];
            const activeIdx = players.findIndex((p) => p.busName === media.busName);
            const multi = players.length > 1;
            this._heroAppBtn.style_class = multi
                ? 'atoll-app-badge-btn atoll-app-badge-multi'
                : 'atoll-app-badge-btn';
            const label = media.identity || 'Player';
            this._playerTooltip.text = multi && activeIdx >= 0
                ? `${label} ${activeIdx + 1}/${players.length}`
                : label;
            this._shuffleBtn.opacity = media.shuffle ? 255 : 155;
            this._repeatIcon.icon_name = media.loopStatus === 'Track'
                ? 'media-playlist-repeat-song-symbolic'
                : 'media-playlist-repeat-symbolic';
            this._repeatBtn.opacity = media.loopStatus && media.loopStatus !== 'None' ? 255 : 155;
        } else {
            this._homeMediaBox.visible = false;
            this._homeIdleBox.visible = true;
            this._idleAudioVal.text = this._defaultSink?.description || 'Системный выход';
            this._idleNotifVal.text = this._notifications.length > 0
                ? `Активных: ${this._notifications.length}`
                : 'Нет новых';
            this._idleTimerVal.text = fmtSeconds(this._timerRemainingSec);
        }
    }

    _resolvePlayerGIcon(media) {
        const key = `${media.desktopEntry || ''} ${media.identity || ''} ${media.busName || ''}`.toLowerCase();
        if (media.desktopEntry) {
            const app = Shell.AppSystem.get_default().lookup_app(`${media.desktopEntry}.desktop`);
            if (app?.get_icon())
                return app.get_icon();
        }
        const candidates = [
            ['youtube', 'youtube-music.png'],
            ['cider', 'cider.png'],
            ['chrom', 'Google Chrome macOS BigSur Icon.png'],
        ];
        for (const [needle, fileName] of candidates) {
            if (key.includes(needle)) {
                const file = Gio.File.new_for_path(`${this.path}/assets/${fileName}`);
                if (file.query_exists(null))
                    return new Gio.FileIcon({ file });
            }
        }
        for (const guess of [media.identity, media.desktopEntry]) {
            if (!guess)
                continue;
            const app = Shell.AppSystem.get_default().lookup_app(`${guess.toLowerCase()}.desktop`);
            if (app?.get_icon())
                return app.get_icon();
        }
        const fallback = Gio.File.new_for_path(`${this.path}/assets/Atoll.png`);
        if (fallback.query_exists(null))
            return new Gio.FileIcon({ file: fallback });
        return new Gio.ThemedIcon({ name: 'multimedia-player-symbolic' });
    }

    _syncPosTimer() {
        const active = this._mpris?.active;
        const isHome = Boolean(this._expanded && this._activeTab === 'home' && active);
        const isCollapsedLyrics = Boolean(
            !this._expanded &&
            active &&
            this._collapsedSyncedLyrics &&
            this._lyrics?.isSynced &&
            !this._hudState &&
            !(this._bannerNotif && !this._bannerNotif._destroyed)
        );
        if (isHome || isCollapsedLyrics) {
            this._mpris.pollPosition((info) => {
                if (this._destroyed)
                    return;
                if (this._expanded && this._activeTab === 'home')
                    this._renderHomeMedia(info);
                else if (!this._expanded && this._collapsedMediaBox?.visible)
                    this._updateCollapsedMediaText(info, true);
            });
        }
        const shouldPoll = Boolean(
            (isHome || isCollapsedLyrics) &&
            active?.playbackStatus === 'Playing'
        );
        if (shouldPoll && !this._posTimerId) {
            this._posTimerId = GLib.timeout_add(GLib.PRIORITY_DEFAULT_IDLE, 1000, () => {
                if (this._destroyed)
                    return GLib.SOURCE_REMOVE;
                this._mpris?.pollPosition((info) => {
                    if (this._destroyed)
                        return;
                    if (this._expanded && this._activeTab === 'home')
                        this._renderHomeMedia(info);
                    else if (!this._expanded && this._collapsedMediaBox?.visible)
                        this._updateCollapsedMediaText(info, true);
                });
                return GLib.SOURCE_CONTINUE;
            });
        } else if (!shouldPoll) {
            this._stopPosTimer();
        }

        const shouldAnimateWords = Boolean(
            isCollapsedLyrics &&
            active?.playbackStatus === 'Playing'
        );
        if (shouldAnimateWords && !this._wordAnimTimerId) {
            this._wordAnimTimerId = GLib.timeout_add(GLib.PRIORITY_DEFAULT_IDLE, 110, () => {
                if (this._destroyed) {
                    this._wordAnimTimerId = 0;
                    return GLib.SOURCE_REMOVE;
                }
                const cur = this._mpris?.active;
                if (!cur || this._expanded || !this._collapsedMediaBox?.visible || cur.playbackStatus !== 'Playing') {
                    this._wordAnimTimerId = 0;
                    return GLib.SOURCE_REMOVE;
                }
                this._updateCollapsedMediaText(cur, true);
                return GLib.SOURCE_CONTINUE;
            });
        } else if (!shouldAnimateWords && this._wordAnimTimerId) {
            GLib.source_remove(this._wordAnimTimerId);
            this._wordAnimTimerId = 0;
        }
    }

    _stopPosTimer() {
        if (this._posTimerId) {
            GLib.source_remove(this._posTimerId);
            this._posTimerId = 0;
        }
        if (this._wordAnimTimerId) {
            GLib.source_remove(this._wordAnimTimerId);
            this._wordAnimTimerId = 0;
        }
    }

    _initMixer() {
        this._mixer = Volume.getMixerControl();
        const syncDefault = () => this._bindDefaultSink();
        const onStreamChange = () => {
            this._renderSinkList();
            this._updateMicState();
        };
        this._mixerSignals.push(
            this._mixer.connect('default-sink-changed', syncDefault),
            this._mixer.connect('default-source-changed', () => this._updateMicState()),
            this._mixer.connect('stream-added', onStreamChange),
            this._mixer.connect('stream-removed', onStreamChange),
        );
        this._bindDefaultSink();
        this._updateMicState();
    }

    _updateMicState() {
        if (!this._privacyIndicatorEnabled) {
            if (this._micActive) {
                this._micActive = false;
                this._applyPrivacyChange();
            }
            return;
        }
        let active = false;
        if (this._mixer) {
            try {
                const outputs = this._mixer.get_source_outputs();
                active = outputs.some((s) => {
                    if (!s || s.is_event_stream)
                        return false;
                    const appId = (s.get_application_id() || '').toLowerCase();
                    const name = (s.get_name() || '').toLowerCase();
                    if (
                        appId === 'org.gnome.volumecontrol' ||
                        appId === 'org.pulseaudio.pavucontrol' ||
                        name.includes('peak detect')
                    ) {
                        return false;
                    }
                    return true;
                });
            } catch (_e) {}
        }
        if (active !== this._micActive) {
            this._micActive = active;
            this._applyPrivacyChange();
        }
    }

    _initCameraMonitor() {
        if (!this._hasFuser || !this._privacyIndicatorEnabled || this._camPollId)
            return;
        this._camCancellable = new Gio.Cancellable();
        this._pollCameraAsync();
        this._camPollId = GLib.timeout_add(GLib.PRIORITY_DEFAULT_IDLE, 5000, () => {
            if (this._destroyed) {
                this._camPollId = 0;
                return GLib.SOURCE_REMOVE;
            }
            this._pollCameraAsync();
            return GLib.SOURCE_CONTINUE;
        });
    }

    _pollCameraAsync() {
        if (this._destroyed || !this._hasFuser || this._camCheckBusy || !this._camCancellable)
            return;

        const devs = [];
        try {
            const dir = GLib.Dir.open('/dev', 0);
            let name;
            while ((name = dir.read_name()) !== null) {
                if (/^video\d+$/.test(name))
                    devs.push(`/dev/${name}`);
            }
            dir.close();
        } catch (_e) {}

        if (devs.length === 0) {
            if (this._cameraActive) {
                this._cameraActive = false;
                this._applyPrivacyChange();
            }
            return;
        }

        this._camCheckBusy = true;
        try {
            const proc = Gio.Subprocess.new(
                ['fuser', ...devs],
                Gio.SubprocessFlags.STDOUT_SILENCE | Gio.SubprocessFlags.STDERR_SILENCE
            );
            proc.wait_check_async(this._camCancellable, (p, res) => {
                this._camCheckBusy = false;
                if (this._destroyed || !this._privacyIndicatorEnabled)
                    return;
                let inUse = false;
                try {
                    inUse = p.wait_check_finish(res);
                } catch (_e) {
                    inUse = false;
                }
                if (inUse !== this._cameraActive) {
                    this._cameraActive = inUse;
                    this._applyPrivacyChange();
                }
            });
        } catch (_e) {
            this._camCheckBusy = false;
        }
    }

    _destroyCameraMonitor() {
        if (this._camPollId) {
            GLib.source_remove(this._camPollId);
            this._camPollId = 0;
        }
        if (this._camCancellable) {
            this._camCancellable.cancel();
            this._camCancellable = null;
        }
        this._camCheckBusy = false;
    }

    _applyPrivacyChange() {
        if (this._destroyed)
            return;
        this._syncMiniPrivacyDot();
        this._backdrop?.queue_repaint();
        if (!this._expanded && this._collapsedMediaBox?.visible) {
            const media = this._mpris?.active ?? null;
            const curText = this._miniWordsBox?.visible ? this._lastMiniLineText : this._lastMiniText;
            const wordCount = this._miniWordsBox?.visible ? this._lastMiniWords.length : 0;
            const nextW = this._calcCollapsedMediaWidth(media, curText, wordCount);
            if (nextW !== this._curW) {
                this._curW = nextW;
                this._syncFullscreenAndPosition(true);
            }
        }
    }

    _bindDefaultSink() {
        for (const id of this._sinkSignals) {
            try { this._defaultSink?.disconnect(id); } catch (_e) {}
        }
        this._sinkSignals = [];
        this._defaultSink = this._mixer?.get_default_sink() ?? null;
        if (this._defaultSink) {
            this._sinkSignals.push(
                this._defaultSink.connect('notify::volume', () => this._updateVolumePill()),
                this._defaultSink.connect('notify::is-muted', () => this._updateVolumePill()),
            );
        }
        this._updateVolumePill();
        if (this._sinkPickerOpen)
            this._renderSinkList();
    }

    _updateVolumePill() {
        if (!this._volLabel || !this._volIcon)
            return;
        if (!this._defaultSink || !this._mixer) {
            this._volLabel.text = '--';
            return;
        }
        const maxNorm = Math.max(1, this._mixer.get_vol_max_norm());
        const pct = Math.round((this._defaultSink.volume / maxNorm) * 100);
        const muted = this._defaultSink.is_muted;
        this._volLabel.text = muted ? '0%' : `${pct}%`;
        this._volIcon.icon_name = muted || pct === 0
            ? 'audio-volume-muted-symbolic'
            : pct > 65 ? 'audio-volume-high-symbolic'
            : pct > 30 ? 'audio-volume-medium-symbolic' : 'audio-volume-low-symbolic';
        if (this._expanded && !this._mpris?.active)
            this._idleAudioVal.text = this._defaultSink.description || 'Системный выход';
    }

    _toggleMute() {
        if (!this._defaultSink)
            return;
        this._defaultSink.change_is_muted(!this._defaultSink.is_muted);
    }

    _nudgeVolume(deltaFrac) {
        if (!this._defaultSink || !this._mixer)
            return;
        const maxNorm = Math.max(1, this._mixer.get_vol_max_norm());
        const nextVol = Math.max(0, Math.min(maxNorm * 1.25, this._defaultSink.volume + deltaFrac * maxNorm));
        if (nextVol > 0 && this._defaultSink.is_muted)
            this._defaultSink.change_is_muted(false);
        this._defaultSink.set_volume(nextVol);
        this._defaultSink.push_volume();
    }

    _renderSinkList() {
        if (!this._sinkStrip || !this._mixer)
            return;
        this._sinkStrip.destroy_all_children();
        if (!this._sinkPickerOpen)
            return;
        const sinks = this._mixer.get_sinks();
        if (!sinks || sinks.length === 0) {
            this._sinkStrip.add_child(new St.Label({ style_class: 'atoll-empty-hint', text: 'Нет аудиоустройств' }));
            return;
        }
        for (const sink of sinks) {
            const active = this._defaultSink && sink.id === this._defaultSink.id;
            const btn = new St.Button({
                style_class: active ? 'atoll-sink-item-active' : 'atoll-sink-item',
                reactive: true,
                label: (sink.description || sink.name || 'Выход').slice(0, 26),
            });
            btn.connect('clicked', () => {
                this._mixer.set_default_sink(sink);
                this._sinkPickerOpen = false;
                this._refreshView();
            });
            this._sinkStrip.add_child(btn);
        }
    }

    _destroyMixer() {
        for (const id of this._sinkSignals) {
            try { this._defaultSink?.disconnect(id); } catch (_e) {}
        }
        this._sinkSignals = [];
        this._defaultSink = null;

        for (const id of this._mixerSignals) {
            try { this._mixer?.disconnect(id); } catch (_e) {}
        }
        this._mixerSignals = [];
        this._mixer = null;
    }

    _initOsdHook() {
        const mgr = Main.osdWindowManager;
        if (!mgr)
            return;
        this._origOsd = {
            show: mgr.show.bind(mgr),
            showOne: mgr.showOne?.bind(mgr),
            showAll: mgr.showAll?.bind(mgr),
        };

        const handleOsd = (icon, label, level, maxLevel) => {
            const mon = Main.layoutManager.primaryMonitor;
            if (!this._volumeOsdEnabled || !mon || this._shouldHideForGame() || this._expanded)
                return false;
            const maxVal = maxLevel && maxLevel > 0 ? maxLevel : 1.0;
            const ratio = level !== undefined && level !== null ? Math.max(0, Math.min(1, level / maxVal)) : 0;
            const muted = ratio === 0;
            this._showHud({
                gicon: icon,
                iconName: null,
                label: label || (muted ? 'Без звука' : 'Громкость'),
                ratio,
                valueText: `${Math.round(ratio * 100)}%`,
                muted,
                swatchCss: null,
            });
            return true;
        };

        mgr.show = (icon, label, levels) => {
            const prim = Main.layoutManager.primaryIndex;
            const lvl = levels?.[prim];
            if (lvl && handleOsd(icon, label, lvl.level, lvl.maxLevel))
                return;
            this._origOsd.show(icon, label, levels);
        };
        if (mgr.showOne) {
            mgr.showOne = (monitorIndex, icon, label, level, maxLevel) => {
                if (monitorIndex === Main.layoutManager.primaryIndex && handleOsd(icon, label, level, maxLevel))
                    return;
                this._origOsd.showOne(monitorIndex, icon, label, level, maxLevel);
            };
        }
        if (mgr.showAll) {
            mgr.showAll = (icon, label, level, maxLevel) => {
                if (handleOsd(icon, label, level, maxLevel))
                    return;
                this._origOsd.showAll(icon, label, level, maxLevel);
            };
        }
    }

    _restoreOsdHook() {
        const mgr = Main.osdWindowManager;
        if (!mgr || !this._origOsd)
            return;
        mgr.show = this._origOsd.show;
        if (this._origOsd.showOne)
            mgr.showOne = this._origOsd.showOne;
        if (this._origOsd.showAll)
            mgr.showAll = this._origOsd.showAll;
        this._origOsd = null;
    }

    _showHud(state, durationMs = 1900) {
        this._hudState = state;
        this._bannerNotif = null;
        this._stopBannerTimer();
        this._stopHudTimer();
        this._hudTimerId = GLib.timeout_add(GLib.PRIORITY_DEFAULT_IDLE, durationMs, () => {
            this._hudTimerId = 0;
            this._hudState = null;
            this._refreshView();
            return GLib.SOURCE_REMOVE;
        });
        this._refreshView();
    }

    _stopHudTimer() {
        if (this._hudTimerId) {
            GLib.source_remove(this._hudTimerId);
            this._hudTimerId = 0;
        }
    }

    _renderHudPill() {
        const s = this._hudState;
        if (!s)
            return;
        if (s.swatchCss) {
            this._hudIcon.visible = false;
            this._hudSwatch.visible = true;
            this._hudSwatch.style = s.swatchCss;
            this._hudTrack.visible = false;
        } else {
            this._hudSwatch.visible = false;
            this._hudIcon.visible = true;
            if (s.gicon)
                this._hudIcon.gicon = s.gicon;
            else
                this._hudIcon.icon_name = s.iconName || 'audio-volume-high-symbolic';
            this._hudTrack.visible = s.ratio !== null && s.ratio !== undefined;
            if (this._hudTrack.visible) {
                this._hudFill.style_class = s.muted ? 'atoll-hud-fill-muted' : 'atoll-hud-fill';
                this._hudFill.width = Math.round(112 * Math.max(0, Math.min(1, s.ratio)));
            }
        }
        this._hudLabel.text = s.label || '';
        this._hudVal.text = s.valueText || '';
    }

    _pickScreenColor() {
        this._collapse();
        GLib.timeout_add(GLib.PRIORITY_DEFAULT_IDLE, 200, () => {
            if (this._destroyed)
                return GLib.SOURCE_REMOVE;
            Gio.DBus.session.call(
                'org.gnome.Shell.Screenshot',
                '/org/gnome/Shell/Screenshot',
                'org.gnome.Shell.Screenshot',
                'PickColor',
                null,
                new GLib.VariantType('(a{sv})'),
                Gio.DBusCallFlags.NONE,
                -1,
                null,
                (conn, res) => {
                    if (this._destroyed)
                        return;
                    try {
                        const [dict] = conn.call_finish(res).deepUnpack();
                        const rgb = dict.color?.deepUnpack();
                        if (!rgb || rgb.length < 3)
                            return;
                        const toHex = (v) => Math.max(0, Math.min(255, Math.round(v * 255)))
                            .toString(16).padStart(2, '0').toUpperCase();
                        const hex = `#${toHex(rgb[0])}${toHex(rgb[1])}${toHex(rgb[2])}`;
                        St.Clipboard.get_default().set_text(St.ClipboardType.CLIPBOARD, hex);
                        this._showHud({
                            label: 'Цвет скопирован',
                            valueText: hex,
                            swatchCss: `background-color: ${hex}; width: 16px; height: 16px; border-radius: 5px; border: 1px solid rgba(255,255,255,0.4);`,
                            ratio: null,
                        }, 2600);
                    } catch (_e) {}
                }
            );
            return GLib.SOURCE_REMOVE;
        });
    }

    _initNotificationListener() {
        const tray = Main.messageTray;
        if (!tray)
            return;

        // Route visual banners exclusively into Dynamic Island without triggering DND icon
        this._origTrayShowNotification = tray._showNotification;
        tray._showNotification = () => {
            const dropped = tray._notificationQueue?.splice(0) ?? [];
            if (dropped.length > 0)
                tray.emit('queue-changed');
            tray._updateNotificationTimeout?.(0);
        };
        if (tray._notification) {
            tray._notificationRemoved = true;
            tray._hideNotification?.(false);
        } else {
            tray._notificationQueue?.splice(0);
            tray.visible = false;
        }

        this._connect(tray, 'source-added', (_t, source) => {
            if (!this._destroyed)
                this._watchSource(source, true);
        });
        this._connect(tray, 'source-removed', (_t, source) => {
            if (!this._destroyed)
                this._unwatchSource(source);
        });

        for (const source of tray.getSources())
            this._watchSource(source, false);
    }

    _watchSource(source, triggerBanner) {
        if (!source || this._notifSources.has(source))
            return;

        const addId = source.connect('notification-added', (_s, notif) => {
            if (!this._destroyed)
                this._trackNotification(notif, true);
        });
        const destId = source.connect('destroy', () => {
            if (!this._destroyed)
                this._unwatchSource(source);
        });
        this._notifSources.set(source, [addId, destId]);

        for (const notif of (source.notifications ?? []))
            this._trackNotification(notif, triggerBanner);
    }

    _unwatchSource(source) {
        const ids = this._notifSources.get(source);
        if (ids) {
            for (const id of ids) {
                try { source.disconnect(id); } catch (_e) {}
            }
            this._notifSources.delete(source);
        }
    }

    _trackNotification(notif, triggerBanner) {
        if (!notif || notif._destroyed)
            return;
        if (this._notifications.some(entry => entry.notif === notif))
            return;

        const destroyId = notif.connect('destroy', () => {
            if (this._destroyed)
                return;
            this._notifications = this._notifications.filter(entry => entry.notif !== notif);
            if (this._bannerNotif === notif) {
                this._bannerNotif = null;
                this._stopBannerTimer();
            }
            if (this._expanded && this._activeTab === 'notifications')
                this._renderNotificationsList();
            this._refreshView();
        });

        this._notifications.unshift({ notif, destroyId });
        if (triggerBanner && !this._expanded && !this._shouldHideForGame()) {
            this._unreadCount++;
            this._bannerNotif = notif;
            this._stopBannerTimer();
            this._bannerTimerId = GLib.timeout_add(GLib.PRIORITY_DEFAULT_IDLE, 4200, () => {
                this._bannerTimerId = 0;
                this._bannerNotif = null;
                this._refreshView();
                return GLib.SOURCE_REMOVE;
            });
        } else if (triggerBanner) {
            this._unreadCount++;
        }
        if (this._expanded && this._activeTab === 'notifications')
            this._renderNotificationsList();
        this._refreshView();
    }

    _stopBannerTimer() {
        if (this._bannerTimerId) {
            GLib.source_remove(this._bannerTimerId);
            this._bannerTimerId = 0;
        }
    }

    _renderNotifBanner() {
        const n = this._bannerNotif;
        if (!n)
            return;
        const gicon = n.gicon || n.source?.icon || new Gio.ThemedIcon({ name: 'message-indicator-symbolic' });
        this._notifPillIcon.gicon = gicon;
        this._notifPillTitle.text = n.title || n.source?.title || 'Уведомление';
        this._notifPillBody.text = (n.body || '').replace(/\s+/g, ' ').trim() || (n.source?.title || '');
        this._notifPillBody.visible = Boolean(this._notifPillBody.text);
    }

    _renderNotificationsList() {
        if (!this._notifListBox)
            return;
        this._notifListBox.destroy_all_children();
        this._notifications = this._notifications.filter(e => !e.notif._destroyed);

        const empty = this._notifications.length === 0;
        this._notifEmptyLabel.visible = empty;
        this._notifCountHeader.text = empty
            ? 'Уведомления'
            : `Уведомлений: ${this._notifications.length}`;

        for (const { notif } of this._notifications) {
            const cardBtn = new St.Button({
                style_class: 'atoll-notif-card',
                reactive: true,
                x_expand: true,
            });
            const row = new St.BoxLayout({ x_expand: true, style: 'spacing: 10px;' });
            const icon = new St.Icon({
                gicon: notif.gicon || notif.source?.icon || new Gio.ThemedIcon({ name: 'message-indicator-symbolic' }),
                icon_size: 24,
                y_align: Clutter.ActorAlign.CENTER,
            });

            const textCol = new St.BoxLayout({
                orientation: Clutter.Orientation.VERTICAL,
                x_expand: true,
                y_align: Clutter.ActorAlign.CENTER,
            });
            const topMeta = new St.BoxLayout({ x_expand: true, style: 'spacing: 6px;' });
            const titleLbl = new St.Label({ style_class: 'atoll-notif-title', text: notif.title || notif.source?.title || 'Уведомление', x_expand: true });
            titleLbl.clutter_text.ellipsize = Pango.EllipsizeMode.END;
            const dt = notif.datetime ? notif.datetime.format('%H:%M') : '';
            const timeLbl = new St.Label({ style_class: 'atoll-notif-meta', text: dt || '' });
            topMeta.add_child(titleLbl);
            topMeta.add_child(timeLbl);

            const bodyStr = (notif.body || '').replace(/\s+/g, ' ').trim();
            const bodyLbl = new St.Label({ style_class: 'atoll-notif-body', text: bodyStr, visible: Boolean(bodyStr) });
            bodyLbl.clutter_text.ellipsize = Pango.EllipsizeMode.END;

            textCol.add_child(topMeta);
            if (bodyStr)
                textCol.add_child(bodyLbl);

            const closeBtn = new St.Button({
                style_class: 'atoll-notif-dismiss',
                reactive: true,
                y_align: Clutter.ActorAlign.CENTER,
                child: new St.Icon({ icon_name: 'preview-close-symbolic', icon_size: 13 }),
            });
            closeBtn.connect('clicked', () => {
                if (!notif._destroyed)
                    notif.destroy();
                return Clutter.EVENT_STOP;
            });

            row.add_child(icon);
            row.add_child(textCol);
            row.add_child(closeBtn);
            cardBtn.set_child(row);
            cardBtn.connect('clicked', () => {
                this._collapse();
                if (!notif._destroyed)
                    notif.activate();
            });
            this._notifListBox.add_child(cardBtn);
        }
    }

    _clearAllNotifications() {
        for (const source of [...this._notifSources.keys()])
            source.destroyNonResidentNotifications?.();
        for (const { notif } of [...this._notifications]) {
            if (!notif._destroyed)
                notif.destroy();
        }
        this._renderNotificationsList();
        this._refreshView();
    }

    _destroyNotificationListener() {
        const tray = Main.messageTray;
        if (tray && this._origTrayShowNotification) {
            tray._showNotification = this._origTrayShowNotification;
            this._origTrayShowNotification = null;
        }
        for (const source of [...this._notifSources.keys()])
            this._unwatchSource(source);
        for (const { notif, destroyId } of this._notifications) {
            try { notif.disconnect(destroyId); } catch (_e) {}
        }
        this._notifications = [];
        this._bannerNotif = null;
    }

    _toggleCountdown() {
        if (this._timerRunning) {
            this._timerRunning = false;
            this._stopTimerTick();
        } else {
            if (this._timerRemainingSec <= 0)
                this._timerRemainingSec = this._timerTotalSec;
            this._timerRunning = true;
            this._timerTickId = GLib.timeout_add_seconds(GLib.PRIORITY_DEFAULT_IDLE, 1, () => {
                if (!this._timerRunning)
                    return GLib.SOURCE_REMOVE;
                this._timerRemainingSec = Math.max(0, this._timerRemainingSec - 1);
                this._renderTimerUI();
                if (this._timerRemainingSec <= 0) {
                    this._timerRunning = false;
                    this._timerTickId = 0;
                    try {
                        global.display.get_sound_player().play_from_theme('complete', 'Timer completed', null);
                    } catch (_e) {}
                    if (!this._expanded) {
                        this._showHud({
                            iconName: 'alarm-symbolic',
                            label: 'Таймер завершён',
                            valueText: '0:00',
                            ratio: null,
                        }, 3500);
                    }
                    this._refreshView();
                    return GLib.SOURCE_REMOVE;
                }
                if (!this._expanded)
                    this._refreshView();
                return GLib.SOURCE_CONTINUE;
            });
        }
        this._renderTimerUI();
        this._refreshView();
    }

    _stopTimerTick() {
        if (this._timerTickId) {
            GLib.source_remove(this._timerTickId);
            this._timerTickId = 0;
        }
    }

    _renderTimerUI() {
        if (!this._timerDisplay || !this._timerStartBtn)
            return;
        const txt = fmtSeconds(this._timerRemainingSec);
        this._timerDisplay.text = txt;
        this._timerStartBtn.label = this._timerRunning ? 'Пауза' : 'Старт';
        if (this._idleTimerVal)
            this._idleTimerVal.text = txt;
    }
}
