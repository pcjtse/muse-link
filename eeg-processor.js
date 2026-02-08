// EEG Processor Module - Muse Headset Connection & Signal Processing
// Handles Web Bluetooth connection, raw EEG data buffering, FFT, and brain state detection

const MUSE_SERVICE = 0xfe8d;
const MUSE_GATT_ATTR_STREAM_TOGGLE = '273e0001-4c4d-454d-96be-f03bac821358';
const MUSE_GATT_ATTR_TP9 = '273e0003-4c4d-454d-96be-f03bac821358';
const MUSE_GATT_ATTR_AF7 = '273e0004-4c4d-454d-96be-f03bac821358';
const MUSE_GATT_ATTR_AF8 = '273e0005-4c4d-454d-96be-f03bac821358';
const MUSE_GATT_ATTR_TP10 = '273e0006-4c4d-454d-96be-f03bac821358';
const MUSE_GATT_ATTR_TELEMETRY = '273e000b-4c4d-454d-96be-f03bac821358';

const CHANNEL_NAMES = ['TP9', 'AF7', 'AF8', 'TP10'];
const SAMPLE_RATE = 256;
const FFT_SIZE = 256;
const BUFFER_SIZE = 256; // 1 second of data

// Frequency band definitions (Hz)
const BANDS = {
    delta: { min: 1, max: 4, label: 'Delta', color: '#8b5cf6' },
    theta: { min: 4, max: 8, label: 'Theta', color: '#06b6d4' },
    alpha: { min: 8, max: 13, label: 'Alpha', color: '#10b981' },
    beta: { min: 13, max: 30, label: 'Beta', color: '#f59e0b' },
    gamma: { min: 30, max: 50, label: 'Gamma', color: '#ef4444' }
};

// Decode a Muse EEG packet (12-bit samples packed into 20 bytes)
function decodeEEGSamples(rawData) {
    const samples = [];
    const view = new DataView(rawData.buffer, rawData.byteOffset);
    // First 2 bytes are the packet index
    // Remaining 18 bytes contain 12 twelve-bit samples
    for (let i = 0; i < 12; i++) {
        const bitOffset = 16 + i * 12;
        const byteIndex = Math.floor(bitOffset / 8);
        const bitIndex = bitOffset % 8;
        let value;
        if (bitIndex <= 4) {
            value = (view.getUint16(byteIndex, false) >> (4 - bitIndex)) & 0xFFF;
        } else {
            // Spans 3 bytes
            const b0 = rawData[byteIndex];
            const b1 = rawData[byteIndex + 1];
            const b2 = byteIndex + 2 < rawData.length ? rawData[byteIndex + 2] : 0;
            const combined = (b0 << 16) | (b1 << 8) | b2;
            value = (combined >> (12 - bitIndex)) & 0xFFF;
        }
        // Convert to microvolts (approximate)
        samples.push((value - 2048) * 0.48828125);
    }
    return samples;
}

// Decode telemetry packet
function decodeTelemetry(rawData) {
    const view = new DataView(rawData.buffer, rawData.byteOffset);
    return {
        sequenceId: view.getUint16(0, false),
        batteryLevel: view.getUint16(2, false) / 512,
        fuelGauge: view.getFloat32(4, false),
        adc: view.getUint16(8, false),
        temperature: view.getUint16(10, false)
    };
}

// Simple FFT implementation (Cooley-Tukey radix-2)
function fft(re, im) {
    const n = re.length;
    if (n <= 1) return;

    // Bit-reversal permutation
    for (let i = 1, j = 0; i < n; i++) {
        let bit = n >> 1;
        for (; j & bit; bit >>= 1) {
            j ^= bit;
        }
        j ^= bit;
        if (i < j) {
            [re[i], re[j]] = [re[j], re[i]];
            [im[i], im[j]] = [im[j], im[i]];
        }
    }

    // FFT butterfly
    for (let len = 2; len <= n; len *= 2) {
        const halfLen = len / 2;
        const angle = -2 * Math.PI / len;
        const wRe = Math.cos(angle);
        const wIm = Math.sin(angle);
        for (let i = 0; i < n; i += len) {
            let curRe = 1, curIm = 0;
            for (let j = 0; j < halfLen; j++) {
                const tRe = curRe * re[i + j + halfLen] - curIm * im[i + j + halfLen];
                const tIm = curRe * im[i + j + halfLen] + curIm * re[i + j + halfLen];
                re[i + j + halfLen] = re[i + j] - tRe;
                im[i + j + halfLen] = im[i + j] - tIm;
                re[i + j] += tRe;
                im[i + j] += tIm;
                const newCurRe = curRe * wRe - curIm * wIm;
                curIm = curRe * wIm + curIm * wRe;
                curRe = newCurRe;
            }
        }
    }
}

// Apply Hanning window
function hanningWindow(data) {
    const n = data.length;
    const windowed = new Float64Array(n);
    for (let i = 0; i < n; i++) {
        windowed[i] = data[i] * 0.5 * (1 - Math.cos(2 * Math.PI * i / (n - 1)));
    }
    return windowed;
}

// Compute power spectrum from FFT
function computePowerSpectrum(samples) {
    const n = FFT_SIZE;
    const windowed = hanningWindow(samples.slice(-n));
    const re = new Float64Array(n);
    const im = new Float64Array(n);
    for (let i = 0; i < n; i++) {
        re[i] = windowed[i];
    }
    fft(re, im);
    const power = new Float64Array(n / 2);
    for (let i = 0; i < n / 2; i++) {
        power[i] = (re[i] * re[i] + im[i] * im[i]) / n;
    }
    return power;
}

// Extract band power from power spectrum
function getBandPower(powerSpectrum, minFreq, maxFreq) {
    const freqResolution = SAMPLE_RATE / FFT_SIZE;
    const minBin = Math.floor(minFreq / freqResolution);
    const maxBin = Math.ceil(maxFreq / freqResolution);
    let totalPower = 0;
    for (let i = minBin; i <= maxBin && i < powerSpectrum.length; i++) {
        totalPower += powerSpectrum[i];
    }
    return totalPower;
}


export class EEGProcessor extends EventTarget {
    constructor() {
        super();
        this.device = null;
        this.gattServer = null;
        this.service = null;
        this.connected = false;
        this.streaming = false;
        this.batteryLevel = 0;

        // Per-channel circular buffers
        this.buffers = CHANNEL_NAMES.map(() => new Float64Array(BUFFER_SIZE));
        this.bufferIndex = 0;
        this.sampleCount = 0;

        // Band powers (averaged across channels)
        this.bandPowers = { delta: 0, theta: 0, alpha: 0, beta: 0, gamma: 0 };

        // Detection state
        this.baseline = null;
        this.calibrating = false;

        // Blink detection
        this._lastBlinkTime = 0;
        this._blinkCooldown = 300; // ms
        this._blinkThreshold = 150; // µV threshold for frontal channels

        // Jaw clench detection
        this._lastClenchTime = 0;
        this._clenchCooldown = 500; // ms
        this._clenchThreshold = 200; // µV threshold
        this._clenchSustainedCount = 0;

        // Concentration tracking
        this.concentrationLevel = 0;
        this._concentrationSmoothing = 0.1;

        // Signal quality
        this.signalQuality = [0, 0, 0, 0]; // per channel, 0-1

        // Simulation
        this.simulationMode = false;
        this._simInterval = null;
    }

    // Connect to Muse headset via Web Bluetooth
    async connect() {
        if (this.simulationMode) {
            this._startSimulation();
            return;
        }

        try {
            this._emit('connectionStatus', 'connecting');

            this.device = await navigator.bluetooth.requestDevice({
                filters: [{ services: [MUSE_SERVICE] }],
                optionalServices: [MUSE_SERVICE]
            });

            this.device.addEventListener('gattserverdisconnected', () => {
                this.connected = false;
                this.streaming = false;
                this._emit('connectionStatus', 'disconnected');
            });

            this.gattServer = await this.device.gatt.connect();
            this.service = await this.gattServer.getPrimaryService(MUSE_SERVICE);

            // Subscribe to EEG channels
            const channelUUIDs = [
                MUSE_GATT_ATTR_TP9,
                MUSE_GATT_ATTR_AF7,
                MUSE_GATT_ATTR_AF8,
                MUSE_GATT_ATTR_TP10
            ];

            for (let i = 0; i < channelUUIDs.length; i++) {
                const char = await this.service.getCharacteristic(channelUUIDs[i]);
                char.addEventListener('characteristicvaluechanged', (event) => {
                    this._onEEGData(i, event.target.value);
                });
                await char.startNotifications();
            }

            // Subscribe to telemetry
            try {
                const telChar = await this.service.getCharacteristic(MUSE_GATT_ATTR_TELEMETRY);
                telChar.addEventListener('characteristicvaluechanged', (event) => {
                    const telemetry = decodeTelemetry(new Uint8Array(event.target.value.buffer));
                    this.batteryLevel = Math.round(telemetry.batteryLevel);
                    this._emit('batteryUpdate', this.batteryLevel);
                });
                await telChar.startNotifications();
            } catch (e) {
                console.warn('Telemetry not available:', e);
            }

            // Start streaming by sending command
            const controlChar = await this.service.getCharacteristic(MUSE_GATT_ATTR_STREAM_TOGGLE);
            // Send "start" command: 0x02 0x64 0x0a (resume)
            await controlChar.writeValue(new Uint8Array([0x02, 0x64, 0x0a]));

            this.connected = true;
            this.streaming = true;
            this._emit('connectionStatus', 'connected');

        } catch (error) {
            console.error('Connection failed:', error);
            this._emit('connectionStatus', 'error');
            throw error;
        }
    }

    // Disconnect from Muse headset
    async disconnect() {
        if (this.simulationMode) {
            this._stopSimulation();
            return;
        }
        if (this.gattServer && this.gattServer.connected) {
            this.gattServer.disconnect();
        }
        this.connected = false;
        this.streaming = false;
        this._emit('connectionStatus', 'disconnected');
    }

    // Handle incoming EEG data from a channel
    _onEEGData(channelIndex, rawData) {
        const data = new Uint8Array(rawData.buffer);
        const samples = decodeEEGSamples(data);

        // Add samples to circular buffer
        for (const sample of samples) {
            this.buffers[channelIndex][this.bufferIndex % BUFFER_SIZE] = sample;
            if (channelIndex === 0) {
                this.bufferIndex++;
                this.sampleCount++;
            }
        }

        // Update signal quality based on amplitude variance
        const recent = samples.slice(-12);
        const mean = recent.reduce((a, b) => a + b, 0) / recent.length;
        const variance = recent.reduce((a, b) => a + (b - mean) ** 2, 0) / recent.length;
        // Good signal: moderate variance (not flat, not railing)
        const quality = variance > 10 && variance < 50000 ? Math.min(1, variance / 5000) : 0;
        this.signalQuality[channelIndex] = 0.9 * this.signalQuality[channelIndex] + 0.1 * quality;

        // Process when we have enough data
        if (this.sampleCount >= FFT_SIZE && this.sampleCount % 12 === 0) {
            this._processSignals();
        }

        // Emit raw data for visualization
        this._emit('eegData', {
            channel: channelIndex,
            channelName: CHANNEL_NAMES[channelIndex],
            samples
        });
    }

    // Process signals: compute band powers and detect events
    _processSignals() {
        // Compute power spectrum for each channel and average
        const bandPowerSum = { delta: 0, theta: 0, alpha: 0, beta: 0, gamma: 0 };

        for (let ch = 0; ch < 4; ch++) {
            // Reconstruct ordered buffer
            const ordered = new Float64Array(BUFFER_SIZE);
            for (let i = 0; i < BUFFER_SIZE; i++) {
                ordered[i] = this.buffers[ch][(this.bufferIndex + i) % BUFFER_SIZE];
            }
            const powerSpectrum = computePowerSpectrum(ordered);
            for (const [band, range] of Object.entries(BANDS)) {
                bandPowerSum[band] += getBandPower(powerSpectrum, range.min, range.max);
            }
        }

        // Average across channels
        for (const band of Object.keys(BANDS)) {
            this.bandPowers[band] = bandPowerSum[band] / 4;
        }

        // Normalize band powers for display (log scale)
        const normalizedBands = {};
        const totalPower = Object.values(this.bandPowers).reduce((a, b) => a + b, 0.001);
        for (const [band, power] of Object.entries(this.bandPowers)) {
            normalizedBands[band] = Math.min(1, Math.log1p(power / totalPower * 10) / 3);
        }

        this._emit('bandPowers', normalizedBands);

        // Concentration: beta / (alpha + theta) ratio
        const rawConcentration = this.bandPowers.beta / (this.bandPowers.alpha + this.bandPowers.theta + 0.001);
        this.concentrationLevel = this.concentrationLevel * (1 - this._concentrationSmoothing)
            + Math.min(1, rawConcentration / 2) * this._concentrationSmoothing;

        this._emit('concentrationChange', this.concentrationLevel);

        // Detect blinks (frontal channels AF7, AF8)
        this._detectBlink();

        // Detect jaw clench (all channels, high amplitude)
        this._detectJawClench();
    }

    // Blink detection using amplitude threshold on frontal channels
    _detectBlink() {
        const now = Date.now();
        if (now - this._lastBlinkTime < this._blinkCooldown) return;

        // Check frontal channels (AF7=1, AF8=2) for sharp spikes
        for (const ch of [1, 2]) {
            const buf = this.buffers[ch];
            const idx = (this.bufferIndex - 1 + BUFFER_SIZE) % BUFFER_SIZE;
            const current = Math.abs(buf[idx]);
            const prev = Math.abs(buf[(idx - 3 + BUFFER_SIZE) % BUFFER_SIZE]);

            if (current > this._blinkThreshold && current > prev * 2) {
                this._lastBlinkTime = now;
                this._emit('blink', { timestamp: now, amplitude: current });
                return;
            }
        }
    }

    // Jaw clench detection using high-amplitude EMG across all channels
    _detectJawClench() {
        const now = Date.now();
        if (now - this._lastClenchTime < this._clenchCooldown) return;

        let highAmplitudeCount = 0;
        for (let ch = 0; ch < 4; ch++) {
            const idx = (this.bufferIndex - 1 + BUFFER_SIZE) % BUFFER_SIZE;
            if (Math.abs(this.buffers[ch][idx]) > this._clenchThreshold) {
                highAmplitudeCount++;
            }
        }

        // Jaw clench produces EMG artifact across all channels
        if (highAmplitudeCount >= 3) {
            this._clenchSustainedCount++;
            if (this._clenchSustainedCount >= 3) {
                this._lastClenchTime = now;
                this._clenchSustainedCount = 0;
                this._emit('jawClench', { timestamp: now, sustained: true });
            }
        } else {
            this._clenchSustainedCount = 0;
        }
    }

    // Calibrate baseline (call during a rest period)
    async calibrate(durationMs = 5000) {
        return new Promise((resolve) => {
            this.calibrating = true;
            this._emit('calibrationStart', null);

            const baselinePowers = { delta: 0, theta: 0, alpha: 0, beta: 0, gamma: 0 };
            let count = 0;

            const handler = (e) => {
                const powers = e.detail;
                for (const band of Object.keys(BANDS)) {
                    baselinePowers[band] += powers[band] || 0;
                }
                count++;
            };

            this.addEventListener('bandPowers', handler);

            setTimeout(() => {
                this.removeEventListener('bandPowers', handler);
                if (count > 0) {
                    for (const band of Object.keys(BANDS)) {
                        baselinePowers[band] /= count;
                    }
                }
                this.baseline = baselinePowers;
                this.calibrating = false;
                this._emit('calibrationEnd', this.baseline);
                resolve(this.baseline);
            }, durationMs);
        });
    }

    // Simulation mode for testing without hardware
    _startSimulation() {
        this.connected = true;
        this.streaming = true;
        this.batteryLevel = 85;
        this._emit('connectionStatus', 'connected');
        this._emit('batteryUpdate', 85);

        let phase = 0;
        this._simInterval = setInterval(() => {
            phase += 0.05;
            for (let ch = 0; ch < 4; ch++) {
                const samples = [];
                for (let i = 0; i < 12; i++) {
                    // Simulate mixed frequency signal
                    const t = (this.sampleCount + i) / SAMPLE_RATE;
                    const delta = 20 * Math.sin(2 * Math.PI * 2 * t);
                    const theta = 15 * Math.sin(2 * Math.PI * 6 * t);
                    const alpha = 25 * Math.sin(2 * Math.PI * 10 * t + ch);
                    const beta = 10 * Math.sin(2 * Math.PI * 20 * t);
                    const noise = (Math.random() - 0.5) * 10;
                    samples.push(delta + theta + alpha + beta + noise);
                }

                // Add samples to buffer
                for (const sample of samples) {
                    this.buffers[ch][this.bufferIndex % BUFFER_SIZE] = sample;
                    if (ch === 0) {
                        this.bufferIndex++;
                        this.sampleCount++;
                    }
                }

                // Signal quality for simulation
                this.signalQuality[ch] = 0.7 + Math.random() * 0.3;

                this._emit('eegData', {
                    channel: ch,
                    channelName: CHANNEL_NAMES[ch],
                    samples
                });
            }

            if (this.sampleCount >= FFT_SIZE) {
                this._processSignals();
            }
        }, 1000 / (SAMPLE_RATE / 12)); // ~47ms per packet (12 samples at 256Hz)
    }

    _stopSimulation() {
        if (this._simInterval) {
            clearInterval(this._simInterval);
            this._simInterval = null;
        }
        this.connected = false;
        this.streaming = false;
        this._emit('connectionStatus', 'disconnected');
    }

    // Simulate a blink event (for testing via keyboard)
    simulateBlink() {
        // Inject spike into frontal channels
        const idx = this.bufferIndex % BUFFER_SIZE;
        this.buffers[1][idx] = 300; // AF7
        this.buffers[2][idx] = 300; // AF8
        this._lastBlinkTime = 0; // Reset cooldown
        this._emit('blink', { timestamp: Date.now(), amplitude: 300, simulated: true });
    }

    // Simulate a jaw clench (for testing via keyboard)
    simulateJawClench() {
        this._emit('jawClench', { timestamp: Date.now(), sustained: true, simulated: true });
    }

    // Simulate concentration burst
    simulateConcentration() {
        this.concentrationLevel = Math.min(1, this.concentrationLevel + 0.3);
        this._emit('concentrationChange', this.concentrationLevel);
    }

    // Helper to emit custom events
    _emit(type, detail) {
        this.dispatchEvent(new CustomEvent(type, { detail }));
    }

    // Get current raw buffer for a channel (for visualization)
    getChannelData(channelIndex) {
        const ordered = new Float64Array(BUFFER_SIZE);
        for (let i = 0; i < BUFFER_SIZE; i++) {
            ordered[i] = this.buffers[channelIndex][(this.bufferIndex + i) % BUFFER_SIZE];
        }
        return ordered;
    }
}

export { CHANNEL_NAMES, BANDS, SAMPLE_RATE, BUFFER_SIZE };
