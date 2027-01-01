// SPDX-License-Identifier: MIT

// ZzFX slots: volume, randomness, frequency, ADSR and oscillator controls.
// Frequency randomness and noise are zero for repeatable cues.
export const ZZFX_PRESETS = Object.freeze({
  click: Object.freeze([0.65, 0, 640, 0.002, 0, 0.03, 0, 1, -2, 0, 0, 0, 0, 0, 0, 0, 0, 1, 0, 0]),
  jump: Object.freeze([
    0.8, 0, 300, 0.004, 0.04, 0.08, 1, 1, 7, 0, 0, 0, 0, 0, 0, 0, 0, 0.7, 0.01, 0,
  ]),
  hit: Object.freeze([
    0.95, 0, 165, 0.001, 0.025, 0.09, 2, 1.6, -4, 0, 0, 0, 0, 0, 0, 0.12, 0, 0.6, 0.01, 0,
  ]),
  pickup: Object.freeze([
    0.75, 0, 700, 0.002, 0.04, 0.09, 0, 1, 1, 0, 350, 0.045, 0, 0, 0, 0, 0, 0.65, 0.015, 0,
  ]),
  combo: Object.freeze([
    0.7, 0, 520, 0.002, 0.035, 0.055, 1, 1, 2, 0, 260, 0.029, 0, 0, 0, 0, 0, 0.7, 0.01, 0,
  ]),
  boost: Object.freeze([
    0.83, 0, 180, 0.006, 0.09, 0.14, 2, 1.8, 8, 0, 0, 0, 0, 0, 23, 0, 0, 0.7, 0.02, 0,
  ]),
  win: Object.freeze([
    0.85, 0, 523.25, 0.006, 0.12, 0.19, 1, 1, 0, 0, 260, 0.11, 0, 0, 0, 0, 0.035, 0.75, 0.02, 0,
  ]),
  fail: Object.freeze([
    0.75, 0, 315, 0.003, 0.08, 0.17, 1, 1.3, -4, 0, -85, 0.07, 0, 0, 0, 0, 0, 0.7, 0.02, 0,
  ]),
});

let loading;

/** Call unlock from a user activation. An injected player also works in headless hosts. */
export function createZzfxAudioBridge(options = {}) {
  const { zzfxFn, volume = 0.35, minCooldownMs = 45, muted = false } = options;
  const gain = Math.min(1, Math.max(0, volume));
  const cooldown = Math.max(0, minCooldownMs);
  const lastPlayed = new Map();
  let player = typeof zzfxFn === "function" ? zzfxFn : null;
  let isMuted = muted;

  return {
    async unlock() {
      if (player) return true;
      const hasStandardContext = typeof globalThis.AudioContext === "function";
      const hasWebkitContext = typeof globalThis.webkitAudioContext === "function";
      if (!hasStandardContext && !hasWebkitContext) return false;
      try {
        loading ??= (async () => {
          // ZzFX constructs its context at import using the unprefixed constructor.
          if (hasStandardContext) return await import("zzfx");
          const original = Object.getOwnPropertyDescriptor(globalThis, "AudioContext");
          Object.defineProperty(globalThis, "AudioContext", {
            configurable: true,
            writable: true,
            value: globalThis.webkitAudioContext,
          });
          try {
            return await import("zzfx");
          } finally {
            if (original) Object.defineProperty(globalThis, "AudioContext", original);
            else delete globalThis.AudioContext;
          }
        })();
        const { zzfx, ZZFX } = await loading;
        const context = ZZFX?.audioContext;
        if (context?.state === "suspended") await context.resume();
        if (typeof zzfx !== "function") return false;
        player = zzfx;
        return true;
      } catch {
        loading = undefined;
        return false;
      }
    },
    play(name, { pitchScale = 1, nowMs = globalThis.performance?.now() ?? Date.now() } = {}) {
      if (isMuted || gain === 0 || !player || !Object.hasOwn(ZZFX_PRESETS, name)) return false;
      if (!Number.isFinite(nowMs) || nowMs - (lastPlayed.get(name) ?? -Infinity) < cooldown)
        return false;
      const pitch = Number.isFinite(pitchScale) && pitchScale > 0 ? pitchScale : 1;
      const parameters = [...ZZFX_PRESETS[name]];
      parameters[0] *= gain;
      // Preserve the shape of the frequency sweep when pitching the cue up or down.
      for (const index of [2, 8, 9, 10]) parameters[index] *= pitch;
      player(...parameters);
      lastPlayed.set(name, nowMs);
      return true;
    },
    setMuted(value) {
      isMuted = Boolean(value);
    },
  };
}
