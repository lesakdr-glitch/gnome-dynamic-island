import Adw from 'gi://Adw';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import Gtk from 'gi://Gtk';
import { ExtensionPreferences } from 'resource:///org/gnome/Shell/Extensions/js/extensions/prefs.js';

function clearLyricsCacheFiles() {
    const cacheDir = GLib.build_filenamev([GLib.get_user_cache_dir(), 'gnome-atoll', 'lyrics']);
    const dirFile = Gio.File.new_for_path(cacheDir);
    if (!dirFile.query_exists(null))
        return 0;

    let deleted = 0;
    const enumerator = dirFile.enumerate_children('standard::name,standard::type', Gio.FileQueryInfoFlags.NONE, null);
    let info;
    while ((info = enumerator.next_file(null)) !== null) {
        const name = info.get_name();
        if (!name.endsWith('.json'))
            continue;
        try {
            dirFile.get_child(name).delete(null);
            deleted++;
        } catch (_e) {}
    }
    enumerator.close(null);
    return deleted;
}

export default class DynamicIslandPreferences extends ExtensionPreferences {
    fillPreferencesWindow(window) {
        const settings = this.getSettings();
        const page = new Adw.PreferencesPage({
            title: 'General',
            icon_name: 'preferences-system-symbolic',
        });

        const appearanceGroup = new Adw.PreferencesGroup({
            title: 'Appearance & Lyrics',
        });

        const lensRow = new Adw.SwitchRow({
            title: 'Show camera lens in idle state',
            subtitle: 'Live privacy indicator still lights up when microphone or camera is active',
        });
        settings.bind('show-camera-lens', lensRow, 'active', Gio.SettingsBindFlags.DEFAULT);
        appearanceGroup.add(lensRow);

        const lyricsRow = new Adw.SwitchRow({
            title: 'Show synced lyrics in collapsed notch',
            subtitle: 'Keep expanded player lyrics enabled even when disabled in collapsed mode',
        });
        settings.bind('collapsed-synced-lyrics', lyricsRow, 'active', Gio.SettingsBindFlags.DEFAULT);
        appearanceGroup.add(lyricsRow);

        const widthRow = Adw.SpinRow.new_with_range(25, 70, 1);
        widthRow.title = 'Maximum collapsed notch width (%)';
        widthRow.subtitle = 'Percentage of primary monitor width when stretching to fit text';
        settings.bind('max-collapsed-width-percent', widthRow, 'value', Gio.SettingsBindFlags.DEFAULT);
        appearanceGroup.add(widthRow);

        const behaviorGroup = new Adw.PreferencesGroup({
            title: 'Behavior & Privacy',
        });

        const privacyRow = new Adw.SwitchRow({
            title: 'Live microphone & camera privacy indicator',
            subtitle: 'Show orange dot for microphone and green dot for active webcam streams',
        });
        settings.bind('privacy-indicator', privacyRow, 'active', Gio.SettingsBindFlags.DEFAULT);
        behaviorGroup.add(privacyRow);

        const hideGamesRow = new Adw.SwitchRow({
            title: 'Auto-hide in games and fullscreen windows',
            subtitle: 'Hide the island when GameMode is active or a fullscreen window is open',
        });
        settings.bind('auto-hide-games', hideGamesRow, 'active', Gio.SettingsBindFlags.DEFAULT);
        behaviorGroup.add(hideGamesRow);

        const osdRow = new Adw.SwitchRow({
            title: 'Intercept system volume HUD',
            subtitle: 'Show volume changes inline inside the collapsed island',
        });
        settings.bind('volume-osd', osdRow, 'active', Gio.SettingsBindFlags.DEFAULT);
        behaviorGroup.add(osdRow);

        const cacheGroup = new Adw.PreferencesGroup({
            title: 'Cache & Maintenance',
        });

        const cacheRow = new Adw.ActionRow({
            title: 'Clear Lyrics Cache',
            subtitle: 'Remove cached LRCLIB JSON files from ~/.cache/gnome-atoll/lyrics/',
        });
        const clearBtn = new Gtk.Button({
            label: 'Clear',
            valign: Gtk.Align.CENTER,
            css_classes: ['destructive-action'],
        });
        const btnSigId = clearBtn.connect('clicked', () => {
            try {
                const count = clearLyricsCacheFiles();
                const msg = count > 0
                    ? `Removed ${count} cached lyrics file${count === 1 ? '' : 's'}`
                    : 'Lyrics cache is already empty';
                cacheRow.subtitle = msg;
                window.add_toast(new Adw.Toast({ title: msg }));
            } catch (e) {
                const err = `Failed to clear cache: ${e.message}`;
                cacheRow.subtitle = err;
                window.add_toast(new Adw.Toast({ title: err }));
            }
        });
        cacheRow.add_suffix(clearBtn);
        cacheRow.set_activatable_widget(clearBtn);
        cacheGroup.add(cacheRow);

        const closeSigId = window.connect('close-request', () => {
            clearBtn.disconnect(btnSigId);
            window.disconnect(closeSigId);
            return false;
        });

        page.add(appearanceGroup);
        page.add(behaviorGroup);
        page.add(cacheGroup);
        window.add(page);
    }
}
