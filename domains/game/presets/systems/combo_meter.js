// SPDX-License-Identifier: MIT

/** Advance the meter with gameplay time, so pause does not spend the combo window. */
export function createComboMeter(options = {}) {
  const {
    baseDecaySec = 2,
    minDecaySec = 0.75,
    maxMultiplier = 8,
    stepPerTier = 5,
    decayTightenPerTier = 0.1,
  } = options;
  const minimumWindow = Math.max(0, minDecaySec);
  const baseWindow = Math.max(minimumWindow, baseDecaySec);
  const hitsPerTier = Math.max(1, Math.floor(stepPerTier));
  const tierLimit = Math.max(0, Math.floor(maxMultiplier) - 1);
  const tighten = Math.max(0, decayTightenPerTier);
  let count = 0;
  let timeLeftSec = 0;

  function snapshot() {
    const tier = Math.min(tierLimit, Math.floor(count / hitsPerTier));
    return { count, multiplier: 1 + tier, tier, pitchScale: 1 + tier * 0.08, timeLeftSec };
  }

  function reset() {
    count = 0;
    timeLeftSec = 0;
    return snapshot();
  }

  return {
    registerHit(points = 100, { pitchScale = 1 } = {}) {
      count += 1;
      const state = snapshot();
      timeLeftSec = Math.max(minimumWindow, baseWindow - state.tier * tighten);
      return {
        ...state,
        pitchScale:
          state.pitchScale * (Number.isFinite(pitchScale) && pitchScale > 0 ? pitchScale : 1),
        awardedPoints: Math.round(
          (Number.isFinite(points) ? Math.max(0, points) : 0) * state.multiplier,
        ),
        timeLeftSec,
      };
    },
    step(dtSec) {
      if (count === 0 || !Number.isFinite(dtSec) || dtSec <= 0) return snapshot();
      timeLeftSec -= dtSec;
      return timeLeftSec <= 0 ? reset() : snapshot();
    },
    reset,
    snapshot,
  };
}
