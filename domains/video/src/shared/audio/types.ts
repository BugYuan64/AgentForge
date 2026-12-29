import type { BpmCandidate, ProjectState } from "../contracts/index.js";

export type TtsResponseFormat = "wav" | "mp3" | "opus" | "flac";

export interface TtsSynthesizeOptions {
  voice?: string;
  rate?: string;
  pitch?: string;
  speed?: number;
  instructions?: string;
  style?: string;
  responseFormat?: TtsResponseFormat;
  referenceAudioPath?: string;
}

export interface CaptionEntry {
  text: string;
  startMs: number;
  endMs: number;
  timestampMs: number;
  confidence: number;
  tone?: string;
  color?: string;
}

export interface AutoSfxCuePlanItem {
  id: string;
  presetId: string;
  assetId: string;
  frame: number;
  volume: number;
  durationSec?: number;
  reason: "drop_riser" | "drop_impact" | "transition_whoosh";
  shotId?: string;
}

export interface AutoSfxPlanResult {
  cues: AutoSfxCuePlanItem[];
  importedAssetIds: string[];
  appliedToStoryboard: boolean;
  project?: ProjectState;
}

export interface SynthesizedAudio {
  wavBuffer: Buffer;
  durationSec: number;
  captions?: CaptionEntry[];
}

export interface TtsProvider {
  readonly name: string;
  synthesize(text: string, options?: TtsSynthesizeOptions): Promise<SynthesizedAudio>;
}

export interface WavOptions {
  durationSec: number;
  frequencyHz?: number;
  sampleRate?: number;
  amplitude?: number;
}

export interface OpenAiTtsOptions {
  apiBaseUrl?: string;
  apiKey?: string;
  model?: string;
  responseFormat?: TtsResponseFormat;
  supportsInstructions?: boolean;
}

export interface SyncedShot {
  shotId: string;
  audioAssetId?: string;
  captionAssetId?: string;
  subtitleCueCount?: number;
  durationSec: number;
  durationInFrames: number;
}

export interface CliTtsOptions {
  name?: string;
  command: string;
  args?: string[];
  defaultVoice?: string;
  repoRoot?: string;
}

export interface AvailableTtsVoice {
  id: string;
  locale: string;
  gender: string;
  styleHint: string;
}

export interface ConfiguredTtsTool {
  id: string;
  name: string;
  enabled: boolean;
  defaultVoice?: string;
  voices?: string[];
  supportsInstructions?: boolean;
}

export interface TempoEstimationResult {
  estimatedBpm: number;
  bpmConfidence: number;
  bpmCandidates: BpmCandidate[];
  beatPhaseSec: number;
  beatGridFrames: number[];
  beatFrames: number[];
  dropFrames: number[];
  analysisMethod: "multiband_spectral_flux_comb";
}
