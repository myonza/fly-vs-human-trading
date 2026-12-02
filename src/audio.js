const BPM = 104;
const STEP_SECONDS = 60 / BPM / 2;
const LOOKAHEAD_SECONDS = 0.2;
const SCHEDULE_INTERVAL_MS = 80;

const BASS = [110.0, 110.0, 130.81, 110.0, 87.31, 87.31, 98.0, 98.0];
const CHORDS = [
  [220.0, 261.63, 329.63],
  [174.61, 220.0, 261.63],
  [130.81, 164.81, 196.0],
  [196.0, 246.94, 293.66],
];
const MELODY = [440.0, 523.25, 659.25, 783.99, 659.25, 523.25, 587.33, 523.25];

function createNoiseBuffer(context) {
  const buffer = context.createBuffer(1, context.sampleRate * 0.25, context.sampleRate);
  const data = buffer.getChannelData(0);
  for (let i = 0; i < data.length; i++) data[i] = Math.random() * 2 - 1;
  return buffer;
}

export function createAudioEngine({ enabled = true } = {}) {
  let context = null;
  let master = null;
  let musicBus = null;
  let sfxBus = null;
  let noiseBuffer = null;
  let schedulerId = null;
  let nextStepTime = 0;
  let stepIndex = 0;
  let soundEnabled = enabled;

  function unlock() {
    if (!soundEnabled) return false;
    if (!context) {
      const AudioContextClass = globalThis.AudioContext ?? globalThis.webkitAudioContext;
      if (!AudioContextClass) return false;
      context = new AudioContextClass();
      master = context.createGain();
      master.gain.value = 0.3;
      master.connect(context.destination);
      musicBus = context.createGain();
      musicBus.gain.value = 0.7;
      musicBus.connect(master);
      sfxBus = context.createGain();
      sfxBus.gain.value = 0.65;
      sfxBus.connect(master);
      noiseBuffer = createNoiseBuffer(context);
    }
    if (context.state === 'suspended') context.resume().catch(() => {});
    return true;
  }

  function tone(frequency, time, duration, type = 'sine', volume = 0.2, destination = sfxBus, endFrequency = null) {
    if (!context || !destination) return;
    const oscillator = context.createOscillator();
    const gain = context.createGain();
    oscillator.type = type;
    oscillator.frequency.setValueAtTime(frequency, time);
    if (endFrequency !== null) oscillator.frequency.exponentialRampToValueAtTime(endFrequency, time + duration);
    gain.gain.setValueAtTime(0.0001, time);
    gain.gain.exponentialRampToValueAtTime(Math.max(0.0002, volume), time + 0.012);
    gain.gain.exponentialRampToValueAtTime(0.0001, time + duration);
    oscillator.connect(gain);
    gain.connect(destination);
    oscillator.start(time);
    oscillator.stop(time + duration + 0.03);
  }

  function noise(time, duration, volume = 0.08, destination = sfxBus, filterFrequency = 1800) {
    if (!context || !destination || !noiseBuffer) return;
    const source = context.createBufferSource();
    const filter = context.createBiquadFilter();
    const gain = context.createGain();
    source.buffer = noiseBuffer;
    filter.type = 'highpass';
    filter.frequency.value = filterFrequency;
    gain.gain.setValueAtTime(volume, time);
    gain.gain.exponentialRampToValueAtTime(0.0001, time + duration);
    source.connect(filter);
    filter.connect(gain);
    gain.connect(destination);
    source.start(time);
    source.stop(time + duration + 0.02);
  }

  function scheduleMusicStep(index, time) {
    const bar = Math.floor(index / 4) % CHORDS.length;
    const chord = CHORDS[bar];
    if (index % 4 === 0) {
      chord.forEach((frequency, chordIndex) => {
        tone(frequency, time + chordIndex * 0.018, STEP_SECONDS * 3.4, 'sine', 0.055, musicBus);
      });
    }
    if ([0, 3, 6, 8, 11, 14].includes(index)) {
      const bassIndex = [0, 0, 2, 4, 5, 6][[0, 3, 6, 8, 11, 14].indexOf(index)];
      tone(BASS[bassIndex], time, STEP_SECONDS * 1.7, 'triangle', 0.18, musicBus);
    }
    if ([2, 5, 7, 10, 13, 15].includes(index)) {
      const melodyIndex = [0, 1, 2, 3, 4, 5][[2, 5, 7, 10, 13, 15].indexOf(index)];
      tone(MELODY[melodyIndex], time, STEP_SECONDS * 0.75, 'square', 0.04, musicBus);
    }
    if (index % 2 === 1) noise(time, 0.035, 0.018, musicBus, 5200);
  }

  function schedule() {
    if (!context || !soundEnabled) return;
    while (nextStepTime < context.currentTime + LOOKAHEAD_SECONDS) {
      scheduleMusicStep(stepIndex, nextStepTime);
      nextStepTime += STEP_SECONDS;
      stepIndex = (stepIndex + 1) % 16;
    }
  }

  function startMusic() {
    if (!soundEnabled || !unlock() || schedulerId !== null) return;
    const begin = () => {
      if (!soundEnabled || schedulerId !== null || !context) return;
      nextStepTime = context.currentTime + 0.06;
      stepIndex = 0;
      schedulerId = setInterval(schedule, SCHEDULE_INTERVAL_MS);
    };
    if (context.state === 'suspended') {
      context.resume().then(begin).catch(() => {});
    } else {
      begin();
    }
  }

  function stopMusic() {
    if (schedulerId !== null) clearInterval(schedulerId);
    schedulerId = null;
  }

  function play(name) {
    if (!soundEnabled || !unlock() || !context) return;
    const now = context.currentTime + 0.01;
    switch (name) {
      case 'click':
        tone(620, now, 0.055, 'sine', 0.12);
        break;
      case 'confirm':
        tone(523.25, now, 0.075, 'triangle', 0.13);
        tone(659.25, now + 0.055, 0.1, 'triangle', 0.14);
        break;
      case 'start':
        [330, 440, 660].forEach((frequency, index) => tone(frequency, now + index * 0.07, 0.12, 'triangle', 0.16));
        break;
      case 'hold':
        tone(330, now, 0.08, 'sine', 0.12);
        tone(440, now + 0.06, 0.1, 'sine', 0.1);
        break;
      case 'buy':
        [440, 660, 880].forEach((frequency, index) => tone(frequency, now + index * 0.055, 0.11, 'triangle', 0.15));
        break;
      case 'sell':
        [660, 440, 330].forEach((frequency, index) => tone(frequency, now + index * 0.055, 0.11, 'triangle', 0.15));
        break;
      case 'day':
        noise(now, 0.08, 0.05, sfxBus, 1200);
        tone(220, now, 0.16, 'sine', 0.14, sfxBus, 440);
        break;
      case 'warning':
        tone(880, now, 0.08, 'square', 0.08);
        tone(880, now + 0.14, 0.08, 'square', 0.08);
        break;
      case 'victory':
        [523.25, 659.25, 783.99, 1046.5].forEach((frequency, index) => tone(frequency, now + index * 0.11, 0.28, 'triangle', 0.18));
        break;
      case 'defeat':
        [392, 329.63, 261.63, 196].forEach((frequency, index) => tone(frequency, now + index * 0.13, 0.3, 'sine', 0.16));
        break;
      case 'tie':
        [440, 554.37, 440].forEach((frequency, index) => tone(frequency, now + index * 0.12, 0.18, 'triangle', 0.14));
        break;
      default:
        break;
    }
  }

  function setEnabled(next) {
    soundEnabled = Boolean(next);
    if (soundEnabled) {
      unlock();
      startMusic();
    } else {
      stopMusic();
    }
  }

  return {
    unlock,
    play,
    startMusic,
    stopMusic,
    setEnabled,
    isEnabled: () => soundEnabled,
  };
}
