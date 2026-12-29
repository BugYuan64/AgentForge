export {
  buildFallbackCaptions,
  buildVoiceAlignedSubtitleCues,
  importLyricCaptionsAsset,
  parseLrcToCaptions,
  parseSrtToCaptions,
  parseWebVttToCaptions,
} from "./audio/captions.js";
export {
  analyzeAudioTrack,
  computeRecommendedMusicVolume,
  estimateTempoFromSamples,
  extractAudioStructureFromSamples,
} from "./audio/dspAnalysis.js";
export {
  generateDeterministicWav,
  probeAudioDurationSec,
  transcodeAudioBufferToWav,
  validateTtsPitch,
  validateTtsRate,
} from "./audio/pcmWav.js";
export { planAutoSfxCues } from "./audio/sfxPlan.js";
export { syncAudioTimeline } from "./audio/syncTimeline.js";
export {
  CliTtsProvider,
  DeterministicTtsProvider,
  EdgeTtsProvider,
  listAvailableTtsVoices,
  OpenAiCompatibleTtsProvider,
} from "./audio/ttsProviders.js";
export type {
  AutoSfxCuePlanItem,
  AutoSfxPlanResult,
  AvailableTtsVoice,
  CaptionEntry,
  CliTtsOptions,
  ConfiguredTtsTool,
  TempoEstimationResult,
  TtsProvider,
  TtsResponseFormat,
  TtsSynthesizeOptions,
} from "./audio/types.js";
