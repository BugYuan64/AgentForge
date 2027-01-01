// SPDX-License-Identifier: MIT

import * as THREE from "three";

const positive = (value, fallback) => (Number.isFinite(value) && value > 0 ? value : fallback);

function mulberry32(seed) {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let value = Math.imul(state ^ (state >>> 15), state | 1);
    value ^= value + Math.imul(value ^ (value >>> 7), value | 61);
    return ((value ^ (value >>> 14)) >>> 0) / 4294967296;
  };
}

function createTimedEffect(object, duration, draw, clear = () => {}) {
  const group = new THREE.Group();
  group.add(object);
  let age = 0;
  let disposed = false;
  draw(0, 0);
  return {
    group,
    get finished() {
      return disposed || age >= duration;
    },
    update(dtSec) {
      if (disposed || age >= duration || !Number.isFinite(dtSec) || dtSec <= 0) return;
      age = Math.min(duration, age + dtSec);
      group.visible = age < duration;
      draw(age, age / duration);
    },
    reset() {
      if (disposed) return;
      age = 0;
      group.visible = true;
      clear();
      draw(0, 0);
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      group.visible = false;
      group.remove(object);
      object.geometry.dispose();
      object.material.dispose();
    },
  };
}

function createParticles(options, defaults) {
  const count = Math.min(4096, Math.max(1, Math.floor(positive(options.count, defaults.count))));
  const duration = positive(options.durationSec, defaults.duration);
  const speed = positive(options.speed, defaults.speed);
  const gravity = Number.isFinite(options.gravity) ? options.gravity : defaults.gravity;
  const velocities = new Float32Array(count * 3);
  const random = mulberry32(options.seed ?? 1);
  for (let index = 0; index < velocities.length; index += 3) {
    const heading = random() * Math.PI * 2;
    const elevation = defaults.minY + random() * (1 - defaults.minY);
    const impulse = speed * (0.5 + random() * 0.5);
    const lateral = Math.sqrt(1 - elevation * elevation) * impulse;
    velocities[index] = Math.cos(heading) * lateral;
    velocities[index + 1] = elevation * impulse;
    velocities[index + 2] = Math.sin(heading) * lateral;
  }
  const positions = new THREE.BufferAttribute(new Float32Array(velocities.length), 3);
  positions.setUsage(THREE.DynamicDrawUsage);
  const geometry = new THREE.BufferGeometry().setAttribute("position", positions);
  const material = new THREE.PointsMaterial({
    color: options.color ?? defaults.color,
    size: positive(options.size, defaults.size),
    transparent: true,
    depthWrite: false,
    blending: defaults.blending,
  });
  const points = new THREE.Points(geometry, material);
  points.frustumCulled = false;
  const baseSize = material.size;
  return createTimedEffect(points, duration, (age, phase) => {
    const fall = gravity * age * age * 0.5;
    for (let index = 0; index < velocities.length; index += 3) {
      positions.array[index] = velocities[index] * age;
      positions.array[index + 1] = velocities[index + 1] * age - fall;
      positions.array[index + 2] = velocities[index + 2] * age;
    }
    positions.needsUpdate = true;
    material.opacity = (1 - phase) ** 1.5;
    material.size = baseSize * (1 - phase * 0.45);
  });
}

export function createExplosionBurstVfx(options = {}) {
  return createParticles(options, {
    count: 48,
    duration: 0.65,
    speed: 5,
    gravity: 3,
    minY: -1,
    color: 0xffa046,
    size: 0.14,
    blending: THREE.AdditiveBlending,
  });
}

export function createHitSparksVfx(options = {}) {
  return createParticles(options, {
    count: 18,
    duration: 0.24,
    speed: 8,
    gravity: 5,
    minY: -0.25,
    color: 0xffe9a1,
    size: 0.075,
    blending: THREE.AdditiveBlending,
  });
}

export function createWaterSplashVfx(options = {}) {
  return createParticles(options, {
    count: 36,
    duration: 0.55,
    speed: 4,
    gravity: 10,
    minY: 0.32,
    color: 0x85deff,
    size: 0.1,
    blending: THREE.NormalBlending,
  });
}

export function createShieldRingVfx(options = {}) {
  const radius = positive(options.radius, 0.8);
  const width = Math.min(radius, positive(options.width, 0.14));
  const geometry = new THREE.RingGeometry(radius - width, radius, 48);
  const material = new THREE.MeshBasicMaterial({
    color: options.color ?? 0x68cfff,
    transparent: true,
    depthWrite: false,
    side: THREE.DoubleSide,
    blending: THREE.AdditiveBlending,
  });
  const ring = new THREE.Mesh(geometry, material);
  return createTimedEffect(ring, positive(options.durationSec, 0.45), (_age, phase) => {
    ring.scale.setScalar(0.5 + 1.25 * phase);
    material.opacity = (1 - phase) ** 2;
  });
}

/** Push group-local positions in time order. The trail tapers toward its oldest point. */
export function createRibbonTrailVfx(options = {}) {
  const capacity = Math.min(1024, Math.max(2, Math.floor(positive(options.maxPoints, 32))));
  const halfWidth = positive(options.width, 0.18) / 2;
  const points = Array.from({ length: capacity }, () => new THREE.Vector3());
  const tangent = new THREE.Vector3();
  const lateral = new THREE.Vector3();
  const positions = new THREE.BufferAttribute(new Float32Array(capacity * 6), 3);
  positions.setUsage(THREE.DynamicDrawUsage);
  const indices = new Uint16Array((capacity - 1) * 6);
  for (let index = 0; index < capacity - 1; index += 1) {
    const vertex = index * 2;
    indices.set([vertex, vertex + 1, vertex + 2, vertex + 1, vertex + 3, vertex + 2], index * 6);
  }
  const geometry = new THREE.BufferGeometry().setAttribute("position", positions);
  geometry.setIndex(new THREE.BufferAttribute(indices, 1));
  geometry.setDrawRange(0, 0);
  const material = new THREE.MeshBasicMaterial({
    color: options.color ?? 0x9cefff,
    transparent: true,
    depthWrite: false,
    side: THREE.DoubleSide,
  });
  const ribbon = new THREE.Mesh(geometry, material);
  ribbon.frustumCulled = false;
  let head = 0;
  let size = 0;
  const pointAt = (index) => points[(head + index) % capacity];
  const effect = createTimedEffect(
    ribbon,
    positive(options.durationSec, 0.8),
    (_age, phase) => {
      material.opacity = 0.8 * (1 - phase);
    },
    () => {
      head = size = 0;
      geometry.setDrawRange(0, 0);
    },
  );
  return Object.assign(effect, {
    pushPoint(x, y, z) {
      if (effect.finished || !Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(z))
        return;
      const previous = size > 0 ? pointAt(size - 1) : null;
      if (previous && x === previous.x && y === previous.y && z === previous.z) return;
      if (size < capacity) size += 1;
      else head = (head + 1) % capacity;
      pointAt(size - 1).set(x, y, z);
      if (size < 2) return;
      for (let index = 0; index < size; index += 1) {
        const point = pointAt(index);
        tangent.subVectors(pointAt(Math.min(size - 1, index + 1)), pointAt(Math.max(0, index - 1)));
        lateral.set(-tangent.z, 0, tangent.x);
        if (lateral.lengthSq() < 1e-12) lateral.set(1, 0, 0);
        lateral.normalize().multiplyScalar(halfWidth * (index / (size - 1)));
        positions.setXYZ(index * 2, point.x - lateral.x, point.y - lateral.y, point.z - lateral.z);
        positions.setXYZ(
          index * 2 + 1,
          point.x + lateral.x,
          point.y + lateral.y,
          point.z + lateral.z,
        );
      }
      positions.needsUpdate = true;
      geometry.setDrawRange(0, (size - 1) * 6);
    },
  });
}
