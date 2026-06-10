// EEG Processor Module - Muse Headset Connection & Signal Processing
// Handles Web Bluetooth connection, raw EEG data buffering, FFT, and brain state detection
//
// Supports all BLE Muse models: Muse 2016 (MU-02, the first-generation BLE
// headset), Muse 2 and Muse S. They share the same GATT service and EEG
// packet format. The original Muse 2014 (MU-01) uses Bluetooth Classic and
// cannot be reached from the Web Bluetooth API.

const MUSE_SERVICE = 0xfe8d;
const MUSE_GATT_ATTR_STREAM_TOGGLE = '273e0001-4c4d-454d-96be-f03bac821358';
const MUSE_GATT_ATTR_TP9 = '273e0003-4c4d-454d-96be-f03bac821358';
const MUSE_GATT_ATTR_AF7 = '273e0004-4c4d-454d-96be-f03bac821358';
const MUSE_GATT_ATTR_AF8 = '273e0005-4c4d-454d-96be-f03bac821358';
const MUSE_GATT_ATTR_TP10 = '273e0006-4c4d-454d-96be-f03bac821358';
const MUSE_GATT_ATTR_TELEMETRY = '273e000b-4c4d-454d-96be-f03bac821358';

// Preset p21 selects 4-channel EEG without the AUX electrode. The Muse 2016
// boots into a different default preset, so it must be set explicitly before
// resuming the stream (Muse 2/S accept the same command).
const MUSE_PRESET = 'p21';

// Encode a Muse control command: length byte, ASCII payload, trailing '\n'
function encodeCommand(cmd) {
    const encoded = new TextEncoder().encode(`X${cmd}\n`);
    encoded[0] = encoded.length - 1;
    return encoded;
}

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

// Decode a Muse EEG packet (12-bit samples packed into 20 bytes).
// First 2 bytes are the packet index; the remaining 18 bytes hold 12
// unsigned 12-bit samples, two samples per 3 bytes. Identical format on
// Muse 2016, Muse 2 and Muse S.
function decodeEEGSamples(rawData) {
    const packed = rawData.subarray(2);
    const samples = [];
    for (let i = 0; i + 1 < packed.length; i += 3) {
        samples.push((packed[i] << 4) | (packed[i + 1] >> 4));
        if (i + 2 < packed.length) {
            samples.push(((packed[i + 1] & 0xf) << 8) | packed[i + 2]);
        }
    }
    // Convert to microvolts
    return samples.map((n) => (n - 0x800) * 0.48828125);
}

// Decode telemetry packet
function decodeTelemetry(rawData) {
    const view = new DataView(rawData.buffer, rawData.byteOffset);
    return {
        sequenceId: view.getUint16(0, false),
        batteryLevel: view.getUint16(2, false) / 512,
        fuelGaugeVoltage: view.getUint16(4, false) * 2.2,
        temperature: view.getUint16(8, false)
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
        this.deviceName = null;
        this.deviceInfo = null;
        this._controlBuffer = '';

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

            // Filter by service UUID and by name prefix: some first-generation
            // (Muse 2016 / MU-02) firmware does not include the service UUID in
            // its BLE advertisements, so it only shows up via the name filter.
            this.device = await navigator.bluetooth.requestDevice({
                filters: [
                    { services: [MUSE_SERVICE] },
                    { namePrefix: 'Muse' }
                ],
                optionalServices: [MUSE_SERVICE]
            });
            this.deviceName = this.device.name || 'Muse';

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
                    const telemetry = decodeTelemetry(event.target.value);
                    this.batteryLevel = Math.round(telemetry.batteryLevel);
                    this._emit('batteryUpdate', this.batteryLevel);
                });
                await telChar.startNotifications();
            } catch (e) {
                console.warn('Telemetry not available:', e);
            }

            // Control channel: listen for command responses (device info),
            // then run the init sequence. The Muse 2016 will not stream EEG
            // until a preset is selected, so a bare resume is not enough.
            this._controlChar = await this.service.getCharacteristic(MUSE_GATT_ATTR_STREAM_TOGGLE);
            this._controlChar.addEventListener('characteristicvaluechanged', (event) => {
                this._onControlData(event.target.value);
            });
            await this._controlChar.startNotifications();

            await this._sendCommand('h');          // halt any current stream
            await this._sendCommand('v1');         // request firmware/hardware info
            await this._sendCommand(MUSE_PRESET);  // 4-channel EEG, no AUX
            await this._sendCommand('s');          // request status
            await this._sendCommand('d');          // resume data stream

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
            try {
                await this._sendCommand('h'); // halt the stream before dropping the link
            } catch (e) {
                // Device may already be gone
            }
            this.gattServer.disconnect();
        }
        this.connected = false;
        this.streaming = false;
        this._emit('connectionStatus', 'disconnected');
    }

    // Write an ASCII command to the control characteristic
    async _sendCommand(cmd) {
        await this._controlChar.writeValue(encodeCommand(cmd));
    }

    // Control responses arrive as length-prefixed string fragments that
    // assemble into JSON objects (e.g. the 'v1' device info response).
    _onControlData(value) {
        const data = new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
        const len = data[0];
        this._controlBuffer += new TextDecoder().decode(data.subarray(1, 1 + len));

        const end = this._controlBuffer.indexOf('}');
        if (end === -1) return;
        const jsonStr = this._controlBuffer.substring(this._controlBuffer.indexOf('{'), end + 1);
        this._controlBuffer = this._controlBuffer.substring(end + 1);

        try {
            const response = JSON.parse(jsonStr);
            // The version response carries firmware (fw) and hardware (hw) ids
            if (response.fw || response.hw) {
                this.deviceInfo = response;
                this._emit('deviceInfo', {
                    name: this.deviceName,
                    firmware: response.fw,
                    hardware: response.hw
                });
            }
        } catch (e) {
            // Ignore malformed/partial control responses
        }
    }

    // Handle incoming EEG data from a channel
    _onEEGData(channelIndex, rawData) {
        const data = new Uint8Array(rawData.buffer, rawData.byteOffset, rawData.byteLength);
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
        this.deviceName = 'Muse-SIM';
        this._emit('connectionStatus', 'connected');
        this._emit('batteryUpdate', 85);
        this._emit('deviceInfo', { name: 'Muse-SIM', firmware: 'simulated', hardware: 'simulated' });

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
