import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import GTop from 'gi://GTop';

const HISTORY_LEN = 36;
const FLAG_LOOPBACK = 1 << 4;
const CPU_HWMON_NAMES = new Set(['coretemp', 'k10temp', 'zenpower']);

function readSysfsText(path) {
    try {
        const [ok, bytes] = GLib.file_get_contents(path);
        if (!ok)
            return null;
        return new TextDecoder('utf-8').decode(bytes).trim();
    } catch (_e) {
        return null;
    }
}

function readTempMillideg(path) {
    const raw = readSysfsText(path);
    if (raw === null)
        return null;
    const val = Number(raw);
    if (!Number.isFinite(val))
        return null;
    const c = Math.round(val / 1000);
    return c > -40 && c < 150 ? c : null;
}

export class SystemStatsMonitor {
    constructor(onSample) {
        GTop.glibtop_init();
        this._onSample = onSample;
        this._timerId = 0;
        this._destroyed = false;
        this._gpuBusy = false;
        this._cancellable = new Gio.Cancellable();
        this._hasNvidiaSmi = Boolean(GLib.find_program_in_path('nvidia-smi'));

        this._cpuTempPath = this._findCpuTempPath();
        this._sysfsGpu = this._hasNvidiaSmi ? null : this._findSysfsGpuPaths();

        this.cpuHistory = new Array(HISTORY_LEN).fill(0);
        this.ramHistory = new Array(HISTORY_LEN).fill(0);
        this.gpuHistory = new Array(HISTORY_LEN).fill(0);
        this.netDownHistory = new Array(HISTORY_LEN).fill(0);
        this.netUpHistory = new Array(HISTORY_LEN).fill(0);
        this.diskReadHistory = new Array(HISTORY_LEN).fill(0);
        this.diskWriteHistory = new Array(HISTORY_LEN).fill(0);

        this.cpuPct = 0;
        this.cpuTemp = null;
        this.ramUsedGb = 0;
        this.ramTotalGb = 0;
        this.ramPct = 0;
        this.gpuPct = null;
        this.gpuTemp = null;
        this.netDownMBs = 0;
        this.netUpMBs = 0;
        this.diskReadMBs = 0;
        this.diskWriteMBs = 0;

        this._lastCpuTotal = 0;
        this._lastCpuIdle = 0;
        this._lastNetIn = 0;
        this._lastNetOut = 0;
        this._lastNetUs = 0;
        this._lastDiskRead = 0;
        this._lastDiskWrite = 0;
        this._lastDiskUs = 0;
    }

    _findCpuTempPath() {
        try {
            const root = '/sys/class/hwmon';
            const dir = GLib.Dir.open(root, 0);
            let entry;
            let found = null;
            while ((entry = dir.read_name()) !== null) {
                const hwDir = `${root}/${entry}`;
                const name = (readSysfsText(`${hwDir}/name`) || '').toLowerCase();
                if (!CPU_HWMON_NAMES.has(name))
                    continue;
                for (const input of ['temp1_input', 'temp2_input']) {
                    const p = `${hwDir}/${input}`;
                    if (GLib.file_test(p, GLib.FileTest.EXISTS)) {
                        found = p;
                        break;
                    }
                }
                if (found)
                    break;
            }
            dir.close();
            return found;
        } catch (_e) {
            return null;
        }
    }

    _findSysfsGpuPaths() {
        try {
            const drmRoot = '/sys/class/drm';
            const dir = GLib.Dir.open(drmRoot, 0);
            let entry;
            let result = null;
            while ((entry = dir.read_name()) !== null) {
                if (!/^card\d+$/.test(entry))
                    continue;
                const devDir = `${drmRoot}/${entry}/device`;
                const busyCandidate = `${devDir}/gpu_busy_percent`;
                const busyPath = GLib.file_test(busyCandidate, GLib.FileTest.EXISTS) ? busyCandidate : null;

                let tempPath = null;
                const hwmonRoot = `${devDir}/hwmon`;
                if (GLib.file_test(hwmonRoot, GLib.FileTest.IS_DIR)) {
                    try {
                        const hDir = GLib.Dir.open(hwmonRoot, 0);
                        let hEntry;
                        while ((hEntry = hDir.read_name()) !== null) {
                            const tCand = `${hwmonRoot}/${hEntry}/temp1_input`;
                            if (GLib.file_test(tCand, GLib.FileTest.EXISTS)) {
                                tempPath = tCand;
                                break;
                            }
                        }
                        hDir.close();
                    } catch (_e) {}
                }

                if (busyPath || tempPath) {
                    result = { busyPath, tempPath };
                    break;
                }
            }
            dir.close();
            return result;
        } catch (_e) {
            return null;
        }
    }

    start() {
        if (this._timerId || this._destroyed)
            return;
        this._sample();
        this._timerId = GLib.timeout_add_seconds(GLib.PRIORITY_DEFAULT_IDLE, 1, () => {
            if (this._destroyed) {
                this._timerId = 0;
                return GLib.SOURCE_REMOVE;
            }
            this._sample();
            return GLib.SOURCE_CONTINUE;
        });
    }

    stop() {
        if (this._timerId) {
            GLib.source_remove(this._timerId);
            this._timerId = 0;
        }
    }

    _push(arr, val) {
        arr.push(val);
        if (arr.length > HISTORY_LEN)
            arr.shift();
    }

    _sample() {
        // CPU usage & temperature
        const cpu = new GTop.glibtop_cpu();
        GTop.glibtop_get_cpu(cpu);
        const dTotal = cpu.total - this._lastCpuTotal;
        const dIdle = (cpu.idle + cpu.iowait) - this._lastCpuIdle;
        if (this._lastCpuTotal > 0 && dTotal > 0)
            this.cpuPct = Math.max(0, Math.min(100, ((dTotal - dIdle) / dTotal) * 100));
        this._lastCpuTotal = cpu.total;
        this._lastCpuIdle = cpu.idle + cpu.iowait;
        this._push(this.cpuHistory, this.cpuPct);

        if (this._cpuTempPath)
            this.cpuTemp = readTempMillideg(this._cpuTempPath);

        // RAM
        const mem = new GTop.glibtop_mem();
        GTop.glibtop_get_mem(mem);
        const total = Math.max(1, mem.total);
        const used = Math.max(0, mem.user);
        this.ramTotalGb = total / (1024 ** 3);
        this.ramUsedGb = used / (1024 ** 3);
        this.ramPct = Math.max(0, Math.min(100, (used / total) * 100));
        this._push(this.ramHistory, this.ramPct);

        // Network
        const netlist = new GTop.glibtop_netlist();
        const ifaces = GTop.glibtop_get_netlist(netlist);
        let bytesIn = 0;
        let bytesOut = 0;
        for (const ifname of ifaces) {
            const nl = new GTop.glibtop_netload();
            GTop.glibtop_get_netload(nl, ifname);
            if (nl.if_flags & FLAG_LOOPBACK)
                continue;
            bytesIn += nl.bytes_in;
            bytesOut += nl.bytes_out;
        }
        const nowUs = GLib.get_monotonic_time();
        if (this._lastNetUs > 0) {
            const dt = Math.max(0.1, (nowUs - this._lastNetUs) / GLib.USEC_PER_SEC);
            this.netDownMBs = bytesIn >= this._lastNetIn ? (bytesIn - this._lastNetIn) / dt / (1024 * 1024) : 0;
            this.netUpMBs = bytesOut >= this._lastNetOut ? (bytesOut - this._lastNetOut) / dt / (1024 * 1024) : 0;
        }
        this._lastNetIn = bytesIn;
        this._lastNetOut = bytesOut;
        this._lastNetUs = nowUs;
        this._push(this.netDownHistory, this.netDownMBs);
        this._push(this.netUpHistory, this.netUpMBs);

        // Disk (512-byte sectors)
        this._sampleDisk(nowUs);

        // GPU (NVIDIA nvidia-smi -> sysfs AMD/Intel fallback)
        if (this._hasNvidiaSmi)
            this._sampleNvidiaAsync();
        else if (this._sysfsGpu)
            this._sampleSysfsGpu();

        this._onSample();
    }

    _sampleDisk(nowUs) {
        try {
            const [ok, bytes] = GLib.file_get_contents('/proc/diskstats');
            if (!ok)
                return;
            const text = new TextDecoder().decode(bytes);
            let readSec = 0;
            let writeSec = 0;
            for (const line of text.split('\n')) {
                const cols = line.trim().split(/\s+/);
                if (cols.length < 10)
                    continue;
                const dev = cols[2];
                if (/^(nvme\d+n\d+|sd[a-z]+|vd[a-z]+)$/.test(dev)) {
                    readSec += Number(cols[5]) || 0;
                    writeSec += Number(cols[9]) || 0;
                }
            }
            if (this._lastDiskUs > 0) {
                const dt = Math.max(0.1, (nowUs - this._lastDiskUs) / GLib.USEC_PER_SEC);
                this.diskReadMBs = readSec >= this._lastDiskRead ? ((readSec - this._lastDiskRead) * 512) / dt / (1024 * 1024) : 0;
                this.diskWriteMBs = writeSec >= this._lastDiskWrite ? ((writeSec - this._lastDiskWrite) * 512) / dt / (1024 * 1024) : 0;
            }
            this._lastDiskRead = readSec;
            this._lastDiskWrite = writeSec;
            this._lastDiskUs = nowUs;
            this._push(this.diskReadHistory, this.diskReadMBs);
            this._push(this.diskWriteHistory, this.diskWriteMBs);
        } catch (_e) {}
    }

    _sampleSysfsGpu() {
        if (this._sysfsGpu.busyPath) {
            const raw = readSysfsText(this._sysfsGpu.busyPath);
            if (raw !== null) {
                const val = Number(raw);
                if (Number.isFinite(val)) {
                    this.gpuPct = Math.max(0, Math.min(100, val));
                    this._push(this.gpuHistory, this.gpuPct);
                }
            }
        }
        if (this._sysfsGpu.tempPath)
            this.gpuTemp = readTempMillideg(this._sysfsGpu.tempPath);
    }

    _sampleNvidiaAsync() {
        if (!this._hasNvidiaSmi || this._gpuBusy || this._destroyed || !this._cancellable)
            return;
        this._gpuBusy = true;
        try {
            const proc = Gio.Subprocess.new(
                [
                    'nvidia-smi',
                    '--query-gpu=utilization.gpu,temperature.gpu',
                    '--format=csv,noheader,nounits',
                ],
                Gio.SubprocessFlags.STDOUT_PIPE | Gio.SubprocessFlags.STDERR_SILENCE
            );
            proc.communicate_utf8_async(null, this._cancellable, (p, res) => {
                this._gpuBusy = false;
                if (this._destroyed)
                    return;
                try {
                    const [ok, stdout] = p.communicate_utf8_finish(res);
                    if (ok && stdout) {
                        const parts = stdout.trim().split('\n')[0].split(',').map(s => Number(s.trim()));
                        if (parts.length >= 2 && Number.isFinite(parts[0])) {
                            this.gpuPct = Math.max(0, Math.min(100, parts[0]));
                            this.gpuTemp = Number.isFinite(parts[1]) ? Math.round(parts[1]) : null;
                            this._push(this.gpuHistory, this.gpuPct);
                            this._onSample();
                        }
                    }
                } catch (_e) {}
            });
        } catch (_e) {
            this._gpuBusy = false;
        }
    }

    destroy() {
        this._destroyed = true;
        this.stop();
        if (this._cancellable) {
            this._cancellable.cancel();
            this._cancellable = null;
        }
        this._onSample = null;
    }
}
