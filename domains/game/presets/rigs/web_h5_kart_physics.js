/**
 * Pure deterministic free-heading 2D planar kart physics with drift charge,
 * nitro boost, and damped wall sliding (zero rail-lock / zero auto-turn).
 */
export function createKartState(overrides = {}) {
  return {
    x: 0,
    z: 0,
    vx: 0,
    vz: 0,
    heading: 0,
    speed: 0,
    driftDir: 0,
    driftCharge: 0,
    nitroCharge: 0.4,
    nitroTimer: 0,
    wallHits: 0,
    ...overrides,
  };
}

export const DEFAULT_KART_TUNING = Object.freeze({
  maxSpeed: 34,
  boostSpeed: 48,
  accel: 24,
  brakeDecel: 34,
  coastDrag: 6,
  baseTurnRate: 1.9,
  driftTurnRate: 2.55,
  normalGrip: 11,
  driftGrip: 4.4,
  driftTurboThreshold: 0.75,
  driftTurboSec: 1.15,
  nitroSec: 1.6,
});

export function stepKartPhysics(state, input, dt, tuning = DEFAULT_KART_TUNING) {
  const stepDt = Math.min(Math.max(dt, 0), 0.05);
  const steer = Math.max(-1, Math.min(1, Number(input.steer ?? 0)));
  const throttle = input.accel ? 1 : 0;
  const brake = input.brake ? 1 : 0;
  const driftHeld = Boolean(input.drift);

  if (input.nitro && state.nitroCharge >= 0.35 && state.nitroTimer <= 0) {
    state.nitroCharge = Math.max(0, state.nitroCharge - 0.35);
    state.nitroTimer = tuning.nitroSec;
  }

  const boosting = state.nitroTimer > 0;
  if (boosting) state.nitroTimer = Math.max(0, state.nitroTimer - stepDt);

  const cap = boosting ? tuning.boostSpeed : tuning.maxSpeed;
  if (throttle) {
    state.speed = Math.min(cap, state.speed + (boosting ? tuning.accel * 1.45 : tuning.accel) * stepDt);
  } else if (brake) {
    state.speed = Math.max(-8, state.speed - tuning.brakeDecel * stepDt);
  } else {
    const drag = tuning.coastDrag * stepDt;
    state.speed = Math.abs(state.speed) <= drag ? 0 : state.speed - Math.sign(state.speed) * drag;
  }

  if (driftHeld && state.speed > 10) {
    if (state.driftDir === 0 && Math.abs(steer) > 0.1) {
      state.driftDir = Math.sign(steer);
    }
    if (state.driftDir !== 0) {
      state.driftCharge += stepDt;
      state.nitroCharge = Math.min(1, state.nitroCharge + stepDt * 0.24);
    }
  } else {
    if (state.driftDir !== 0 && state.driftCharge >= tuning.driftTurboThreshold) {
      state.nitroTimer = Math.max(state.nitroTimer, tuning.driftTurboSec);
      state.speed = Math.min(tuning.boostSpeed, state.speed + 9);
    }
    state.driftDir = 0;
    state.driftCharge = 0;
  }

  const speedFactor = Math.min(1, Math.abs(state.speed) / 12);
  const turnRate = state.driftDir !== 0 ? tuning.driftTurnRate : tuning.baseTurnRate;
  const effectiveSteer =
    state.driftDir === 0 ? steer : Math.max(-1.25, Math.min(1.25, state.driftDir * 0.6 + steer * 0.55));
  state.heading += effectiveSteer * turnRate * speedFactor * stepDt;

  const fx = Math.sin(state.heading);
  const fz = Math.cos(state.heading);
  const grip = Math.min(1, (state.driftDir !== 0 ? tuning.driftGrip : tuning.normalGrip) * stepDt);
  state.vx += (fx * state.speed - state.vx) * grip;
  state.vz += (fz * state.speed - state.vz) * grip;
  state.x += state.vx * stepDt;
  state.z += state.vz * stepDt;
  return state;
}
