import Cairo from 'gi://cairo';
import GdkPixbuf from 'gi://GdkPixbuf';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import GObject from 'gi://GObject';
import St from 'gi://St';

export function roundedRectPath(cr, x, y, w, h, r) {
    const rad = Math.max(0, Math.min(r, w * 0.5, h * 0.5));
    cr.newSubPath();
    cr.arc(x + w - rad, y + rad, rad, -Math.PI / 2, 0);
    cr.arc(x + w - rad, y + h - rad, rad, 0, Math.PI / 2);
    cr.arc(x + rad, y + h - rad, rad, Math.PI / 2, Math.PI);
    cr.arc(x + rad, y + rad, rad, Math.PI, Math.PI * 1.5);
    cr.closePath();
}

/**
 * Draws the exact Atoll NotchShape with top concave inverted ears flush at y = 0
 * and smooth rounded bottom corners, pure #000000 body, optional artwork glow,
 * and subtle hairline edge highlight.
 */
export function drawAtollNotchBackdrop(cr, w, h, topR, botR, lensMode, glowRgb = null, glowSecondaryRgb = null, isCollapsed = false) {
    cr.save();
    cr.setOperator(Cairo.Operator.CLEAR);
    cr.paint();
    cr.setOperator(Cairo.Operator.OVER);

    if (w <= 4 || h <= 4) {
        cr.restore();
        return;
    }

    const tr = Math.max(2, Math.min(topR, w * 0.14, h * 0.4));
    const br = Math.max(6, Math.min(botR, (w - tr * 2) * 0.45, h - tr - 1));

    const traceNotch = () => {
        cr.newPath();
        cr.moveTo(0, 0);
        // Top-left concave ear curving inward from panel edge (0,0) -> (tr, tr)
        cr.curveTo(tr * 0.58, 0, tr, tr * 0.42, tr, tr);
        // Left vertical edge down to bottom-left corner start
        cr.lineTo(tr, h - br);
        // Bottom-left convex curve
        cr.curveTo(tr, h - br * 0.42, tr + br * 0.42, h, tr + br, h);
        // Bottom flat edge
        cr.lineTo(w - tr - br, h);
        // Bottom-right convex curve
        cr.curveTo(w - tr - br * 0.42, h, w - tr, h - br * 0.42, w - tr, h - br);
        // Right vertical edge up to top-right ear
        cr.lineTo(w - tr, tr);
        // Top-right concave ear curving outward to (w, 0)
        cr.curveTo(w - tr, tr * 0.42, w - tr * 0.58, 0, w, 0);
        cr.closePath();
    };

    traceNotch();
    cr.setSourceRGBA(0, 0, 0, 1.0);
    cr.fillPreserve();

    // Artwork-reactive ambient glow + subtle edge rim tint
    if (glowRgb) {
        cr.save();
        cr.clipPreserve();
        const [r, g, b] = glowRgb;
        const [sr, sg, sb] = glowSecondaryRgb || glowRgb;

        if (isCollapsed) {
            const cx = Math.min(w * 0.14, 34);
            const cy = h * 0.5;
            const rad = Math.max(110, w * 0.68);
            const radial = new Cairo.RadialGradient(cx, cy, 4, cx, cy, rad);
            radial.addColorStopRGBA(0.0, r / 255, g / 255, b / 255, 0.28);
            radial.addColorStopRGBA(0.45, r / 255, g / 255, b / 255, 0.11);
            radial.addColorStopRGBA(1.0, sr / 255, sg / 255, sb / 255, 0.0);
            cr.setSource(radial);
            cr.paint();

            const rightWash = new Cairo.RadialGradient(w * 0.85, h * 0.5, 4, w * 0.85, h * 0.5, w * 0.45);
            rightWash.addColorStopRGBA(0.0, sr / 255, sg / 255, sb / 255, 0.12);
            rightWash.addColorStopRGBA(1.0, sr / 255, sg / 255, sb / 255, 0.0);
            cr.setSource(rightWash);
            cr.paint();
        } else {
            const cx = Math.min(w * 0.19, 118);
            const cy = h * 0.54;
            const rad = Math.max(220, w * 0.54);
            const radial = new Cairo.RadialGradient(cx, cy, 12, cx, cy, rad);
            radial.addColorStopRGBA(0.0, r / 255, g / 255, b / 255, 0.36);
            radial.addColorStopRGBA(0.42, r / 255, g / 255, b / 255, 0.16);
            radial.addColorStopRGBA(0.80, r / 255, g / 255, b / 255, 0.04);
            radial.addColorStopRGBA(1.0, r / 255, g / 255, b / 255, 0.0);
            cr.setSource(radial);
            cr.paint();

            const wash = new Cairo.RadialGradient(w * 0.72, h * 0.46, 10, w * 0.72, h * 0.46, w * 0.58);
            wash.addColorStopRGBA(0.0, sr / 255, sg / 255, sb / 255, 0.15);
            wash.addColorStopRGBA(0.55, sr / 255, sg / 255, sb / 255, 0.05);
            wash.addColorStopRGBA(1.0, sr / 255, sg / 255, sb / 255, 0.0);
            cr.setSource(wash);
            cr.paint();
        }
        cr.restore();
        traceNotch();
    }

    // Subtle specular rim along the notch silhouette (tinted lightly by artwork when playing)
    const rimGrad = new Cairo.LinearGradient(0, 2, 0, h);
    if (glowRgb) {
        const [r, g, b] = glowRgb;
        const rr = 0.65 + 0.35 * (r / 255);
        const rg = 0.65 + 0.35 * (g / 255);
        const rb = 0.65 + 0.35 * (b / 255);
        rimGrad.addColorStopRGBA(0.0, rr, rg, rb, 0.05);
        rimGrad.addColorStopRGBA(0.45, rr, rg, rb, 0.12);
        rimGrad.addColorStopRGBA(1.0, rr, rg, rb, 0.22);
    } else {
        rimGrad.addColorStopRGBA(0.0, 1, 1, 1, 0.03);
        rimGrad.addColorStopRGBA(0.4, 1, 1, 1, 0.07);
        rimGrad.addColorStopRGBA(1.0, 1, 1, 1, 0.13);
    }
    cr.setSource(rimGrad);
    cr.setLineWidth(1.0);
    cr.stroke();

    // Recessed camera lens or live privacy indicator in centered idle notch
    const mode = lensMode === true ? 'lens' : (lensMode || 'none');
    if (mode !== 'none') {
        const cx = w * 0.5;
        const cy = h * 0.48;
        if (mode === 'camera' || mode === 'mic') {
            const [pr, pg, pb] = mode === 'camera'
                ? [0.188, 0.820, 0.345]  // #30D158
                : [1.000, 0.624, 0.039]; // #FF9F0A

            // Soft radial glow
            const glow = new Cairo.RadialGradient(cx, cy, 1.5, cx, cy, 13.0);
            glow.addColorStopRGBA(0.0, pr, pg, pb, 0.48);
            glow.addColorStopRGBA(0.55, pr, pg, pb, 0.16);
            glow.addColorStopRGBA(1.0, pr, pg, pb, 0.0);
            cr.arc(cx, cy, 13.0, 0, Math.PI * 2);
            cr.setSource(glow);
            cr.fill();

            // Dark outer bezel
            cr.arc(cx, cy, 5.4, 0, Math.PI * 2);
            cr.setSourceRGBA(0.06, 0.07, 0.09, 0.96);
            cr.fill();

            // Glowing privacy dot core
            cr.arc(cx, cy, 3.6, 0, Math.PI * 2);
            cr.setSourceRGBA(pr, pg, pb, 0.98);
            cr.fill();

            // Specular pinpoint
            cr.arc(cx - 1.0, cy - 1.0, 1.1, 0, Math.PI * 2);
            cr.setSourceRGBA(1.0, 1.0, 1.0, 0.55);
            cr.fill();
        } else {
            cr.arc(cx, cy, 5.2, 0, Math.PI * 2);
            cr.setSourceRGBA(0.09, 0.10, 0.13, 0.95);
            cr.fill();

            cr.arc(cx, cy, 3.0, 0, Math.PI * 2);
            cr.setSourceRGBA(0.05, 0.14, 0.24, 0.95);
            cr.fill();

            cr.arc(cx - 1.1, cy - 1.1, 1.1, 0, Math.PI * 2);
            cr.setSourceRGBA(0.45, 0.68, 0.95, 0.42);
            cr.fill();
        }
    }

    cr.restore();
}

export const ArtworkThumb = GObject.registerClass({
    GTypeName: 'AtollArtworkThumb',
}, class ArtworkThumb extends St.DrawingArea {
    _init(size, radius, placeholderIcon = false) {
        super._init({
            width: size,
            height: size,
        });
        this._size = size;
        this._radius = radius;
        this._placeholderIcon = placeholderIcon;
        this._surface = null;
        this._accent = [110, 168, 254];
    }

    setPixbuf(pixbuf, accent) {
        this._surface = null;
        if (accent)
            this._accent = accent;

        if (pixbuf) {
            const target = Math.max(8, this._size);
            const scaled = pixbuf.scale_simple(target, target, GdkPixbuf.InterpType.BILINEAR);
            if (scaled) {
                try {
                    const tmpPath = GLib.build_filenamev([GLib.get_tmp_dir(), `atoll-art-${target}-${GLib.get_monotonic_time()}.png`]);
                    scaled.savev(tmpPath, 'png', [], []);
                    this._surface = Cairo.ImageSurface.createFromPNG(tmpPath);
                    Gio.File.new_for_path(tmpPath).delete(null);
                } catch (_e) {
                    this._surface = null;
                }
            }
        }
        this.queue_repaint();
    }

    vfunc_repaint() {
        const cr = this.get_context();
        const [w, h] = this.get_surface_size();
        cr.setOperator(Cairo.Operator.CLEAR);
        cr.paint();
        cr.setOperator(Cairo.Operator.OVER);

        roundedRectPath(cr, 0, 0, w, h, this._radius);
        cr.clip();

        if (this._surface) {
            const sw = Math.max(1, this._surface.getWidth());
            const sh = Math.max(1, this._surface.getHeight());
            cr.scale(w / sw, h / sh);
            cr.setSourceSurface(this._surface, 0, 0);
            cr.paint();
        } else {
            const [r, g, b] = this._accent;
            const grad = new Cairo.LinearGradient(0, 0, w, h);
            grad.addColorStopRGBA(0, r / 255, g / 255, b / 255, 0.36);
            grad.addColorStopRGBA(1, 0.08, 0.09, 0.14, 0.95);
            cr.setSource(grad);
            cr.paint();

            if (this._placeholderIcon) {
                cr.setSourceRGBA(1, 1, 1, 0.52);
                const cx = w * 0.5;
                const cy = h * 0.5;
                cr.arc(cx - w * 0.09, cy + h * 0.13, w * 0.085, 0, Math.PI * 2);
                cr.arc(cx + w * 0.13, cy + h * 0.08, w * 0.085, 0, Math.PI * 2);
                cr.fill();
                cr.setLineWidth(Math.max(2, w * 0.065));
                cr.moveTo(cx - w * 0.02, cy + h * 0.12);
                cr.lineTo(cx - w * 0.02, cy - h * 0.18);
                cr.lineTo(cx + w * 0.20, cy - h * 0.24);
                cr.lineTo(cx + w * 0.20, cy + h * 0.07);
                cr.stroke();
            }
        }

        cr.resetClip();
        roundedRectPath(cr, 0.5, 0.5, w - 1, h - 1, Math.max(1, this._radius - 0.5));
        cr.setSourceRGBA(1, 1, 1, 0.14);
        cr.setLineWidth(1.0);
        cr.stroke();

        cr.$dispose();
    }
});

/**
 * Animated Atoll-style vertical bar visualizer tinted from album artwork accent color.
 */
export const EqualizerBars = GObject.registerClass({
    GTypeName: 'AtollEqualizerBars',
}, class EqualizerBars extends St.DrawingArea {
    _init(barCount = 4, width = 22, height = 16) {
        super._init({ width, height });
        this._bars = barCount;
        this._playing = false;
        this._phase = 0;
        this._accent = [110, 168, 254];
        this._timerId = 0;
        this._levels = new Array(barCount).fill(0.22);
    }

    setAccent(rgb) {
        if (rgb)
            this._accent = rgb;
        this.queue_repaint();
    }

    setPlaying(playing) {
        if (this._playing === playing)
            return;
        this._playing = playing;
        if (playing && this.visible) {
            this._startAnim();
        } else {
            this._stopAnim();
            if (!playing)
                this._levels.fill(0.20);
            this.queue_repaint();
        }
    }

    setActiveVisible(visible) {
        if (visible && this._playing)
            this._startAnim();
        else
            this._stopAnim();
    }

    _startAnim() {
        if (this._timerId)
            return;
        this._timerId = GLib.timeout_add(GLib.PRIORITY_DEFAULT_IDLE, 115, () => {
            if (!this._playing) {
                this._timerId = 0;
                return GLib.SOURCE_REMOVE;
            }
            this._phase += 0.36;
            for (let i = 0; i < this._bars; i++) {
                const target = 0.28 + 0.72 * Math.abs(Math.sin(this._phase * (1.0 + i * 0.27) + i * 1.45));
                this._levels[i] = this._levels[i] * 0.35 + target * 0.65;
            }
            this.queue_repaint();
            return GLib.SOURCE_CONTINUE;
        });
    }

    _stopAnim() {
        if (this._timerId) {
            GLib.source_remove(this._timerId);
            this._timerId = 0;
        }
    }

    vfunc_repaint() {
        const cr = this.get_context();
        const [w, h] = this.get_surface_size();
        cr.setOperator(Cairo.Operator.CLEAR);
        cr.paint();
        cr.setOperator(Cairo.Operator.OVER);

        const gap = 2.0;
        const barW = Math.max(2.0, (w - gap * (this._bars - 1)) / this._bars);
        const [r, g, b] = this._accent;

        for (let i = 0; i < this._bars; i++) {
            const lvl = this._playing ? this._levels[i] : 0.22;
            const barH = Math.max(barW, lvl * (h - 2));
            const x = i * (barW + gap);
            const y = (h - barH) * 0.5;
            roundedRectPath(cr, x, y, barW, barH, barW * 0.5);
            if (this._playing)
                cr.setSourceRGBA(r / 255, g / 255, b / 255, 0.95);
            else
                cr.setSourceRGBA(1, 1, 1, 0.35);
            cr.fill();
        }
        cr.$dispose();
    }

    destroy() {
        this._stopAnim();
        super.destroy();
    }
});

/**
 * Live Cairo area-line and mirrored dual-timeline sparkline for Atoll Stats tab.
 */
export const StatsChart = GObject.registerClass({
    GTypeName: 'AtollStatsChart',
}, class StatsChart extends St.DrawingArea {
    _init(rgb, height = 46, mirrored = false) {
        super._init({
            height,
            x_expand: true,
        });
        this._rgb = rgb;
        this._mirrored = mirrored;
        this._values = [];
        this._secondary = null;
        this._secondaryRgb = [239, 68, 68];
        this._maxVal = 100;
    }

    setData(values, maxVal = 100, secondary = null, secondaryRgb = null) {
        this._values = values;
        this._maxVal = Math.max(1e-3, maxVal);
        this._secondary = secondary;
        if (secondaryRgb)
            this._secondaryRgb = secondaryRgb;
        this.queue_repaint();
    }

    _drawHalfSeries(cr, w, baseY, maxAmp, sign, series, rgb, fillAlpha) {
        if (!series || series.length < 2)
            return;
        const stepX = w / Math.max(1, series.length - 1);

        cr.newPath();
        for (let i = 0; i < series.length; i++) {
            const x = i * stepX;
            const norm = Math.max(0, Math.min(1, series[i] / this._maxVal));
            const y = baseY + sign * norm * maxAmp;
            if (i === 0)
                cr.moveTo(x, y);
            else
                cr.lineTo(x, y);
        }

        const [r, g, b] = rgb;
        cr.setSourceRGBA(r / 255, g / 255, b / 255, 0.96);
        cr.setLineWidth(1.65);
        cr.setLineJoin(Cairo.LineJoin.ROUND);
        cr.strokePreserve();

        cr.lineTo(w, baseY);
        cr.lineTo(0, baseY);
        cr.closePath();

        const grad = new Cairo.LinearGradient(0, baseY + sign * maxAmp, 0, baseY);
        grad.addColorStopRGBA(0, r / 255, g / 255, b / 255, fillAlpha);
        grad.addColorStopRGBA(1, r / 255, g / 255, b / 255, 0.03);
        cr.setSource(grad);
        cr.fill();
    }

    vfunc_repaint() {
        const cr = this.get_context();
        const [w, h] = this.get_surface_size();
        cr.setOperator(Cairo.Operator.CLEAR);
        cr.paint();
        cr.setOperator(Cairo.Operator.OVER);

        if (this._mirrored) {
            const mid = h * 0.5;
            cr.setSourceRGBA(1, 1, 1, 0.09);
            cr.setLineWidth(1);
            cr.moveTo(0, Math.round(mid) + 0.5);
            cr.lineTo(w, Math.round(mid) + 0.5);
            cr.stroke();

            this._drawHalfSeries(cr, w, mid, mid - 3, -1, this._values, this._rgb, 0.28);
            if (this._secondary)
                this._drawHalfSeries(cr, w, mid, mid - 3, 1, this._secondary, this._secondaryRgb, 0.26);
        } else {
            cr.setSourceRGBA(1, 1, 1, 0.05);
            cr.setLineWidth(1);
            for (const frac of [0.33, 0.66]) {
                const y = Math.round(h * frac) + 0.5;
                cr.moveTo(0, y);
                cr.lineTo(w, y);
            }
            cr.stroke();

            this._drawHalfSeries(cr, w, h, h - 4, -1, this._values, this._rgb, 0.30);
        }

        cr.$dispose();
    }
});

/**
 * Loads an artwork URI/file asynchronously into GdkPixbuf and computes a vibrant dominant RGB accent.
 */
export function loadArtworkPixbufAsync(artUrl, cb) {
    if (!artUrl || typeof artUrl !== 'string') {
        cb(null, null);
        return;
    }

    let file = null;
    if (artUrl.startsWith('file://') || artUrl.startsWith('/'))
        file = artUrl.startsWith('file://') ? Gio.File.new_for_uri(artUrl) : Gio.File.new_for_path(artUrl);
    else if (artUrl.startsWith('http://') || artUrl.startsWith('https://'))
        file = Gio.File.new_for_uri(artUrl);

    if (!file) {
        cb(null, null);
        return;
    }

    file.load_bytes_async(null, (_f, res) => {
        try {
            const [bytes] = file.load_bytes_finish(res);
            if (!bytes) {
                cb(null, null);
                return;
            }
            const stream = Gio.MemoryInputStream.new_from_bytes(bytes);
            const pixbuf = GdkPixbuf.Pixbuf.new_from_stream_at_scale(stream, 128, 128, true, null);
            const { primary, secondary } = extractArtworkPalette(pixbuf);
            cb(pixbuf, primary, secondary);
        } catch (_e) {
            cb(null, null, null);
        }
    });
}

function boostVibrantColor(r, g, b) {
    const maxC = Math.max(r, g, b);
    const minC = Math.min(r, g, b);
    const mid = (maxC + minC) * 0.5;
    const satBoost = 1.24;
    const clamp = (v) => Math.max(0, Math.min(255, Math.round(v)));
    let nr = clamp(mid + (r - mid) * satBoost);
    let ng = clamp(mid + (g - mid) * satBoost);
    let nb = clamp(mid + (b - mid) * satBoost);
    const maxOut = Math.max(nr, ng, nb, 1);
    if (maxOut < 140) {
        const lift = 145 / maxOut;
        nr = clamp(nr * lift);
        ng = clamp(ng * lift);
        nb = clamp(nb * lift);
    }
    return [nr, ng, nb];
}

function colorDistSq(a, b) {
    const dr = a[0] - b[0];
    const dg = a[1] - b[1];
    const db = a[2] - b[2];
    return dr * dr + dg * dg + db * db;
}

function extractArtworkPalette(pixbuf) {
    const fallback = [110, 168, 254];
    if (!pixbuf)
        return { primary: fallback, secondary: fallback };
    const small = pixbuf.scale_simple(24, 24, GdkPixbuf.InterpType.BILINEAR);
    if (!small)
        return { primary: fallback, secondary: fallback };

    const pixels = small.get_pixels();
    const w = small.get_width();
    const h = small.get_height();
    const stride = small.get_rowstride();
    const ch = small.get_has_alpha() ? 4 : 3;

    // 10x10x10 quantized color histogram weighted by saturation + area coverage
    const buckets = new Map();
    let avgR = 0;
    let avgG = 0;
    let avgB = 0;
    let avgN = 0;

    for (let y = 0; y < h; y++) {
        for (let x = 0; x < w; x++) {
            const idx = y * stride + x * ch;
            const r = pixels[idx];
            const g = pixels[idx + 1];
            const b = pixels[idx + 2];
            if (ch === 4 && pixels[idx + 3] < 40)
                continue;

            avgR += r;
            avgG += g;
            avgB += b;
            avgN++;

            const maxC = Math.max(r, g, b);
            const minC = Math.min(r, g, b);
            const sat = maxC > 0 ? (maxC - minC) / maxC : 0;
            const lum = (0.2126 * r + 0.7152 * g + 0.0722 * b) / 255;
            if (lum < 0.08 || lum > 0.94 || sat < 0.14)
                continue;

            const weight = (0.25 + sat * 2.4) * (1.15 - Math.abs(lum - 0.50));
            const kr = Math.min(9, r >> 5);
            const kg = Math.min(9, g >> 5);
            const kb = Math.min(9, b >> 5);
            const key = (kr << 8) | (kg << 4) | kb;
            let entry = buckets.get(key);
            if (!entry) {
                entry = { wSum: 0, rSum: 0, gSum: 0, bSum: 0 };
                buckets.set(key, entry);
            }
            entry.wSum += weight;
            entry.rSum += r * weight;
            entry.gSum += g * weight;
            entry.bSum += b * weight;
        }
    }

    if (buckets.size === 0) {
        if (avgN > 0) {
            const c = boostVibrantColor(avgR / avgN, avgG / avgN, avgB / avgN);
            return { primary: c, secondary: c };
        }
        return { primary: fallback, secondary: fallback };
    }

    const sorted = Array.from(buckets.values())
        .sort((a, b) => b.wSum - a.wSum)
        .map((e) => ({
            wSum: e.wSum,
            rgb: boostVibrantColor(e.rSum / e.wSum, e.gSum / e.wSum, e.bSum / e.wSum),
        }));

    const primary = sorted[0].rgb;
    let secondary = primary;
    for (let i = 1; i < sorted.length; i++) {
        if (colorDistSq(primary, sorted[i].rgb) > 3600) {
            secondary = sorted[i].rgb;
            break;
        }
    }
    return { primary, secondary };
}
