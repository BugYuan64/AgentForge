// SPDX-License-Identifier: MIT

const directions = ["N", "E", "S", "W"];

function mulberry32(seed) {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let value = Math.imul(state ^ (state >>> 15), state | 1);
    value ^= value + Math.imul(value ^ (value >>> 7), value | 61);
    return ((value ^ (value >>> 14)) >>> 0) / 4294967296;
  };
}

/** Neighbor lists contain allowed tile IDs. The returned grid is row-major, or empty on failure. */
export function solveWaveFunctionCollapse(config) {
  const { width, height, tiles, seed = 1, maxAttempts = 16 } = config;
  const cellCount = width * height;
  if (
    !Number.isSafeInteger(width) ||
    width < 1 ||
    !Number.isSafeInteger(height) ||
    height < 1 ||
    !Number.isSafeInteger(cellCount) ||
    cellCount > 0xffffffff ||
    !Array.isArray(tiles) ||
    !tiles.length ||
    !Number.isSafeInteger(maxAttempts) ||
    maxAttempts < 1
  )
    throw new RangeError("WFC requires positive grid dimensions, tiles and an attempt budget");

  const ids = new Set(tiles.map(({ id }) => id));
  const weights = tiles.map(({ weight = 1 }) => weight);
  if (
    ids.size !== tiles.length ||
    ids.has(undefined) ||
    weights.some((weight) => !Number.isFinite(weight) || weight <= 0)
  ) {
    throw new TypeError("WFC tiles require unique IDs and finite positive weights");
  }
  const allowed = tiles.map(({ neighbors }) =>
    directions.map((direction) => {
      const adjacentIds = neighbors?.[direction];
      if (!Array.isArray(adjacentIds) || adjacentIds.some((id) => !ids.has(id))) {
        throw new TypeError("WFC requires valid tile ID arrays for all four directions");
      }
      return new Set(adjacentIds);
    }),
  );
  const compatibility = tiles.map(({ id }, tile) =>
    directions.map((_, direction) => {
      const opposite = (direction + 2) % 4;
      const compatible = new Set();
      for (const [other, candidate] of tiles.entries()) {
        if (allowed[tile][direction].has(candidate.id) && allowed[other][opposite].has(id)) {
          compatible.add(other);
        }
      }
      return compatible;
    }),
  );

  const initialDomain = tiles.map((_, index) => index);
  const domains = Array(cellCount).fill(initialDomain);
  const trail = [];
  const decisions = [];
  const random = mulberry32(seed);
  let attempts = 1;
  let contradictions = 0;

  function setDomain(cell, domain) {
    trail.push({ cell, previous: domains[cell] });
    domains[cell] = domain;
  }

  function propagate(queue) {
    while (queue.length > 0) {
      const cell = queue.pop();
      const col = cell % width;
      const adjacent = [
        cell >= width ? cell - width : -1,
        col < width - 1 ? cell + 1 : -1,
        cell < cellCount - width ? cell + width : -1,
        col > 0 ? cell - 1 : -1,
      ];
      for (const [direction, neighbor] of adjacent.entries()) {
        if (neighbor < 0) continue;
        const domain = domains[neighbor];
        const filtered = domain.filter((other) =>
          domains[cell].some((tile) => compatibility[tile][direction].has(other)),
        );
        if (filtered.length === 0) return false;
        if (filtered.length === domain.length) continue;
        setDomain(neighbor, filtered);
        queue.push(neighbor);
      }
    }
    return true;
  }

  function chooseCell() {
    let chosen = -1;
    let minimum = Infinity;
    for (const [cell, domain] of domains.entries()) {
      if (domain.length <= 1) continue;
      const peakWeight = domain.reduce((peak, tile) => Math.max(peak, weights[tile]), 0);
      let total = 0;
      let weightedLogs = 0;
      for (const tile of domain) {
        const weight = weights[tile] / peakWeight;
        total += weight;
        if (weight > 0) weightedLogs += weight * Math.log(weight);
      }
      const entropy = Math.log(total) - weightedLogs / total;
      if (entropy < minimum) {
        minimum = entropy;
        chosen = cell;
      }
    }
    return chosen;
  }

  function collapse({ cell, alternatives }) {
    const peakWeight = alternatives.reduce((peak, tile) => Math.max(peak, weights[tile]), 0);
    const total = alternatives.reduce((sum, tile) => sum + weights[tile] / peakWeight, 0);
    let ticket = random() * total;
    let index = 0;
    while (index < alternatives.length - 1) {
      ticket -= weights[alternatives[index]] / peakWeight;
      if (ticket < 0) break;
      index += 1;
    }
    setDomain(cell, alternatives.splice(index, 1));
    return propagate([cell]);
  }

  const result = (ok) => ({
    ok,
    width,
    height,
    attempts,
    contradictions,
    grid: ok
      ? Array.from({ length: height }, (_, row) =>
          domains.slice(row * width, (row + 1) * width).map(([tile]) => tiles[tile].id),
        )
      : [],
  });

  if (!propagate(Array.from(domains.keys()))) {
    contradictions += 1;
    return result(false);
  }
  trail.length = 0;
  while (true) {
    const cell = chooseCell();
    if (cell < 0) return result(true);
    let decision = { cell, alternatives: [...domains[cell]], mark: trail.length };
    decisions.push(decision);
    while (!collapse(decision)) {
      contradictions += 1;
      if (attempts >= maxAttempts) return result(false);
      while (decisions.length && decisions.at(-1).alternatives.length === 0) decisions.pop();
      decision = decisions.at(-1);
      if (!decision) return result(false);
      while (trail.length > decision.mark) {
        const { cell: changed, previous } = trail.pop();
        domains[changed] = previous;
      }
      attempts += 1;
    }
  }
}
