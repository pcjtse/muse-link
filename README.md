# Muse Neural Link - Brain Control Demo

A browser-based brain-computer interface demo that lets you control webpage navigation using a Muse EEG headset over Bluetooth. Select from 4 configurable tasks and trigger them using brain signals — blinks, jaw clenches, concentration, or attention levels.

No backend required. Runs entirely in the browser using the Web Bluetooth API.

## Quick Start

1. Serve the files over HTTP (required for ES modules):

```bash
python3 -m http.server 8080
```

2. Open `http://localhost:8080` in Chrome or Edge (Web Bluetooth is not supported in Firefox/Safari).

3. To test without a Muse headset, check **Simulation Mode**, click **Connect Muse**, then **Start Session**.

## Hardware Requirements

- **Muse 2** or **Muse S** EEG headset (Bluetooth Low Energy)
- A browser that supports the [Web Bluetooth API](https://caniuse.com/web-bluetooth) (Chrome 56+, Edge 79+, Opera 43+)

## Features

### EEG Connection & Visualization

- Connects to Muse headsets via Web Bluetooth
- Streams 4 EEG channels (TP9, AF7, AF8, TP10) at 256 Hz
- Real-time waveform display and frequency band power bars (Delta, Theta, Alpha, Beta, Gamma)
- Battery level and signal quality monitoring

### Control Modes

| Mode | How it works |
|------|-------------|
| **Blink Control** | Single blink cycles to the next task. Double blink selects it. |
| **Concentration Control** | Sustained mental focus fills a progress ring and triggers the highlighted task. |
| **Jaw Clench Control** | One clench advances, two clenches in quick succession selects. |
| **Attention Level** | Your attention intensity maps to one of the 4 task quadrants. Sustained attention triggers it. |

### Configurable Tasks

Choose any 4 from the dropdown menus:

- Navigate Forward / Back
- Scroll Up / Down
- Select / Enter
- Open Link
- Play / Pause Media
- Zoom In / Out
- Refresh Page
- Switch Tab Left / Right

### Simulation Mode

Test the full experience without hardware. Toggle **Simulation Mode** before connecting to generate synthetic EEG data, then use keyboard shortcuts during an active session:

| Key | Action |
|-----|--------|
| `B` | Simulate blink |
| `J` | Simulate jaw clench |
| `C` | Simulate concentration burst |
| `1`-`4` | Highlight task 1-4 |
| `Space` | Execute the currently highlighted task |

## Project Structure

```
cheap-neural-link/
  index.html          Main page
  style.css           Dark cyberpunk theme
  eeg-processor.js    Muse connection, FFT, signal detection
  app.js              Task management, control modes, UI wiring
```

## How It Works

1. **Connection** — The app uses the Web Bluetooth API to pair with a Muse headset and subscribe to its GATT characteristics for EEG data.

2. **Signal Processing** — Raw 12-bit EEG samples are decoded, buffered in a circular buffer (1 second window), and analyzed with a Cooley-Tukey FFT. A Hanning window is applied before the transform to reduce spectral leakage.

3. **Feature Extraction** — Band powers are computed by summing FFT bins within each frequency range. Blinks are detected as sharp voltage spikes on frontal channels (AF7/AF8). Jaw clenches are detected as sustained high-amplitude EMG artifacts across all channels. Concentration is derived from the beta/alpha power ratio.

4. **Control Logic** — Detected events and concentration levels are fed into the active control mode, which manages task cycling, selection thresholds, and cooldowns. Selected tasks trigger their associated browser actions.

## Browser Compatibility

| Browser | Status |
|---------|--------|
| Chrome 56+ | Supported |
| Edge 79+ | Supported |
| Opera 43+ | Supported |
| Firefox | Not supported (no Web Bluetooth) |
| Safari | Not supported (no Web Bluetooth) |

## License

MIT
