// ---------------------------------------------------------------------------
// Deterministic audio track analysis (beats / drops / silence)
// ---------------------------------------------------------------------------

import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

import {
  type AudioAnalysis,
  AudioAnalysisSchema,
  type AudioFrameEnergyEnvelope,
  type AudioSilenceRange,
  type BpmCandidate,
  type MusicSection,
  type MusicSectionRole,
} from "../contracts/index.js";
import type { IVideoWorkspace } from "../interfaces.js";
import { resolveContainedPath } from "../paths.js";
import { resolveRuntimeToolCommand } from "../pluginRegistry.js";
import { probeAudioDurationSec, sanitizeAssetFileStem } from "./pcmWav.js";
import type { TempoEstimationResult } from "./types.js";

const ANALYSIS_SAMPLE_RATE = 16_000;

function decodeMonoPcm16k(audioPath: string): Int16Array {
  const raw = execFileSync(
    resolveRuntimeToolCommand("ffmpeg", "ffmpeg"),
    [
      "-hide_banner",
      "-nostdin",
      "-v",
      "error",
      "-i",
      audioPath,
      "-ac",
      "1",
      "-ar",
      String(ANALYSIS_SAMPLE_RATE),
      "-f",
      "s16le",
      "pipe:1",
    ],
    {
      encoding: "buffer",
      maxBuffer: 64 * 1024 * 1024,
      windowsHide: true,
      stdio: ["ignore", "pipe", "pipe"],
      timeout: 120_000,
    },
  );
  const buffer = Buffer.isBuffer(raw) ? raw : Buffer.from(raw);
  const sampleCount = Math.floor(buffer.length / 2);
  const samples = new Int16Array(sampleCount);
  for (let i = 0; i < sampleCount; i++) {
    samples[i] = buffer.readInt16LE(i * 2);
  }
  return samples;
}

function computeFrameRms(samples: Int16Array, fps: number): number[] {
  const totalFrames = Math.max(1, Math.ceil((samples.length / ANALYSIS_SAMPLE_RATE) * fps));
  const rms: number[] = new Array(totalFrames);
  for (let frame = 0; frame < totalFrames; frame++) {
    const start = Math.min(samples.length, Math.floor((frame * ANALYSIS_SAMPLE_RATE) / fps));
    const end = Math.min(samples.length, Math.floor(((frame + 1) * ANALYSIS_SAMPLE_RATE) / fps));
    if (end <= start) {
      rms[frame] = 0;
      continue;
    }
    let sumSquares = 0;
    for (let i = start; i < end; i++) {
      const value = samples[i]!;
      sumSquares += value * value;
    }
    rms[frame] = Math.sqrt(sumSquares / (end - start)) / 32768;
  }
  return rms;
}

function rollingMean(values: number[], radius: number): number[] {
  const count = values.length;
  const prefix = new Float64Array(count + 1);
  for (let i = 0; i < count; i++) {
    prefix[i + 1] = prefix[i]! + values[i]!;
  }
  const means: number[] = new Array(count);
  for (let i = 0; i < count; i++) {
    const lo = Math.max(0, i - radius);
    const hi = Math.min(count - 1, i + radius);
    means[i] = (prefix[hi + 1]! - prefix[lo]!) / (hi - lo + 1);
  }
  return means;
}

function fftRadix2(re: Float64Array, im: Float64Array): void {
  const n = re.length;
  let j = 0;
  for (let i = 1; i < n; i++) {
    let bit = n >> 1;
    for (; j & bit; bit >>= 1) j ^= bit;
    j ^= bit;
    if (i < j) {
      const tmpR = re[i]!;
      re[i] = re[j]!;
      re[j] = tmpR;
      const tmpI = im[i]!;
      im[i] = im[j]!;
      im[j] = tmpI;
    }
  }
  for (let len = 2; len <= n; len <<= 1) {
    const half = len >> 1;
    const angle = (-2 * Math.PI) / len;
    const wCos = Math.cos(angle);
    const wSin = Math.sin(angle);
    for (let i = 0; i < n; i += len) {
      let curCos = 1;
      let curSin = 0;
      for (let k = 0; k < half; k++) {
        const evenIdx = i + k;
        const oddIdx = evenIdx + half;
        const tRe = curCos * re[oddIdx]! - curSin * im[oddIdx]!;
        const tIm = curCos * im[oddIdx]! + curSin * re[oddIdx]!;
        re[oddIdx] = re[evenIdx]! - tRe;
        im[oddIdx] = im[evenIdx]! - tIm;
        re[evenIdx] = re[evenIdx]! + tRe;
        im[evenIdx] = im[evenIdx]! + tIm;
        const nextCos = curCos * wCos - curSin * wSin;
        curSin = curCos * wSin + curSin * wCos;
        curCos = nextCos;
      }
    }
  }
}

function sampleEnvelopeAt(envelope: Float64Array, pos: number): number {
  if (pos < 0 || pos >= envelope.length) return 0;
  const lo = Math.floor(pos);
  const hi = Math.min(envelope.length - 1, lo + 1);
  const frac = pos - lo;
  return envelope[lo]! * (1 - frac) + envelope[hi]! * frac;
}

/**
 * Pure TypeScript multi-band weighted spectral flux + autocorrelation/comb-filter
 * tempo estimator with phase-aligned regular beat grid fitting.
 */
export function estimateTempoFromSamples(
  samples: Int16Array,
  sampleRate: number,
  fps: number,
  sensitivity = 1.35,
): TempoEstimationResult {
  const durationSec = samples.length / Math.max(1, sampleRate);
  if (samples.length < 256 || durationSec <= 0) {
    return {
      estimatedBpm: 0,
      bpmConfidence: 0,
      bpmCandidates: [],
      beatPhaseSec: 0,
      beatGridFrames: [],
      beatFrames: [],
      dropFrames: [],
      analysisMethod: "multiband_spectral_flux_comb",
    };
  }

  const fftSize = 512;
  const hopSize = Math.max(128, Math.round(sampleRate / 100)); // ~100 Hz onset envelope
  const envRate = sampleRate / hopSize;
  const frameCount = Math.max(1, Math.floor((samples.length - fftSize) / hopSize) + 1);
  const hann = new Float64Array(fftSize);
  for (let i = 0; i < fftSize; i++) {
    hann[i] = 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / (fftSize - 1));
  }

  const binHz = sampleRate / fftSize;
  const lowEnd = Math.min(fftSize / 2 - 1, Math.max(2, Math.round(180 / binHz)));
  const midEnd = Math.min(fftSize / 2 - 1, Math.max(lowEnd + 1, Math.round(2000 / binHz)));
  const highEnd = Math.min(fftSize / 2 - 1, Math.max(midEnd + 1, Math.round(6000 / binHz)));
  const lowStart = Math.max(1, Math.round(40 / binHz));

  const re = new Float64Array(fftSize);
  const im = new Float64Array(fftSize);
  const prevMag = new Float64Array(fftSize / 2);
  const rawFlux = new Float64Array(frameCount);
  const lowEnergy = new Float64Array(frameCount);
  let maxRawFlux = 0;

  for (let t = 0; t < frameCount; t++) {
    const start = t * hopSize;
    for (let i = 0; i < fftSize; i++) {
      const s = start + i < samples.length ? samples[start + i]! / 32768 : 0;
      re[i] = s * hann[i]!;
      im[i] = 0;
    }
    fftRadix2(re, im);

    let lowFlux = 0;
    let midFlux = 0;
    let highFlux = 0;
    let lowSum = 0;
    for (let b = lowStart; b <= highEnd; b++) {
      const mag = Math.hypot(re[b]!, im[b]!);
      const comp = Math.log1p(10 * mag);
      const diff = t === 0 ? 0 : Math.max(0, comp - prevMag[b]!);
      prevMag[b] = comp;
      if (b <= lowEnd) {
        lowFlux += diff;
        lowSum += mag * mag;
      } else if (b <= midEnd) {
        midFlux += diff;
      } else {
        highFlux += diff;
      }
    }
    const lowNorm = lowFlux / Math.max(1, lowEnd - lowStart + 1);
    const midNorm = midFlux / Math.max(1, midEnd - lowEnd);
    const highNorm = highFlux / Math.max(1, highEnd - midEnd);
    const weighted = 0.55 * lowNorm + 0.3 * midNorm + 0.15 * highNorm;
    rawFlux[t] = weighted;
    lowEnergy[t] = Math.sqrt(lowSum / Math.max(1, lowEnd - lowStart + 1));
    if (weighted > maxRawFlux) maxRawFlux = weighted;
  }

  const rms = computeFrameRms(samples, fps);
  let maxRms = 0;
  for (const r of rms) {
    if (r > maxRms) maxRms = r;
  }
  if (maxRawFlux <= 1e-5 || maxRms <= 1e-4) {
    return {
      estimatedBpm: 0,
      bpmConfidence: 0,
      bpmCandidates: [],
      beatPhaseSec: 0,
      beatGridFrames: [],
      beatFrames: [],
      dropFrames: [],
      analysisMethod: "multiband_spectral_flux_comb",
    };
  }

  // Adaptive local mean subtraction sharpens percussive transients against sustained pads.
  const fluxArr = Array.from(rawFlux);
  const fluxBaseline = rollingMean(fluxArr, Math.max(6, Math.round(envRate * 0.15)));
  const onset = new Float64Array(frameCount);
  let maxOnset = 0;
  for (let t = 0; t < frameCount; t++) {
    const val = Math.max(0, rawFlux[t]! - 0.65 * fluxBaseline[t]!);
    onset[t] = val;
    if (val > maxOnset) maxOnset = val;
  }
  if (maxOnset <= 1e-5) {
    return {
      estimatedBpm: 0,
      bpmConfidence: 0,
      bpmCandidates: [],
      beatPhaseSec: 0,
      beatGridFrames: [],
      beatFrames: [],
      dropFrames: [],
      analysisMethod: "multiband_spectral_flux_comb",
    };
  }
  for (let t = 0; t < frameCount; t++) onset[t] = onset[t]! / maxOnset;

  // Compute onset autocorrelation once across lags covering 60..200 BPM (+ harmonics up to 4s).
  const maxLag = Math.min(frameCount - 1, Math.round(envRate * 4.0));
  const minLag = Math.max(8, Math.round((60 / 205) * envRate));
  const acf = new Float64Array(maxLag + 1);
  let maxAcf = 0;
  for (let lag = minLag; lag <= maxLag; lag++) {
    let sum = 0;
    const count = frameCount - lag;
    for (let t = 0; t < count; t++) {
      sum += onset[t]! * onset[t + lag]!;
    }
    const norm = count > 0 ? sum / count : 0;
    acf[lag] = norm;
    if (norm > maxAcf) maxAcf = norm;
  }
  if (maxAcf > 0) {
    for (let lag = minLag; lag <= maxLag; lag++) acf[lag] = acf[lag]! / maxAcf;
  }

  const scoreBpmComb = (bpm: number): { score: number; phaseFrame: number; acfScore: number } => {
    const period = (60 / bpm) * envRate;
    const acfScore =
      0.5 * sampleEnvelopeAt(acf, period) +
      0.28 * sampleEnvelopeAt(acf, period * 2) +
      0.14 * sampleEnvelopeAt(acf, period * 3) +
      0.08 * sampleEnvelopeAt(acf, period * 4);
    // Gentle prior centered around 128 BPM to discourage extreme octave aliasing without suppressing 154 BPM.
    const prior = Math.exp(-0.5 * (Math.log2(bpm / 128) / 0.72) ** 2);
    // Sweep candidate phase in 0.5-frame steps using ±1-frame local peak matching.
    let bestComb = 0;
    let bestPhase = 0;
    const step = Math.max(0.5, period / 80);
    for (let phase = 0; phase < period; phase += step) {
      let sum = 0;
      let beats = 0;
      for (let pos = phase; pos < frameCount; pos += period) {
        const idx = Math.round(pos);
        let localMax = onset[Math.min(frameCount - 1, Math.max(0, idx))]!;
        if (idx > 0 && onset[idx - 1]! > localMax) localMax = onset[idx - 1]!;
        if (idx + 1 < frameCount && onset[idx + 1]! > localMax) localMax = onset[idx + 1]!;
        sum += localMax;
        beats++;
      }
      const meanHit = beats > 0 ? sum / beats : 0;
      if (meanHit > bestComb) {
        bestComb = meanHit;
        bestPhase = phase;
      }
    }
    const rawScore = (0.62 * bestComb + 0.38 * acfScore) * (0.86 + 0.14 * prior);
    return { score: rawScore, phaseFrame: bestPhase, acfScore };
  };

  // Coarse sweep (60..200 BPM, step 1 BPM), then fine sweep (±1.5 BPM, step 0.25 BPM) around top peaks.
  const coarse: Array<{ bpm: number; score: number; phaseFrame: number }> = [];
  for (let bpm = 60; bpm <= 200; bpm += 1) {
    const { score, phaseFrame } = scoreBpmComb(bpm);
    coarse.push({ bpm, score, phaseFrame });
  }
  coarse.sort((a, b) => b.score - a.score);

  const peaks: Array<{ bpm: number; score: number; phaseFrame: number }> = [];
  for (const item of coarse) {
    if (peaks.every((p) => Math.abs(p.bpm - item.bpm) >= 3)) {
      peaks.push(item);
      if (peaks.length >= 6) break;
    }
  }
  const refined: Array<{ bpm: number; score: number; phaseFrame: number }> = [];
  for (const peak of peaks) {
    let best = peak;
    for (
      let bpm = Math.max(55, peak.bpm - 1.5);
      bpm <= Math.min(205, peak.bpm + 1.5);
      bpm += 0.25
    ) {
      const candidate = scoreBpmComb(bpm);
      if (candidate.score > best.score) {
        best = {
          bpm: Math.round(bpm * 100) / 100,
          score: candidate.score,
          phaseFrame: candidate.phaseFrame,
        };
      }
    }
    if (refined.every((r) => Math.abs(r.bpm - best.bpm) >= 2)) {
      refined.push(best);
    }
  }
  refined.sort((a, b) => b.score - a.score);
  let top = refined[0]!;
  if (top.bpm < 102 && top.bpm * 2 <= 205) {
    const doubleBpm = Math.round(top.bpm * 2 * 100) / 100;
    const doubleRes = scoreBpmComb(doubleBpm);
    const period = (60 / top.bpm) * envRate;
    const meanOnset = (start: number): number => {
      let sum = 0;
      let beats = 0;
      for (let pos = start; pos < onset.length; pos += period) {
        const idx = Math.min(onset.length - 1, Math.round(pos));
        sum += Math.max(onset[idx - 1] ?? 0, onset[idx]!, onset[idx + 1] ?? 0);
        beats++;
      }
      return beats > 0 ? sum / beats : 0;
    };
    // Loud alternating beats can win the comb at half the underlying tempo.
    const mainMean = meanOnset(top.phaseFrame);
    const midMean = meanOnset(top.phaseFrame + period * 0.5);
    if (midMean >= 0.48 * mainMean && doubleRes.score >= 0.78 * top.score) {
      top = {
        bpm: doubleBpm,
        score: Math.max(doubleRes.score, top.score * 1.02),
        phaseFrame: doubleRes.phaseFrame,
      };
    }
  }
  const bestScore = Math.max(1e-6, top.score);
  const estimatedBpm = Math.round(top.bpm * 100) / 100;
  const secondScore = refined[1]?.score ?? 0;
  const margin = Math.max(0, Math.min(1, (bestScore - secondScore) / bestScore));
  const bpmConfidence =
    Math.round(Math.max(0.25, Math.min(0.99, 0.55 * bestScore + 0.45 * Math.sqrt(margin))) * 1000) /
    1000;

  const bpmCandidates: BpmCandidate[] = [
    { bpm: estimatedBpm, confidence: bpmConfidence, ratioLabel: "1x" },
  ];
  const harmonicSpecs: Array<{ mult: number; label: string }> = [
    { mult: 0.5, label: "0.5x" },
    { mult: 2, label: "2x" },
    { mult: 2 / 3, label: "2/3x" },
    { mult: 1.5, label: "3/2x" },
  ];
  for (const spec of harmonicSpecs) {
    const hBpm = Math.round(estimatedBpm * spec.mult * 100) / 100;
    if (hBpm < 50 || hBpm > 260) continue;
    const hScore = scoreBpmComb(hBpm).score;
    const hConf =
      Math.round(Math.max(0.05, Math.min(0.98, (hScore / bestScore) * bpmConfidence)) * 1000) /
      1000;
    if (bpmCandidates.every((c) => Math.abs(c.bpm - hBpm) >= 2)) {
      bpmCandidates.push({ bpm: hBpm, confidence: hConf, ratioLabel: spec.label });
    }
  }
  bpmCandidates.sort((a, b) => b.confidence - a.confidence);

  // Regular beat grid across the entire track duration using fitted phase.
  const periodSec = 60 / estimatedBpm;
  let beatPhaseSec = Math.round(((top.phaseFrame / envRate) % periodSec) * 10000) / 10000;
  if (beatPhaseSec < 0) beatPhaseSec = 0;
  const maxVideoFrame = Math.max(0, Math.ceil(durationSec * fps));
  const beatGridFrames: number[] = [];
  for (let t = beatPhaseSec; t < durationSec; t += periodSec) {
    const f = Math.round(t * fps);
    if (f >= 0 && f <= maxVideoFrame && beatGridFrames.at(-1) !== f) {
      beatGridFrames.push(f);
    }
  }

  // Onset-detected beat frames mapped to video fps (snapped using multi-band flux peaks).
  const onsetArr = Array.from(onset);
  const localMean = rollingMean(onsetArr, Math.max(8, Math.round(envRate * 0.55)));
  const minEnvSpacing = Math.max(12, Math.round(envRate * Math.min(0.28, periodSec * 0.6)));
  const peakCandidates: Array<{ envFrame: number; score: number }> = [];
  for (let t = 0; t < frameCount; t++) {
    const val = onset[t]!;
    if (val <= 0.14) continue;
    const prev = t > 0 ? onset[t - 1]! : 0;
    const next = t + 1 < frameCount ? onset[t + 1]! : 0;
    if (val < prev || val < next) continue;
    if (val < Math.max(0.16, localMean[t]! * sensitivity)) continue;
    peakCandidates.push({ envFrame: t, score: val });
  }
  peakCandidates.sort((a, b) => b.score - a.score || a.envFrame - b.envFrame);
  const acceptedEnv: number[] = [];
  for (const c of peakCandidates) {
    if (acceptedEnv.every((prev) => Math.abs(prev - c.envFrame) >= minEnvSpacing)) {
      acceptedEnv.push(c.envFrame);
    }
  }
  acceptedEnv.sort((a, b) => a - b);
  const detectedBeatFrames = [
    ...new Set(
      acceptedEnv.map((envFrame) =>
        Math.min(maxVideoFrame, Math.round((envFrame / envRate) * fps)),
      ),
    ),
  ].sort((a, b) => a - b);
  const beatFrames = detectedBeatFrames.length >= 2 ? detectedBeatFrames : beatGridFrames;

  // Enhanced drop detection combining full-band RMS jump and low-band bass/kick energy jump.
  const rmsDrops = detectDropFrames(rms, fps);
  const lowVideoFrames: number[] = new Array(rms.length).fill(0);
  const lowVideoCounts: number[] = new Array(rms.length).fill(0);
  for (let t = 0; t < frameCount; t++) {
    const vf = Math.min(rms.length - 1, Math.floor((t / envRate) * fps));
    lowVideoFrames[vf] = lowVideoFrames[vf]! + lowEnergy[t]!;
    lowVideoCounts[vf] = lowVideoCounts[vf]! + 1;
  }
  for (let vf = 0; vf < lowVideoFrames.length; vf++) {
    if (lowVideoCounts[vf]! > 0) lowVideoFrames[vf] = lowVideoFrames[vf]! / lowVideoCounts[vf]!;
  }
  const lowDrops = detectDropFrames(lowVideoFrames, fps, 2.0);
  const mergedDrops: number[] = [];
  const dropSpacing = Math.max(1, Math.round(fps * 2));
  for (const d of [...rmsDrops, ...lowDrops].sort((a, b) => a - b)) {
    if (mergedDrops.every((prev) => Math.abs(prev - d) >= dropSpacing)) {
      mergedDrops.push(d);
    }
  }

  return {
    estimatedBpm,
    bpmConfidence,
    bpmCandidates,
    beatPhaseSec,
    beatGridFrames,
    beatFrames,
    dropFrames: mergedDrops,
    analysisMethod: "multiband_spectral_flux_comb",
  };
}

function detectDropFrames(rms: number[], fps: number, ratioThreshold = 2.2): number[] {
  const count = rms.length;
  const windowFrames = Math.max(1, Math.round(fps * 0.5));
  if (count < windowFrames * 2) return [];
  const sorted = [...rms].sort((a, b) => a - b);
  const medianRms = sorted[Math.floor(sorted.length / 2)] ?? 0;
  const minPost = Math.max(medianRms, 1e-4);
  const candidates: Array<{ frame: number; score: number }> = [];
  for (let i = windowFrames; i + windowFrames <= count; i++) {
    let preSum = 0;
    for (let k = i - windowFrames; k < i; k++) preSum += rms[k]!;
    let postSum = 0;
    for (let k = i; k < i + windowFrames; k++) postSum += rms[k]!;
    const preEnergy = preSum / windowFrames;
    const postEnergy = postSum / windowFrames;
    if (postEnergy < minPost) continue;
    if (postEnergy < preEnergy * ratioThreshold) continue;
    candidates.push({
      frame: i,
      score: preEnergy > 1e-6 ? postEnergy / preEnergy : postEnergy * 1000,
    });
  }
  const minSpacing = Math.max(1, Math.round(fps * 2));
  candidates.sort((a, b) => b.score - a.score || a.frame - b.frame);
  const accepted: number[] = [];
  for (const candidate of candidates) {
    if (accepted.every((frame) => Math.abs(frame - candidate.frame) >= minSpacing)) {
      accepted.push(candidate.frame);
    }
  }
  return accepted.sort((a, b) => a - b);
}

function parseSilenceRanges(stderr: string, fps: number, durationSec: number): AudioSilenceRange[] {
  const ranges: AudioSilenceRange[] = [];
  const maxFrame = Math.max(1, Math.ceil(durationSec * fps));
  const toFrame = (seconds: number): number =>
    Math.max(0, Math.min(maxFrame, Math.round(seconds * fps)));
  const numberPattern = "(-?[0-9]*\\.?[0-9]+(?:[eE][+-]?[0-9]+)?)";
  let pendingStart: number | undefined;

  const pushRange = (startSecRaw: number, endSecRaw: number): void => {
    const startSec = Math.max(0, Math.min(durationSec, startSecRaw));
    const endSec = Math.max(startSec, Math.min(durationSec, Math.max(0, endSecRaw)));
    if (endSec <= startSec) return;
    ranges.push({
      startSec,
      endSec,
      startFrame: toFrame(startSec),
      endFrame: toFrame(endSec),
    });
  };

  for (const line of stderr.split(/\r?\n/)) {
    const startMatch = new RegExp(`silence_start:\\s*${numberPattern}`).exec(line);
    if (startMatch) {
      const value = Number(startMatch[1]);
      if (Number.isFinite(value)) pendingStart = Math.max(0, value);
    }
    const endMatch = new RegExp(`silence_end:\\s*${numberPattern}`).exec(line);
    if (endMatch) {
      const endValue = Number(endMatch[1]);
      if (!Number.isFinite(endValue)) continue;
      let startValue: number;
      if (pendingStart !== undefined) {
        startValue = pendingStart;
      } else {
        const durationMatch = new RegExp(`silence_duration:\\s*${numberPattern}`).exec(line);
        const durationValue = durationMatch ? Number(durationMatch[1]) : 0;
        startValue = Math.max(0, endValue - (Number.isFinite(durationValue) ? durationValue : 0));
      }
      pendingStart = undefined;
      pushRange(startValue, endValue);
    }
  }
  if (pendingStart !== undefined) {
    pushRange(pendingStart, durationSec);
  }
  return ranges;
}

function detectSilenceRanges(
  audioPath: string,
  fps: number,
  durationSec: number,
): AudioSilenceRange[] {
  const result = spawnSync(
    resolveRuntimeToolCommand("ffmpeg", "ffmpeg"),
    [
      "-hide_banner",
      "-nostdin",
      "-i",
      audioPath,
      "-af",
      "silencedetect=n=-45dB:d=0.25",
      "-f",
      "null",
      "-",
    ],
    {
      encoding: "utf8",
      windowsHide: true,
      stdio: ["ignore", "ignore", "pipe"],
      timeout: 120_000,
      maxBuffer: 16 * 1024 * 1024,
    },
  );
  if (result.error) throw result.error;
  const stderr = typeof result.stderr === "string" ? result.stderr : "";
  if (result.status !== 0 && !stderr.includes("silence_")) {
    throw new Error(
      `FFmpeg silencedetect failed for '${audioPath}' (exit ${result.signal ?? result.status}): ${stderr.trim()}`,
    );
  }
  return parseSilenceRanges(stderr, fps, durationSec);
}

function percentileValue(values: readonly number[], p: number): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const idx = Math.max(0, Math.min(sorted.length - 1, Math.floor((sorted.length - 1) * p)));
  return sorted[idx]!;
}

function round3(value: number): number {
  return Math.round(value * 1000) / 1000;
}

/**
 * Extracts per-frame multi-band energy envelopes (kick 30-160Hz, vocal 300-3400Hz,
 * hihat 4-12kHz, broadband rms) and deterministic musical section segmentation.
 */
export function extractAudioStructureFromSamples(
  samples: Int16Array,
  sampleRate: number,
  fps: number,
  tempo: TempoEstimationResult,
): {
  frameEnergyEnvelope: AudioFrameEnergyEnvelope;
  sections: MusicSection[];
  estimatedRmsLufs?: number;
} {
  const durationSec = samples.length / Math.max(1, sampleRate);
  const totalVideoFrames = Math.max(1, Math.round(durationSec * fps));
  if (samples.length < 256 || durationSec <= 0) {
    return {
      frameEnergyEnvelope: {
        fps,
        kick: [0],
        vocal: [0],
        hihat: [0],
        rms: [0],
      },
      sections: [
        {
          id: "sec-1",
          role: "intro",
          startFrame: 0,
          endFrame: totalVideoFrames,
          targetEnergy: 2,
          recommendedBeatsPerCut: [4, 8],
        },
      ],
    };
  }

  const fftSize = 512;
  const hann = new Float64Array(fftSize);
  for (let i = 0; i < fftSize; i++) {
    hann[i] = 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / (fftSize - 1));
  }
  const binHz = sampleRate / fftSize;
  const nyquistBin = fftSize / 2 - 1;
  const kickStart = Math.max(1, Math.floor(30 / binHz));
  const kickEnd = Math.min(nyquistBin, Math.max(kickStart, Math.ceil(160 / binHz)));
  const vocalStart = Math.min(nyquistBin, Math.max(kickEnd + 1, Math.floor(300 / binHz)));
  const vocalEnd = Math.min(nyquistBin, Math.max(vocalStart, Math.ceil(3400 / binHz)));
  const hihatStart = Math.min(nyquistBin, Math.max(vocalEnd + 1, Math.floor(4000 / binHz)));
  const hihatEnd = Math.min(nyquistBin, Math.max(hihatStart, Math.ceil(12000 / binHz)));

  const re = new Float64Array(fftSize);
  const im = new Float64Array(fftSize);
  const rawKick: number[] = new Array(totalVideoFrames).fill(0);
  const rawVocal: number[] = new Array(totalVideoFrames).fill(0);
  const rawHihat: number[] = new Array(totalVideoFrames).fill(0);
  const rawRms: number[] = new Array(totalVideoFrames).fill(0);
  let totalSq = 0;

  for (let vf = 0; vf < totalVideoFrames; vf++) {
    const centerSample = Math.floor(((vf + 0.5) / fps) * sampleRate);
    const startSample = Math.max(0, Math.min(samples.length - 1, centerSample - fftSize / 2));
    let sq = 0;
    let count = 0;
    for (let i = 0; i < fftSize; i++) {
      const idx = startSample + i;
      const s = idx < samples.length ? samples[idx]! / 32768 : 0;
      if (idx < samples.length) {
        sq += s * s;
        count++;
      }
      re[i] = s * hann[i]!;
      im[i] = 0;
    }
    const frameRms = count > 0 ? Math.sqrt(sq / count) : 0;
    rawRms[vf] = frameRms;
    totalSq += frameRms * frameRms;
    fftRadix2(re, im);

    let kSum = 0;
    for (let b = kickStart; b <= kickEnd; b++) kSum += Math.hypot(re[b]!, im[b]!);
    let vSum = 0;
    for (let b = vocalStart; b <= vocalEnd; b++) vSum += Math.hypot(re[b]!, im[b]!);
    let hSum = 0;
    for (let b = hihatStart; b <= hihatEnd; b++) hSum += Math.hypot(re[b]!, im[b]!);
    rawKick[vf] = kSum / Math.max(1, kickEnd - kickStart + 1);
    rawVocal[vf] = vSum / Math.max(1, vocalEnd - vocalStart + 1);
    rawHihat[vf] = hSum / Math.max(1, hihatEnd - hihatStart + 1);
  }

  const normArray = (arr: readonly number[]): number[] => {
    const ref = Math.max(1e-5, percentileValue(arr, 0.98));
    return arr.map((v) => round3(Math.max(0, Math.min(1, v / ref))));
  };
  const kick = normArray(rawKick);
  const vocal = normArray(rawVocal);
  const hihat = normArray(rawHihat);
  const rms = normArray(rawRms);
  const overallRms = Math.sqrt(totalSq / Math.max(1, totalVideoFrames));
  const estimatedRmsLufs =
    overallRms > 1e-6 ? Math.round((20 * Math.log10(overallRms) - 0.7) * 10) / 10 : undefined;

  // Build musical window boundaries aligned to ~2.5s bars or beatGridFrames.
  const beatGrid = tempo.beatGridFrames.length >= 4 ? tempo.beatGridFrames : tempo.beatFrames;
  const barFrames =
    tempo.estimatedBpm >= 60
      ? Math.max(Math.round(fps * 1.5), Math.round((60 / tempo.estimatedBpm) * 8 * fps))
      : Math.round(fps * 2.5);
  const snapToGrid = (f: number): number => {
    if (beatGrid.length === 0) return f;
    let best = f;
    let bestD = Math.round(fps * 0.45);
    for (const b of beatGrid) {
      const d = Math.abs(b - f);
      if (d < bestD) {
        bestD = d;
        best = b;
      }
    }
    return best;
  };

  const splitPoints = new Set<number>([0, totalVideoFrames]);
  const minWindow = Math.max(Math.round(fps * 1.25), 15);
  for (const dropFrame of tempo.dropFrames) {
    if (dropFrame >= minWindow && totalVideoFrames - dropFrame >= minWindow) {
      splitPoints.add(snapToGrid(dropFrame));
      const preDropStart = snapToGrid(Math.max(0, dropFrame - Math.round(fps * 2.2)));
      if (preDropStart >= minWindow && dropFrame - preDropStart >= Math.round(fps * 1.0)) {
        splitPoints.add(preDropStart);
      }
    }
  }
  const openCut = snapToGrid(Math.min(totalVideoFrames, Math.round(fps * 2.8)));
  if (openCut >= minWindow && totalVideoFrames - openCut >= minWindow) {
    splitPoints.add(openCut);
  }
  const outroCut = snapToGrid(Math.max(0, totalVideoFrames - Math.round(fps * 2.5)));
  if (outroCut >= minWindow && totalVideoFrames - outroCut >= Math.round(fps * 1.0)) {
    splitPoints.add(outroCut);
  }
  for (let cursor = barFrames; cursor < totalVideoFrames - minWindow; cursor += barFrames) {
    splitPoints.add(snapToGrid(cursor));
  }

  // Merge overly narrow splits so every segment has meaningful duration.
  const rawBounds = [...splitPoints].sort((a, b) => a - b);
  const bounds: number[] = [0];
  for (let i = 1; i < rawBounds.length; i++) {
    const pt = rawBounds[i]!;
    if (pt === totalVideoFrames) {
      if (totalVideoFrames - bounds.at(-1)! < Math.round(fps * 0.8) && bounds.length > 1) {
        bounds[bounds.length - 1] = totalVideoFrames;
      } else if (pt > bounds.at(-1)!) {
        bounds.push(pt);
      }
      break;
    }
    if (pt - bounds.at(-1)! >= Math.round(fps * 1.2)) {
      bounds.push(pt);
    }
  }
  if (bounds.at(-1)! < totalVideoFrames) bounds.push(totalVideoFrames);

  const rawRmsDb = rawRms.map((v) => 20 * Math.log10(Math.max(v, 1e-5)));
  const medianDb = percentileValue(rawRmsDb, 0.5);
  const p70Db = percentileValue(rawRmsDb, 0.7);
  const sliceMean = (arr: readonly number[], s: number, e: number): number => {
    let sum = 0;
    const len = Math.max(1, e - s);
    for (let i = s; i < e; i++) sum += arr[i] ?? 0;
    return sum / len;
  };

  interface RawSegment {
    startFrame: number;
    endFrame: number;
    meanDb: number;
    kickMean: number;
    vocalMean: number;
    hihatMean: number;
    hasDropNearStart: boolean;
    role: MusicSectionRole;
    targetEnergy: number;
    recommendedBeatsPerCut: [number, number];
  }

  const segs: RawSegment[] = [];
  for (let i = 0; i < bounds.length - 1; i++) {
    const startFrame = bounds[i]!;
    const endFrame = bounds[i + 1]!;
    if (endFrame <= startFrame) continue;
    const meanDb = Math.round(sliceMean(rawRmsDb, startFrame, endFrame) * 100) / 100;
    const kickMean = round3(sliceMean(kick, startFrame, endFrame));
    const vocalMean = round3(sliceMean(vocal, startFrame, endFrame));
    const hihatMean = round3(sliceMean(hihat, startFrame, endFrame));
    const hasDropNearStart = tempo.dropFrames.some(
      (d) => d >= startFrame - Math.round(fps * 0.6) && d <= startFrame + Math.round(fps * 1.2),
    );
    segs.push({
      startFrame,
      endFrame,
      meanDb,
      kickMean,
      vocalMean,
      hihatMean,
      hasDropNearStart,
      role: "verse",
      targetEnergy: 3,
      recommendedBeatsPerCut: [4, 8],
    });
  }

  for (let i = 0; i < segs.length; i++) {
    const seg = segs[i]!;
    const next = segs[i + 1];
    const isFirst = i === 0;
    const isLast = i === segs.length - 1 && segs.length >= 2;
    if (isFirst) {
      if (seg.meanDb >= medianDb - 2.0 || seg.kickMean >= 0.45) {
        seg.role = "cold_open";
        seg.targetEnergy = 4;
        seg.recommendedBeatsPerCut = [1, 4];
      } else {
        seg.role = "intro";
        seg.targetEnergy = 2;
        seg.recommendedBeatsPerCut = [4, 8];
      }
      continue;
    }
    if (isLast && seg.meanDb <= medianDb - 3.5) {
      seg.role = "outro";
      seg.targetEnergy = 2;
      seg.recommendedBeatsPerCut = [4, 8];
      continue;
    }
    const followedByBigJump =
      next !== undefined &&
      (next.hasDropNearStart || next.meanDb - seg.meanDb >= 2.2) &&
      (seg.meanDb <= medianDb - 1.2 || seg.kickMean < 0.35);
    if (followedByBigJump) {
      seg.role = "pre_drop";
      seg.targetEnergy = 2;
      seg.recommendedBeatsPerCut = [2, 4];
      continue;
    }
    if (
      seg.hasDropNearStart ||
      (i > 0 && seg.meanDb - segs[i - 1]!.meanDb >= 2.2 && seg.meanDb >= medianDb)
    ) {
      seg.role = "drop";
      seg.targetEnergy = 5;
      seg.recommendedBeatsPerCut = [0.5, 2];
      continue;
    }
    if (seg.meanDb >= p70Db && (seg.vocalMean >= 0.45 || seg.hihatMean >= 0.35)) {
      seg.role = "chorus";
      seg.targetEnergy = seg.meanDb >= p70Db + 1.0 ? 5 : 4;
      seg.recommendedBeatsPerCut = [1, 4];
      continue;
    }
    seg.role = "verse";
    seg.targetEnergy = 3;
    seg.recommendedBeatsPerCut = [4, 8];
  }

  // Merge adjacent segments that share the same role (except distinct cold_open/drop hits).
  const merged: Required<MusicSection>[] = [];
  for (const seg of segs) {
    const prev = merged.at(-1);
    if (prev && prev.role === seg.role && seg.role !== "drop") {
      prev.endFrame = seg.endFrame;
      prev.targetEnergy = Math.max(prev.targetEnergy, seg.targetEnergy);
      prev.meanRmsDb =
        prev.meanRmsDb !== undefined
          ? Math.round(((prev.meanRmsDb + seg.meanDb) / 2) * 100) / 100
          : seg.meanDb;
      prev.lowBandMean =
        prev.lowBandMean !== undefined
          ? round3((prev.lowBandMean + seg.kickMean) / 2)
          : seg.kickMean;
    } else {
      merged.push({
        id: `sec-${merged.length + 1}-${seg.role}`,
        role: seg.role,
        startFrame: seg.startFrame,
        endFrame: seg.endFrame,
        targetEnergy: seg.targetEnergy,
        recommendedBeatsPerCut: seg.recommendedBeatsPerCut,
        meanRmsDb: seg.meanDb,
        lowBandMean: seg.kickMean,
      });
    }
  }

  const MAX_ADAPTIVE_SECTIONS = 24;
  if (merged.length > MAX_ADAPTIVE_SECTIONS) {
    const isBookend = (role: MusicSectionRole) => role === "cold_open" || role === "outro";
    while (merged.length > MAX_ADAPTIVE_SECTIONS) {
      let bestIndex = -1;
      let bestPriority = Infinity;
      let bestScore = Infinity;
      for (let i = 0; i < merged.length - 1; i++) {
        const a = merged[i]!;
        const b = merged[i + 1]!;
        // Preserve bookends first, then drop boundaries, before comparing duration and energy.
        const priority =
          (isBookend(a.role) || isBookend(b.role) ? 2 : 0) +
          (a.role === "drop" || b.role === "drop" ? 1 : 0);
        const score = b.endFrame - a.startFrame + Math.abs(a.targetEnergy - b.targetEnergy) * 600;
        if (priority < bestPriority || (priority === bestPriority && score < bestScore)) {
          bestIndex = i;
          bestPriority = priority;
          bestScore = score;
        }
      }
      if (bestIndex < 0) break;

      const a = merged[bestIndex]!;
      const b = merged[bestIndex + 1]!;
      const aDuration = a.endFrame - a.startFrame;
      const bDuration = b.endFrame - b.startFrame;
      const totalDuration = aDuration + bDuration;
      const includesDrop = a.role === "drop" || b.role === "drop";
      const longer = aDuration >= bDuration ? a : b;
      const dominant =
        includesDrop && a.targetEnergy !== b.targetEnergy
          ? a.targetEnergy > b.targetEnergy
            ? a
            : b
          : longer;
      const meanRmsDb = (a.meanRmsDb * aDuration + b.meanRmsDb * bDuration) / totalDuration;
      const lowBandMean = (a.lowBandMean * aDuration + b.lowBandMean * bDuration) / totalDuration;
      merged.splice(bestIndex, 2, {
        id: dominant.id,
        role: dominant.role,
        startFrame: a.startFrame,
        endFrame: b.endFrame,
        targetEnergy: Math.max(a.targetEnergy, b.targetEnergy),
        meanRmsDb: Math.round(meanRmsDb * 100) / 100,
        lowBandMean: round3(lowBandMean),
        recommendedBeatsPerCut: includesDrop
          ? [
              Math.min(a.recommendedBeatsPerCut[0], b.recommendedBeatsPerCut[0]),
              Math.min(a.recommendedBeatsPerCut[1], b.recommendedBeatsPerCut[1]),
            ]
          : longer.recommendedBeatsPerCut,
      });
    }

    for (const [index, section] of merged.entries()) {
      section.id = `sec-${index + 1}-${section.role}`;
    }
  }

  return {
    frameEnergyEnvelope: { fps, kick, vocal, hihat, rms },
    sections: merged,
    estimatedRmsLufs,
  };
}

function measureTrackLoudnessStats(audioPath: string): {
  integratedLufs?: number;
  truePeakDbtp?: number;
} {
  try {
    const result = spawnSync(
      resolveRuntimeToolCommand("ffmpeg", "ffmpeg"),
      [
        "-hide_banner",
        "-nostdin",
        "-i",
        audioPath,
        "-af",
        "ebur128=peak=true:framelog=quiet",
        "-f",
        "null",
        "-",
      ],
      {
        encoding: "utf8",
        windowsHide: true,
        stdio: ["ignore", "ignore", "pipe"],
        timeout: 60_000,
        maxBuffer: 8 * 1024 * 1024,
      },
    );
    const stderr = typeof result.stderr === "string" ? result.stderr : "";
    const summaryStart = stderr.lastIndexOf("Summary:");
    if (summaryStart < 0) return {};
    const summary = stderr.slice(summaryStart);
    const integratedLufs = Number(/I:\s*([-+\d.]+)\s*LUFS/.exec(summary)?.[1]);
    const truePeakDbtp = Number(/Peak:\s*([-+\d.]+)\s*dBFS/.exec(summary)?.[1]);
    return {
      integratedLufs:
        Number.isFinite(integratedLufs) && integratedLufs > -70
          ? Math.round(integratedLufs * 10) / 10
          : undefined,
      truePeakDbtp: Number.isFinite(truePeakDbtp) ? truePeakDbtp : undefined,
    };
  } catch {
    return {};
  }
}

/**
 * Deterministically analyzes an audio asset for BPM, beat frames, energy drops and
 * silence ranges. `beatFrames` are derived purely from the decoded waveform (mono 16kHz
 * PCM) with no hardcoded codec/AAC priming offset, so snapping stays objective.
 */
/**
 * Computes a recommended `backgroundAudioVolume` gain from measured integrated LUFS
 * so music-only MVs using `music_preserve` land cleanly inside strict EBU R128 bounds
 * (-16.5 to -11.5 LUFS, targeting -13.8 LUFS) instead of narration-ducked 0.22 (-20+ LUFS).
 */
export function computeRecommendedMusicVolume(
  integratedLufs: number | undefined,
  targetLufs = -13.8,
  truePeakDbtp?: number,
): number {
  const lufsGain =
    integratedLufs !== undefined && Number.isFinite(integratedLufs)
      ? 10 ** ((targetLufs - integratedLufs) / 20)
      : 0.65;
  let gain = lufsGain;
  if (truePeakDbtp !== undefined && Number.isFinite(truePeakDbtp)) {
    const peakSafeGain = 10 ** ((-1.2 - truePeakDbtp) / 20);
    gain = Math.min(lufsGain, peakSafeGain);
  }
  const clamped = Math.max(0.35, Math.min(1, gain));
  return Math.round(clamped * 100) / 100;
}

/**
 * Analyzes an audio asset in a project to detect BPM, beat timestamps, energy
 * peaks/drops, musical sections, and silence ranges.
 */
export function analyzeAudioTrack(
  workspace: IVideoWorkspace,
  projectId: string,
  assetId: string,
  options?: { fps?: number; sensitivity?: number; includeEnvelope?: boolean },
): AudioAnalysis {
  const audioPath = workspace.resolveAssetAbsolutePath(projectId, assetId);
  const durationSec = probeAudioDurationSec(audioPath);
  const fps = Math.round(options?.fps ?? workspace.loadProject(projectId).storyboard.fps);
  if (!Number.isFinite(fps) || fps < 15 || fps > 60) {
    throw new RangeError(`Audio analysis fps must be between 15 and 60, got ${fps}`);
  }
  const sensitivity = options?.sensitivity ?? 1.35;
  if (!Number.isFinite(sensitivity) || sensitivity <= 0) {
    throw new RangeError("Audio analysis sensitivity must be a positive finite number");
  }

  const samples = decodeMonoPcm16k(audioPath);
  const tempo = estimateTempoFromSamples(samples, ANALYSIS_SAMPLE_RATE, fps, sensitivity);
  const structure = extractAudioStructureFromSamples(samples, ANALYSIS_SAMPLE_RATE, fps, tempo);
  const silenceRanges = detectSilenceRanges(audioPath, fps, durationSec);
  const { integratedLufs: measuredLufs, truePeakDbtp } = measureTrackLoudnessStats(audioPath);
  const integratedLufs = measuredLufs ?? structure.estimatedRmsLufs;
  const audioMasteringRecommendation: "broadcast_lufs14" | "music_preserve" =
    integratedLufs !== undefined && integratedLufs >= -12.5 && integratedLufs <= -6.0
      ? "music_preserve"
      : "broadcast_lufs14";
  const recommendedBackgroundVolume = computeRecommendedMusicVolume(
    integratedLufs,
    undefined,
    truePeakDbtp,
  );

  const safeAssetId = sanitizeAssetFileStem(assetId);
  const analysisRelativePath = `audio-analysis/${safeAssetId}.json`;
  const analysis = AudioAnalysisSchema.parse({
    assetId,
    durationSec,
    fps,
    estimatedBpm: tempo.estimatedBpm,
    bpmConfidence: tempo.bpmConfidence,
    bpmCandidates: tempo.bpmCandidates,
    beatPhaseSec: tempo.beatPhaseSec,
    beatGridFrames: tempo.beatGridFrames,
    analysisMethod: tempo.analysisMethod,
    beatFrames: tempo.beatFrames,
    dropFrames: tempo.dropFrames,
    sections: structure.sections,
    ...(options?.includeEnvelope !== false
      ? { frameEnergyEnvelope: structure.frameEnergyEnvelope }
      : {}),
    ...(integratedLufs !== undefined ? { integratedLufs } : {}),
    ...(truePeakDbtp !== undefined ? { truePeakDbtp } : {}),
    audioMasteringRecommendation,
    recommendedBackgroundVolume,
    silenceRanges,
    analysisRelativePath,
  });
  const projectDir = workspace.getProjectPaths(projectId).projectDir;
  const analysisPath = resolveContainedPath(projectDir, analysisRelativePath);
  fs.mkdirSync(path.dirname(analysisPath), { recursive: true });
  fs.writeFileSync(analysisPath, `${JSON.stringify(analysis, null, 2)}\n`, "utf8");
  return analysis;
}
