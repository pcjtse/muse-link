// Main Application Logic - Neural Link Brain Control Demo
// Ties together the UI, EEG processor, and task control system

import { EEGProcessor, CHANNEL_NAMES, BANDS, BUFFER_SIZE } from './eeg-processor.js';

// Task definitions with icons and actions
const TASK_DEFINITIONS = {
    'navigate-forward': { label: 'Navigate Forward', icon: '\u27A1\uFE0F', action: () => window.history.forward() },
    'navigate-back':    { label: 'Navigate Back',    icon: '\u2B05\uFE0F', action: () => window.history.back() },
    'scroll-up':        { label: 'Scroll Up',        icon: '\u2B06\uFE0F', action: () => window.scrollBy({ top: -200, behavior: 'smooth' }) },
    'scroll-down':      { label: 'Scroll Down',      icon: '\u2B07\uFE0F', action: () => window.scrollBy({ top: 200, behavior: 'smooth' }) },
    'select':           { label: 'Select / Enter',   icon: '\u2705',       action: () => document.activeElement?.click() },
    'open-link':        { label: 'Open Link',         icon: '\uD83D\uDD17', action: () => { const a = document.querySelector('a:hover'); if (a) window.open(a.href); } },
    'play-pause':       { label: 'Play / Pause',      icon: '\u23EF\uFE0F', action: () => { const v = document.querySelector('video,audio'); if (v) v.paused ? v.play() : v.pause(); } },
    'zoom-in':          { label: 'Zoom In',            icon: '\uD83D\uDD0D', action: () => document.body.style.zoom = (parseFloat(document.body.style.zoom || 1) + 0.1).toString() },
    'zoom-out':         { label: 'Zoom Out',           icon: '\uD83D\uDD0E', action: () => document.body.style.zoom = (parseFloat(document.body.style.zoom || 1) - 0.1).toString() },
    'refresh':          { label: 'Refresh Page',       icon: '\uD83D\uDD04', action: () => logAction('Refresh triggered (demo mode)') },
    'switch-tab-left':  { label: 'Tab Left',           icon: '\u25C0\uFE0F', action: () => logAction('Switch tab left (demo)') },
    'switch-tab-right': { label: 'Tab Right',          icon: '\u25B6\uFE0F', action: () => logAction('Switch tab right (demo)') }
};

// DOM Elements
const connectBtn = document.getElementById('connectBtn');
const connectionStatus = document.getElementById('connectionStatus');
const batteryLevel = document.getElementById('batteryLevel');
const deviceName = document.getElementById('deviceName');
const eegCanvas = document.getElementById('eegCanvas');
const bandBars = document.getElementById('bandBars');
const controlMode = document.getElementById('controlMode');
const startBtn = document.getElementById('startBtn');
const stopBtn = document.getElementById('stopBtn');
const simulationMode = document.getElementById('simulationMode');
const taskGrid = document.getElementById('taskGrid');
const signalQuality = document.getElementById('signalQuality');
const currentState = document.getElementById('currentState');
const actionLog = document.getElementById('actionLog');
const taskSelects = [
    document.getElementById('task1Select'),
    document.getElementById('task2Select'),
    document.getElementById('task3Select'),
    document.getElementById('task4Select')
];

// State
const eeg = new EEGProcessor();
let sessionActive = false;
let currentTaskIndex = 0;       // Currently highlighted task
let isCalibrated = false;
let animationFrameId = null;
let lastActionTime = 0;
const ACTION_COOLDOWN = 800;    // ms between task executions

// Canvas context
const ctx = eegCanvas.getContext('2d');

// ========== INITIALIZATION ==========

function init() {
    setupEventListeners();
    setupEEGListeners();
    updateTaskPanels();
    resizeCanvas();
    window.addEventListener('resize', resizeCanvas);
}

function setupEventListeners() {
    connectBtn.addEventListener('click', handleConnect);
    startBtn.addEventListener('click', handleStart);
    stopBtn.addEventListener('click', handleStop);
    simulationMode.addEventListener('change', handleSimulationToggle);
    controlMode.addEventListener('change', () => {
        updateState(sessionActive ? getControlModeLabel() : 'Ready');
    });

    // Task dropdown changes
    taskSelects.forEach((select, i) => {
        select.addEventListener('change', () => updateTaskPanels());
    });

    // Keyboard shortcuts for simulation
    document.addEventListener('keydown', (e) => {
        if (!sessionActive) return;
        switch (e.key.toLowerCase()) {
            case 'b': eeg.simulateBlink(); break;
            case 'j': eeg.simulateJawClench(); break;
            case 'c': eeg.simulateConcentration(); break;
            case '1': highlightTask(0); break;
            case '2': highlightTask(1); break;
            case '3': highlightTask(2); break;
            case '4': highlightTask(3); break;
            case ' ':
                e.preventDefault();
                executeCurrentTask();
                break;
        }
    });
}

function setupEEGListeners() {
    eeg.addEventListener('connectionStatus', (e) => {
        const status = e.detail;
        connectionStatus.textContent = status.charAt(0).toUpperCase() + status.slice(1);
        connectionStatus.className = 'status-badge ' + status;

        if (status === 'connected') {
            startBtn.disabled = false;
            connectBtn.innerHTML = '<span class="btn-icon">&#x26D4;</span> Disconnect';
            updateState('Connected - Ready');
        } else if (status === 'disconnected') {
            startBtn.disabled = true;
            connectBtn.innerHTML = '<span class="btn-icon">&#x26A1;</span> Connect Muse';
            deviceName.textContent = '--';
            batteryLevel.textContent = '--';
            if (sessionActive) handleStop();
            updateState('Disconnected');
        } else if (status === 'connecting') {
            updateState('Connecting...');
        }
    });

    eeg.addEventListener('batteryUpdate', (e) => {
        batteryLevel.textContent = e.detail + '%';
    });

    eeg.addEventListener('deviceInfo', (e) => {
        const info = e.detail;
        deviceName.textContent = info.name + (info.firmware && info.firmware !== 'simulated' ? ` (fw ${info.firmware})` : '');
        logAction('Detected ' + info.name);
    });

    eeg.addEventListener('eegData', (e) => {
        // Visualization is handled in the render loop
    });

    eeg.addEventListener('bandPowers', (e) => {
        updateBandBars(e.detail);
    });

    eeg.addEventListener('blink', (e) => {
        if (!sessionActive) return;
        const mode = controlMode.value;
        if (mode === 'blink') {
            handleBlinkControl();
        }
        flashStatus('Blink detected!', 'var(--neon-blue)');
    });

    eeg.addEventListener('jawClench', (e) => {
        if (!sessionActive) return;
        const mode = controlMode.value;
        if (mode === 'jawClench') {
            handleJawClenchControl();
        }
        flashStatus('Jaw clench detected!', 'var(--neon-orange)');
    });

    eeg.addEventListener('concentrationChange', (e) => {
        if (!sessionActive) return;
        const level = e.detail;
        const mode = controlMode.value;
        if (mode === 'concentration') {
            handleConcentrationControl(level);
        } else if (mode === 'attention') {
            handleAttentionControl(level);
        }
    });

    eeg.addEventListener('calibrationStart', () => {
        updateState('Calibrating... Stay relaxed');
    });

    eeg.addEventListener('calibrationEnd', () => {
        isCalibrated = true;
        updateState(getControlModeLabel());
    });
}

// ========== CONNECTION ==========

async function handleConnect() {
    if (eeg.connected) {
        await eeg.disconnect();
        return;
    }
    eeg.simulationMode = simulationMode.checked;
    try {
        await eeg.connect();
    } catch (err) {
        updateState('Connection failed');
        logAction('Error: ' + err.message);
    }
}

function handleSimulationToggle() {
    if (eeg.connected) {
        eeg.disconnect();
    }
    const shortcutsPanel = document.getElementById('shortcutsPanel');
    if (shortcutsPanel) {
        shortcutsPanel.style.display = simulationMode.checked ? '' : 'none';
    }
}

// ========== SESSION ==========

async function handleStart() {
    sessionActive = true;
    startBtn.style.display = 'none';
    stopBtn.style.display = '';
    currentTaskIndex = 0;
    highlightTask(0);

    // Start render loop
    startRenderLoop();

    // Calibrate
    updateState('Calibrating... Relax and breathe');
    await eeg.calibrate(3000);
    updateState(getControlModeLabel());
    logAction('Session started - ' + getControlModeLabel());
}

function handleStop() {
    sessionActive = false;
    startBtn.style.display = '';
    stopBtn.style.display = 'none';
    startBtn.disabled = !eeg.connected;

    // Clear task highlights
    document.querySelectorAll('.task-panel').forEach(p => {
        p.classList.remove('active', 'targeting');
    });

    // Stop render loop
    if (animationFrameId) {
        cancelAnimationFrame(animationFrameId);
        animationFrameId = null;
    }

    updateState('Session stopped');
    logAction('Session ended');
}

// ========== CONTROL MODES ==========

// Blink Control: each blink advances to next task; rapid double-blink selects
let lastBlinkTime = 0;
let blinkCount = 0;

function handleBlinkControl() {
    const now = Date.now();
    if (now - lastBlinkTime < 500) {
        blinkCount++;
    } else {
        blinkCount = 1;
    }
    lastBlinkTime = now;

    if (blinkCount >= 2) {
        // Double blink = execute
        blinkCount = 0;
        executeCurrentTask();
    } else {
        // Single blink = advance (with delay to detect double)
        setTimeout(() => {
            if (blinkCount === 1) {
                advanceTask();
                blinkCount = 0;
            }
        }, 500);
    }
}

// Jaw Clench Control: clench advances, sustained clench selects
let clenchCount = 0;

function handleJawClenchControl() {
    clenchCount++;
    if (clenchCount >= 2) {
        executeCurrentTask();
        clenchCount = 0;
    } else {
        advanceTask();
        setTimeout(() => { clenchCount = 0; }, 1500);
    }
}

// Concentration Control: high concentration on currently highlighted task selects it
let concentrationAccumulator = 0;
const CONCENTRATION_THRESHOLD = 0.65;
const CONCENTRATION_ACCUMULATE = 2.0; // seconds of sustained focus

function handleConcentrationControl(level) {
    if (level > CONCENTRATION_THRESHOLD) {
        concentrationAccumulator += 0.05; // ~50ms per update
        updateTaskTargeting(currentTaskIndex, concentrationAccumulator / CONCENTRATION_ACCUMULATE);
        if (concentrationAccumulator >= CONCENTRATION_ACCUMULATE) {
            executeCurrentTask();
            concentrationAccumulator = 0;
        }
    } else {
        concentrationAccumulator = Math.max(0, concentrationAccumulator - 0.02);
        // Auto-advance on low concentration
        if (concentrationAccumulator <= 0 && Math.random() < 0.01) {
            advanceTask();
        }
    }
}

// Attention Control: sustained attention level maps to quadrant
let attentionAccumulator = 0;

function handleAttentionControl(level) {
    // Map concentration level to task quadrant
    // Low = task 0, Medium-Low = task 1, Medium-High = task 2, High = task 3
    const taskIdx = Math.min(3, Math.floor(level * 4));
    if (taskIdx !== currentTaskIndex) {
        highlightTask(taskIdx);
        attentionAccumulator = 0;
    } else {
        attentionAccumulator += 0.05;
        updateTaskTargeting(taskIdx, attentionAccumulator / 2.0);
        if (attentionAccumulator >= 2.0) {
            executeCurrentTask();
            attentionAccumulator = 0;
        }
    }
}

// ========== TASK MANAGEMENT ==========

function getActiveTasks() {
    return taskSelects.map(select => select.value);
}

function updateTaskPanels() {
    const tasks = getActiveTasks();
    tasks.forEach((taskId, i) => {
        const def = TASK_DEFINITIONS[taskId];
        const panel = document.getElementById('taskPanel' + i);
        if (def && panel) {
            panel.querySelector('.task-icon').textContent = def.icon;
            panel.querySelector('.task-name').textContent = def.label;
        }
    });
}

function highlightTask(index) {
    currentTaskIndex = index;
    document.querySelectorAll('.task-panel').forEach((panel, i) => {
        panel.classList.toggle('targeting', i === index);
        panel.classList.remove('active');
    });
}

function advanceTask() {
    const next = (currentTaskIndex + 1) % 4;
    highlightTask(next);
    concentrationAccumulator = 0;
    attentionAccumulator = 0;
}

function updateTaskTargeting(index, progress) {
    const panel = document.getElementById('taskPanel' + index);
    if (!panel) return;
    // Visual progress via ring opacity/glow
    const ring = panel.querySelector('.task-ring');
    if (ring) {
        const intensity = Math.min(1, progress);
        ring.style.borderColor = `rgba(0, 212, 255, ${intensity})`;
        ring.style.boxShadow = `0 0 ${intensity * 30}px rgba(0, 212, 255, ${intensity * 0.5})`;
    }
}

function executeCurrentTask() {
    const now = Date.now();
    if (now - lastActionTime < ACTION_COOLDOWN) return;
    lastActionTime = now;

    const tasks = getActiveTasks();
    const taskId = tasks[currentTaskIndex];
    const def = TASK_DEFINITIONS[taskId];
    if (!def) return;

    // Visual feedback
    const panel = document.getElementById('taskPanel' + currentTaskIndex);
    panel.classList.remove('targeting');
    panel.classList.add('active');

    // Execute the action
    def.action();
    logAction(def.label);

    // Flash effect
    setTimeout(() => {
        panel.classList.remove('active');
        highlightTask(currentTaskIndex);
    }, 600);

    // Reset accumulators
    concentrationAccumulator = 0;
    attentionAccumulator = 0;
}

// ========== VISUALIZATION ==========

function resizeCanvas() {
    const rect = eegCanvas.parentElement.getBoundingClientRect();
    eegCanvas.width = rect.width;
    eegCanvas.height = 200;
}

function startRenderLoop() {
    function render() {
        drawEEG();
        updateSignalQuality();
        if (sessionActive) {
            animationFrameId = requestAnimationFrame(render);
        }
    }
    render();
}

function drawEEG() {
    const w = eegCanvas.width;
    const h = eegCanvas.height;
    const channelHeight = h / 4;

    ctx.fillStyle = '#0a0a1a';
    ctx.fillRect(0, 0, w, h);

    // Draw grid lines
    ctx.strokeStyle = 'rgba(30, 30, 74, 0.5)';
    ctx.lineWidth = 0.5;
    for (let i = 1; i < 4; i++) {
        ctx.beginPath();
        ctx.moveTo(0, i * channelHeight);
        ctx.lineTo(w, i * channelHeight);
        ctx.stroke();
    }

    // Channel colors
    const colors = ['#a855f7', '#00d4ff', '#00ff88', '#ff8c00'];

    for (let ch = 0; ch < 4; ch++) {
        const data = eeg.getChannelData(ch);
        const yCenter = channelHeight * ch + channelHeight / 2;
        const scale = channelHeight / 400; // Scale factor for display

        ctx.beginPath();
        ctx.strokeStyle = colors[ch];
        ctx.lineWidth = 1.5;
        ctx.globalAlpha = 0.8;

        for (let i = 0; i < data.length; i++) {
            const x = (i / data.length) * w;
            const y = yCenter - data[i] * scale;
            if (i === 0) {
                ctx.moveTo(x, y);
            } else {
                ctx.lineTo(x, y);
            }
        }
        ctx.stroke();
        ctx.globalAlpha = 1;
    }
}

function updateBandBars(powers) {
    for (const [band, power] of Object.entries(powers)) {
        const bar = bandBars.querySelector(`[data-band="${band}"]`);
        if (!bar) continue;
        const fill = bar.querySelector('.bar-fill');
        const value = bar.querySelector('.band-value');
        const pct = Math.round(power * 100);
        fill.style.width = pct + '%';
        value.textContent = pct;
    }
}

function updateSignalQuality() {
    const avgQuality = eeg.signalQuality.reduce((a, b) => a + b, 0) / 4;
    const dots = signalQuality.querySelectorAll('.signal-dot');

    signalQuality.classList.remove('quality-good', 'quality-fair', 'quality-poor');
    if (avgQuality > 0.6) {
        signalQuality.classList.add('quality-good');
    } else if (avgQuality > 0.3) {
        signalQuality.classList.add('quality-fair');
    } else if (avgQuality > 0) {
        signalQuality.classList.add('quality-poor');
    }
}

// ========== STATUS ==========

function updateState(text) {
    currentState.textContent = text;
}

function logAction(text) {
    actionLog.textContent = text;
    actionLog.style.color = 'var(--neon-green)';
    setTimeout(() => {
        actionLog.style.color = '';
    }, 1000);
}

function flashStatus(text, color) {
    const el = currentState;
    const prev = el.textContent;
    el.textContent = text;
    el.style.color = color;
    setTimeout(() => {
        el.textContent = sessionActive ? getControlModeLabel() : prev;
        el.style.color = '';
    }, 800);
}

function getControlModeLabel() {
    const mode = controlMode.value;
    const labels = {
        'blink': 'Blink Control Active',
        'concentration': 'Concentration Control Active',
        'jawClench': 'Jaw Clench Control Active',
        'attention': 'Attention Level Control Active'
    };
    return labels[mode] || 'Active';
}

// ========== BOOT ==========

init();
