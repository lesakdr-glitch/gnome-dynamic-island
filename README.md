# macOS Dynamic Island for GNOME Shell

A top-center Dynamic Island notch extension for GNOME Shell (50 / 51), written in GJS using Cairo and St/Clutter.

## Features

- **MPRIS Media Player**: album artwork with ambient glow, progress scrubber, shuffle/repeat/playback controls, and animated equalizer bars.
- **Synced Lyrics**: LRCLIB fetching with metadata cleanup, local caching (`~/.cache/gnome-atoll/lyrics/`), dynamic notch sizing, and per-word animation in the collapsed pill.
- **Privacy Indicator**: live orange/green indicator when microphone or webcam is active, plus a preference to hide or show the idle camera lens.
- **Notifications**: live notification pill in the collapsed notch and a dedicated notifications tab.
- **Timer**: built-in countdown timer with status badge in the collapsed pill.
- **System Monitor**: live CPU, RAM, disk, network, and GPU (`nvidia-smi`) sparklines.
- **Quick Utilities**: inline volume HUD, audio output sink switcher, and color picker.
- **Fullscreen aware**: automatically hides when a fullscreen window covers the top panel.

## Requirements

- GNOME Shell 50 or 51 (Wayland or X11)
- Optional: `nvidia-smi` for GPU telemetry in the Stats tab
- Optional: `fuser` (`psmisc`) for active webcam privacy indicator detection

## Installation

Clone directly into your GNOME Shell extensions directory (the directory name must match the UUID `dynamic-island@macos`):

```bash
git clone https://github.com/lesakdr-glitch/gnome-dynamic-island.git ~/.local/share/gnome-shell/extensions/dynamic-island@macos
```

Restart GNOME Shell:
- **Wayland**: log out and log back in.
- **X11**: press `Alt + F2`, type `r`, and press `Enter`.

Enable the extension:

```bash
gnome-extensions enable dynamic-island@macos
```

## Uninstall

```bash
gnome-extensions disable dynamic-island@macos
rm -rf ~/.local/share/gnome-shell/extensions/dynamic-island@macos
```

## Credits

Inspired by [Atoll](https://github.com/Ebullioscopic/Atoll) for macOS.

## License

This project is licensed under the [GPL-3.0](LICENSE).
