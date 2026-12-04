/**
 * Minimal Web Audio API feedback module
 * Generates synthesized feedback tones for UI events without external files
 */

let audioContext: AudioContext | null = null;
const SOUNDS_KEY = 'vaktor.sounds';

function readSoundsEnabled(): boolean {
  try {
    return localStorage.getItem(SOUNDS_KEY) !== 'off';
  } catch {
    return true;
  }
}

let soundsEnabled = readSoundsEnabled();

function getAudioContext(): AudioContext {
  if (!audioContext) {
    const AC = window.AudioContext || (window as any).webkitAudioContext;
    audioContext = new AC();
  }
  return audioContext;
}

function resumeAudioContext(): void {
  if (audioContext?.state === 'suspended') {
    void audioContext.resume().catch(() => undefined);
  }
}

function playTone(freq: number, duration: number, volume: number = 0.08): void {
  if (!soundsEnabled) return;

  try {
    const ctx = getAudioContext();
    resumeAudioContext();

    const osc = ctx.createOscillator();
    const gain = ctx.createGain();

    osc.frequency.value = freq;
    osc.type = 'sine';
    gain.gain.setValueAtTime(volume, ctx.currentTime);
    gain.gain.exponentialRampToValueAtTime(0.001, ctx.currentTime + duration);

    osc.connect(gain);
    gain.connect(ctx.destination);

    osc.start(ctx.currentTime);
    osc.stop(ctx.currentTime + duration);
  } catch {
    // Silently fail if audio is not available
  }
}

export function playMessageSentSound(): void {
  // Ascending pulse: 600Hz -> 800Hz, 80ms
  playTone(600, 0.08, 0.06);
  setTimeout(() => playTone(800, 0.08, 0.06), 40);
}

export function playModeSwitchSound(): void {
  // Subtle confirmation: 500Hz, 60ms
  playTone(500, 0.06, 0.05);
}

export function playCompletionSound(): void {
  // Chord-like: 523Hz + 659Hz (C5 + E5), 120ms
  playTone(523, 0.12, 0.05);
  setTimeout(() => playTone(659, 0.12, 0.05), 20);
}

export function setSoundsEnabled(enabled: boolean): void {
  soundsEnabled = enabled;
  try {
    localStorage.setItem(SOUNDS_KEY, enabled ? 'on' : 'off');
  } catch {
    // Persistencia indisponivel.
  }
  if (enabled) {
    try {
      getAudioContext().resume().catch(() => undefined);
    } catch {
      // Ignore
    }
  }
}

export function getSoundsEnabled(): boolean {
  return soundsEnabled;
}

// Initialize: unlock audio on first user interaction
function initAudioUnlock(): void {
  const unlock = (): void => {
    try {
      getAudioContext().resume().catch(() => undefined);
    } catch {
      // Ignore
    }
    document.removeEventListener('click', unlock);
    document.removeEventListener('touchend', unlock);
  };
  document.addEventListener('click', unlock);
  document.addEventListener('touchend', unlock);
}

initAudioUnlock();
