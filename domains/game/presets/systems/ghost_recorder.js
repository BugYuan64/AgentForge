// SPDX-License-Identifier: MIT

const sampleFields = ["t", "x", "y", "z", "yaw", "progress"];
const clampProgress = (value) => Math.min(1, Math.max(0, value));
const lerp = (a, b, ratio) => a + (b - a) * ratio;

function isSample(sample) {
  return sample && sampleFields.every((field) => Number.isFinite(sample[field])) && sample.t >= 0;
}

/** Record elapsed run time in seconds and normalized course progress in [0, 1]. */
export function createGhostRecorder(options = {}) {
  const {
    sampleIntervalSec = 0.05,
    maxSamples = 6000,
    selectionMode = "fastest_completed",
  } = options;
  const interval = Math.max(0, sampleIntervalSec);
  const capacity = Math.max(1, Math.floor(maxSamples));
  const preferProgress = selectionMode === "highest_progress";
  let samples = [];
  let latest = null;
  let peakProgress = 0;
  let bestRun = null;

  function resetCurrentRun() {
    samples = [];
    latest = null;
    peakProgress = 0;
  }

  return {
    get bestRun() {
      if (!bestRun) return null;
      return { ...bestRun, samples: bestRun.samples.map((sample) => ({ ...sample })) };
    },
    // Also accepts a single { t, x, y, z, yaw, progress } record.
    recordSample(timeSec, pose, yaw = pose?.yaw ?? 0, progress = pose?.progress ?? 0) {
      const sample = typeof timeSec === "object" ? timeSec : { ...pose, t: timeSec, yaw, progress };
      if (!isSample(sample) || (latest && sample.t <= latest.t)) return false;
      const { t, x, y, z } = sample;
      latest = { t, x, y, z, yaw: sample.yaw, progress: clampProgress(sample.progress) };
      peakProgress = Math.max(peakProgress, latest.progress);
      const previous = samples.at(-1);
      // Reserve one slot for the final pose, even if it falls between sample ticks.
      if (!previous || (samples.length < capacity - 1 && t - previous.t + 1e-9 >= interval)) {
        samples.push(latest);
      }
      return true;
    },
    finishRun(completed = true) {
      if (!latest) return false;
      if (capacity === 1) samples = [latest];
      else if (samples.at(-1) !== latest) samples.push(latest);
      const run = { durationSec: latest.t, completed, progress: peakProgress, samples };
      resetCurrentRun();
      if (!preferProgress && !run.completed) return false;
      if (bestRun) {
        if (preferProgress && run.progress !== bestRun.progress) {
          if (run.progress < bestRun.progress) return false;
        } else if (run.completed !== bestRun.completed) {
          if (!run.completed) return false;
        } else if (run.durationSec >= bestRun.durationSec) {
          return false;
        }
      }
      bestRun = run;
      return true;
    },
    sampleBestAt(timeSec) {
      if (!bestRun || !Number.isFinite(timeSec)) return null;
      const track = bestRun.samples;
      let low = 0;
      let high = track.length - 1;
      if (timeSec <= track[low].t) return { ...track[low] };
      if (timeSec >= track[high].t) return { ...track[high] };
      while (high - low > 1) {
        const mid = Math.floor((low + high) / 2);
        if (track[mid].t <= timeSec) low = mid;
        else high = mid;
      }
      const a = track[low];
      const b = track[high];
      const ratio = (timeSec - a.t) / (b.t - a.t);
      const yawDelta = Math.atan2(Math.sin(b.yaw - a.yaw), Math.cos(b.yaw - a.yaw));
      return {
        t: timeSec,
        x: lerp(a.x, b.x, ratio),
        y: lerp(a.y, b.y, ratio),
        z: lerp(a.z, b.z, ratio),
        yaw: a.yaw + yawDelta * ratio,
        progress: lerp(a.progress, b.progress, ratio),
      };
    },
    // Positive means behind the best run's first crossing of this progress.
    computeTimeDelta(currentTimeSec, currentProgress) {
      if (!bestRun || !Number.isFinite(currentTimeSec) || !Number.isFinite(currentProgress)) {
        return null;
      }
      const target = clampProgress(currentProgress);
      const track = bestRun.samples;
      if (target <= track[0].progress) return currentTimeSec - track[0].t;
      for (let index = 1; index < track.length; index += 1) {
        const b = track[index];
        if (b.progress < target) continue;
        const a = track[index - 1];
        const ratio = (target - a.progress) / (b.progress - a.progress);
        return currentTimeSec - lerp(a.t, b.t, ratio);
      }
      return null;
    },
    exportBestJson() {
      return JSON.stringify(bestRun);
    },
    importBestJson(json) {
      try {
        const run = JSON.parse(json);
        if (
          !run ||
          typeof run.completed !== "boolean" ||
          (!preferProgress && !run.completed) ||
          !Array.isArray(run.samples) ||
          run.samples.length === 0 ||
          run.samples.length > capacity ||
          !Number.isFinite(run.progress) ||
          run.progress > 1 ||
          run.samples.at(-1)?.t !== run.durationSec
        )
          return false;
        const track = [];
        for (const sample of run.samples) {
          if (
            !isSample(sample) ||
            sample.t <= (track.at(-1)?.t ?? -1) ||
            sample.progress < 0 ||
            sample.progress > run.progress
          )
            return false;
          const { t, x, y, z, yaw, progress } = sample;
          track.push({ t, x, y, z, yaw, progress });
        }
        bestRun = {
          durationSec: run.durationSec,
          completed: run.completed,
          progress: run.progress,
          samples: track,
        };
        return true;
      } catch {
        return false;
      }
    },
    resetCurrentRun,
  };
}
