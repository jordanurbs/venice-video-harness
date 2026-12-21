/**
 * The locked visual identity of a series. Five short phrases the prompt
 * builders fold into every image and video call. Lives in core so the schema
 * has no dependency on the storyboard lane; `src/storyboard/prompt-builder.ts`
 * re-exports it for its existing importers.
 */
export interface AestheticProfile {
  /** Overall visual style, e.g. "Cinematic photography". */
  style: string;

  /** Color palette, e.g. "warm amber palette". */
  palette: string;

  /** Lighting approach, e.g. "natural lighting with film grain". */
  lighting: string;

  /** Lens rendering traits, e.g. "anamorphic lens characteristics". */
  lensCharacteristics: string;

  /** Emulated film stock, e.g. "35mm Kodak Vision3 500T". */
  filmStock: string;
}

import { getVideoModel } from '../venice/models.js';

// ---------------------------------------------------------------------------
// Project / Series State
// ---------------------------------------------------------------------------

export interface SeriesState {
  name: string;
  slug: string;
  concept: string;
  genre: string;
  setting: string;
  projectType?: 'film' | 'series' | 'product-video' | 'music-video' | 'screenplay';
  aesthetic: AestheticProfile | null;
  aestheticSeed?: number;
  characters: Character[];
  /** First-class location entities with generated reference images. */
  locations?: Location[];
  episodes: EpisodeMeta[];
  videoDefaults: VideoModelDefaults;
  /**
   * The reasoning model behind the project. Separate from `videoDefaults`
   * because it makes none of the pixels -- it decides what gets made.
   * Absent on projects created before 2.9.0, which fall back to the default.
   */
  intelligence?: IntelligenceDefaults;
  storyboardAspectRatio?: '16:9' | '9:16' | '1:1';
  outputDir: string;
  createdAt: string;
  updatedAt: string;
}

/**
 * Which model develops the workshop, writes the script, and reads panels back
 * during QA. `visionModel` equals `model` unless the chosen model cannot see,
 * in which case it is a companion from the same privacy tier -- see
 * `resolveIntelligence` in `venice/text-models.ts`.
 */
export interface IntelligenceDefaults {
  model: string;
  visionModel: string;
}

export interface VideoModelDefaults {
  actionModel: string;
  atmosphereModel: string;
  characterConsistencyModel?: string;
  /**
   * Model for multi-shot generation units. Defaults to
   * `DEFAULT_MULTISHOT_MODEL` (Seedance 2.5 R2V) — the same reference-first
   * lane as singles, so a multi-beat sequence keeps the full @Image slot plan
   * across its internal cuts. Set explicitly (e.g. to
   * `kling-o3-pro-image-to-video`) only when you deliberately want another
   * family's native multi-shot format and accept its reference limitations.
   */
  multiShotModel?: string;
  /**
   * Paired image-generation defaults. When the video family is Seedance 2.0,
   * Venice blocks requests that include images produced by any other family,
   * so the image defaults must match the video family.
   */
  imageDefaults?: ImageModelDefaults;
  /**
   * Strategy when an incompatible (non-seedream) image is about to be sent
   * to a Seedance model. Defaults to `prompt` in interactive shells and
   * `fallback` in non-TTY environments.
   */
  seedanceCompatibility?: SeedanceCompatibilityMode;
  /**
   * Exact lip-sync model for dialogue shots whose character is a non-narrator
   * with a visible face. Consulted only when `audioStrategy === 'lip-sync'`.
   * Native dialogue stays on the selected R2V family and uses voice-donor
   * references when supported. Defaults to `resolveLipSyncModel(family)`:
   * the family's own audio-driven R2V lane where one exists, otherwise
   * `wan-2-7-image-to-video`.
   */
  lipSyncModel?: string;
  /**
   * Auto-keyframe the lip-sync render from a Seedance R2V pass instead of the
   * panel image. Applies only to lip-sync models with no
   * `reference_image_urls` capability (Wan 2.7 i2v), whose only identity
   * anchor is the single `image_url` keyframe. A panel-derived keyframe
   * drifts mid-clip because the panel was generated without strong character
   * anchoring. When this flag is true (the default), such a shot first
   * renders a quick Seedance R2V pass (no audio, all character refs),
   * extracts frame 1, and uses that frame as the keyframe — locking identity
   * from frame 0 while the dialogue MP3 drives the mouth. Doubles per-shot
   * cost (~$0.85 total). Skip per-shot with
   * `ShotScript.disableSeedanceKeyframe = true`.
   *
   * Reference-capable lip-sync models skip the pre-pass entirely.
   *
   * See AGENTS.md rule 32 for the underlying motivation.
   */
  seedanceKeyframeForWan?: boolean;
  /**
   * Operator's answer to "lip-sync mode or native model voices?" from the
   * upfront questionnaire. See AudioStrategy for semantics. When unset, the
   * harness uses the per-call defaults (effectively 'native'). Setting this
   * at series-creation time eliminates the double-narration / mouth-out-of-
   * sync class of bugs we hit during the PNW field-guide episode.
   */
  audioStrategy?: AudioStrategy;
  /**
   * Operator's answer to "which video model family?" from the upfront
   * questionnaire. See VideoFamilyPreference. `auto` (or unset) keeps the
   * harness's Seedance 2.5 defaults. Setting this swaps the action /
   * atmosphere / character-consistency model defaults to the chosen family.
   */
  videoFamilyPreference?: VideoFamilyPreference;
  /**
   * Output resolution for single-shot renders (e.g. `'1080p'`). Honored only
   * when the shot's model lists it; otherwise the family pin in
   * `renderVideoFile` applies. Unset keeps each family's default, which for
   * Wan 3.0 means no `resolution` field at all (Venice's default tier).
   */
  resolution?: string;
  /**
   * Takes per shot on the reference-audio lip-sync lane (Wan 3.0 R2V). Each
   * take's audio is checked against the dialogue clip; a take that
   * re-performed the line is set aside as `shot-NNN.rejected-K.mp4`. Default 1
   * (check and set aside, never spend on a retry); raise it to re-roll
   * automatically, each extra take billed.
   */
  lipSyncMaxAttempts?: number;
  /**
   * Auto-generate + attach a per-character voice-donor reference clip
   * (`reference_audio_urls`, bound in-prompt as @AudioN) on dialogue shots
   * that route to a reference-audio-capable model (Seedance 2.0 R2V family,
   * HappyHorse 1.1 R2V). The clip locks the character's voice — timbre,
   * accent, pacing — across shots so the native model dialogue doesn't drift
   * take to take. Defaults to `true`. Set `false` to disable series-wide;
   * `generate-videos --no-voice-reference` disables for one run. See
   * AGENTS.md rule 40.
   */
  voiceReferenceForDialogue?: boolean;
  /**
   * Montage-first generation (Seedance 2.5 branch default: `true`). When on,
   * the planner groups each scene's consecutive beats into ONE long
   * single-pass generation (up to 30s on Seedance 2.5) prompted with a shot
   * list (see `montageGrammar`). A scene is a run of shots at one location,
   * or, with the shot-list grammar, a run joined by
   * `continuity.from: 'continuous'` across locations. The montage cutter then
   * slices the render at every beat boundary (snapped to the detected cut)
   * into per-shot clips organized in the episode's `media-library/scene-NN/`
   * directory. Set `false` to fall back to the 2.0-era per-shot / 15s
   * multi-shot planning.
   */
  montageMode?: boolean;
  /**
   * Model for montage units. Defaults to `DEFAULT_MONTAGE_MODEL`
   * (`seedance-2-5-reference-to-video`, 4-30s, up to 30 image refs).
   */
  montageModel?: string;
  /**
   * Simple-prompt models (MiniMax H3 Max) improvise dialogue from the scripted
   * line by default (AGENTS.md rule 59). Set false when the exact words matter,
   * e.g. scripted jokes: the line is then quoted verbatim on every model.
   */
  improviseDialogue?: boolean;
  /**
   * Ceiling for a single montage generation in seconds. Defaults to 30
   * (Seedance 2.5's single-pass max). Scenes whose beats exceed this split
   * into multiple montage units.
   */
  montageMaxDurationSec?: number;
  /**
   * Montage prompt grammar (see `resolveMontageGrammar`).
   *   - `shots` (default): "Shot N | a-bs | <place>:" lines joined by
   *     "Cut to", references in the order they first appear, an abrupt-cut
   *     line. A run joined by `continuity.from: 'continuous'` stays one
   *     generation across a change of location, and a continuous insert rides
   *     in its run.
   *   - `sequence`: the timestamped SEQUENCE grammar ("fast-cut montage, cut
   *     it yourself") with its grouping and references: one location per
   *     generation, inserts as singles, the scene's first shot's reference
   *     stack. Scripts with `continuity` group exactly as they did before it
   *     existed.
   * In a 31-render continuity bakeoff (Seedance 2.5 R2V, 720p), every planned
   * cut of every `shots` render landed as a hard cut (25 of 25, within
   * 0.55 s), while the `sequence` prompt added cuts nobody asked for.
   */
  montageGrammar?: 'shots' | 'sequence';
  /**
   * Location references a shot-list montage unit sends when its shots name
   * the view they are staged on (`plateView`).
   *   - `staged` (default): only the view each shot is staged on (its
   *     `plateView`, else the first plate on disk), one primary reference per
   *     cast member.
   *   - `all`: also the other canonical views of each place in the unit and
   *     the cast's second angles, in first-appearance order. It adds no
   *     custom angles and is not the old plan.
   * A unit where no shot names a `plateView` (every script written before
   * the field existed) sends what a montage always sent, whatever this says:
   * every view of its location, custom angles and second angles. In the
   * bakeoff, sending all the views of two places put one place's action on
   * the plate of the other.
   */
  montageReferenceViews?: 'staged' | 'all';
  /**
   * What happens to a montage render after the cutter has sliced it:
   *   - `true`  — auto-edit: the harness also assembles the cut shots into
   *               the scene/episode edit automatically (the "fable with
   *               harness" lane; assemble-episode picks the per-shot clips
   *               up like any other shots).
   *   - `false` — (default) library-only: the per-shot clips are provided in
   *               `media-library/scene-NN/`, organized by scene and shot,
   *               for a human (or the Venice Video Creator) to cut. Nothing
   *               is assembled without an explicit assemble-episode run.
   * CLI: `generate-videos --auto-edit` / `--no-auto-edit` override per run.
   */
  autoEdit?: boolean;
  /**
   * Coverage takes (rule 68): a long shot-list montage
   * unit renders this many takes, counting the scripted one, and the edit
   * intercuts them. Each extra take keeps the shots, their windows, the
   * references and the sound, and moves the camera (closer, then wider or
   * from the side), so a long generation gets more cuts and an angle change
   * at each one. Default 2; 1 turns coverage off; at most 3.
   * `generate-videos --no-coverage` turns it off for one run.
   */
  coverageTakes?: number;
  /** Takes for the episode's first montage unit, the hook, at any length (default 3; 1 for none). */
  coverageHookTakes?: number;
  /** A montage unit this long or longer gets coverage takes (seconds, default 10). */
  coverageMinSec?: number;
  /** About how long an intercut piece holds before the next angle (seconds, default 2; the hook cuts at three quarters of it). */
  coverageCutSec?: number;
  /**
   * Auto-generate composed storyboard blocking plates per scene beat during
   * `workshop-episode` and `generate-videos`. Default `false` (2026-08-13):
   * the reference-first path anchors spatial consistency with coherent
   * location angles (all derived from one wide plate — see
   * `location-generator.ts`) plus the shot's authored text `blocking`
   * (rule 49). A blocking plate is a full pictorial frame; feeding it as an
   * R2V reference drags every shot in a beat toward the plate's composition
   * ("too similar" drift), and its composited version of the location is a
   * fourth, conflicting environment signal. Plates remain available on demand
   * via `generate-storyboard-refs` (and are still consumed as a PROTECTED
   * slot when present on disk) for dense multi-character blocking the text
   * geometry can't disambiguate. Set `true` to restore the old auto-plate
   * behaviour series-wide.
   */
  useStoryboardPlates?: boolean;
}

export interface ImageModelDefaults {
  /** Image generation model (t2i) — e.g. `seedream-v5-lite`, `nano-banana-pro`. */
  generationModel: string;
  /** Multi-edit model — e.g. `seedream-v5-lite-edit`, `nano-banana-pro-edit`. */
  editModel: string;
  /**
   * Strategy for the negative-prompt builder when constructing character
   * reference images and panels:
   *   - 'auto'     — (default) infer from the series aesthetic. Aesthetics
   *                  mentioning "photoreal", "photograph", "documentary",
   *                  "photo", "live action", "cinematic photography" suppress
   *                  the anti-photoreal guards; everything else keeps them.
   *   - 'stylized' — always inject anti-photoreal guards (photorealistic,
   *                  photograph, photo, 3D render, Pixar). Legacy behaviour.
   *   - 'photoreal'— never inject anti-photoreal guards; keep only structural
   *                  guards (deformed, watermark, text, etc.).
   *   - 'none'     — emit an empty negative prompt; trust positives only.
   *                  Useful for paths that have already hand-tuned a negative
   *                  via `negativePromptOverride`.
   */
  negativePromptStrategy?: 'auto' | 'stylized' | 'photoreal' | 'none';
}

export type SeedanceCompatibilityMode = 'prompt' | 'fallback' | 'launder';

// ---------------------------------------------------------------------------
// Upfront questionnaire answers (W3 / production-audit follow-up)
//
// These two fields belong on every new series. The MCP's pipeline skill asks
// the operator before calling `series.new`; the answers steer model selection
// and audio routing for the whole series, eliminating three classes of bugs
// we hit producing the PNW field-guide:
//   1. NARRATOR-driven episodes with `dialogueReplace: false` → double narration
//      when Seedance synthesizes its own competing English narrator.
//   2. Lip-sync-heavy scripts forced through Seedance R2V (no native lip-sync) →
//      mouths out of sync with the dialogue track.
//   3. Multi-character episodes accidentally routed to Grok Imagine (no R2V) →
//      identity drift across cuts.
// ---------------------------------------------------------------------------

/**
 * How dialogue reaches the final mix.
 *
 *   - 'native'      — the video model speaks the dialogue in-frame. Seedance
 *                     and HappyHorse use character voice-donor references when
 *                     available to preserve timbre, accent, and pacing. Best when
 *                     characters speak only once or twice, the model's voice
 *                     range suffices, and you don't need precise control.
 *                     `assemble-episode` keeps `dialogueReplace: false`.
 *   - 'lip-sync'    — exact lip-sync mode: Venice TTS renders each dialogue
 *                     line and the video model receives it as `audio_url`, so
 *                     the character's mouth follows that exact recording.
 *                     Best when a character speaks many times (so a single
 *                     voice picks up across the episode), the user wants
 *                     accent control, or the dialogue needs deterministic
 *                     delivery. The planner routes face-visible low/medium-
 *                     motion dialogue shots to `videoDefaults.lipSyncModel`.
 *                     `assemble-episode` defaults `dialogueReplace: true`.
 *   - 'narrator-vo' — the speaker is a NARRATOR / voice-over only (no on-camera
 *                     speaking mouth). Every dialogue-bearing shot is queued
 *                     with `audio: false` so Seedance can't synthesize a
 *                     competing narrator; Venice TTS owns the dialogue lane.
 *                     `assemble-episode` defaults `dialogueReplace: true` and
 *                     `nativeVolume: 0`. Sets `audioMix.suppressModelNarration: true`.
 */
export type AudioStrategy = 'native' | 'lip-sync' | 'narrator-vo';

/**
 * Operator's preferred video model family for action / atmosphere shots.
 * `auto` keeps the current defaults (Seedance 2.5). Picking a family swaps
 * `actionModel`, `atmosphereModel`, and `characterConsistencyModel` to that
 * family's i2v / R2V variants. `lipSyncModel` remains available for the
 * explicit exact-audio lip-sync strategy; it does not affect native dialogue.
 *
 * Family quick reference:
 *   - 'seedance'     — Seedance 2.5 (default). Strong R2V identity anchoring,
 *                      every integer 4-30s in a single pass, up to 30 reference
 *                      images, 480p/720p, native `audio: true` + reference audio.
 *                      Rides the montage-first lane. (2.0 R2V Enhanced, the
 *                      prior default, is 1080p-capable and still selectable via
 *                      a videoDefaults override.)
 *   - 'happyhorse'   — HappyHorse 1.1 (Alibaba, #1 blind-preference T2V + I2V).
 *                      Joint single-pass video+audio, phoneme-level lip-sync in
 *                      7 languages, and R2V with up to 9 reference images. 3-15s
 *                      natives, 720p/1080p. Best for talking characters and
 *                      multilingual localization; SFW/commercial-leaning (for
 *                      mature work prefer Seedance 2.0 or Wan 2.7). The 1.0 IDs
 *                      remain in the registry for back-compat.
 *   - 'minimax-h3'   — MiniMax H3, the open-weight omni-modal model. Renders
 *                      2K with native stereo audio for roughly a third of what
 *                      other families cost per second, and its R2V lane takes
 *                      the same 9-image reference stack as Seedance. Two hard
 *                      constraints: 2K is the only resolution (no draft tier,
 *                      so every take is a finish-quality spend) and the
 *                      duration ladder starts at 5s, so 3-4s beats have to be
 *                      re-scripted or routed elsewhere.
 *   - 'minimax-h3-max' / 'minimax-h3-max-turbo'
 *                    — MiniMax H3 Max. Despite the name, NOT a bigger H3: it
 *                      renders 768P (not 2K), it is `private` rather than
 *                      anonymized, and it wants a plain prompt instead of the
 *                      directorial stack (`promptStyle: 'simple'`). The model
 *                      composes its own coverage and cutting from a stated
 *                      intent, which makes it the montage / "let the model tell
 *                      the beat" family — and at $0.024/s (Turbo $0.012/s,
 *                      the cheapest lane here) a 15s take is disposable enough
 *                      to generate several and pick. Duration ladder is 5-15s
 *                      like H3. Turbo has no R2V lane, so both families anchor
 *                      identity on `minimax-h3-max-reference-to-video`.
 *   - 'wan-3-0'      — Wan 3.0. The only family that renders past 15s: the
 *                      ladder runs 5/10/15/20/25/30s at 480p/720p/1080p with
 *                      native audio always on. Its R2V lane takes the same
 *                      9-image reference stack as Seedance. It accepts no
 *                      audio input at all, so exact lip-sync shots fall back
 *                      to Wan 2.7.
 *   - 'grok-imagine' — Grok Imagine i2v + R2V (R2V durations stepped at
 *                      5s/8s/10s only). Pick for atmosphere-rich shots or
 *                      when the user wants Grok's signature look.
 *   - 'kling-o3'     — Kling O3 Standard / Pro / 4K. Best for stylized /
 *                      illustrated aesthetics. Accepts non-seedream images.
 */
export type VideoFamilyPreference =
  | 'auto'
  | 'seedance'
  | 'happyhorse'
  | 'minimax-h3'
  | 'minimax-h3-max'
  | 'minimax-h3-max-turbo'
  | 'wan-3-0'
  | 'grok-imagine'
  | 'kling-o3';

/**
 * Returns the model-id triplet for a given preferred family. Used by
 * `createSeries` to populate `actionModel` / `atmosphereModel` /
 * `characterConsistencyModel` from the operator's questionnaire answer.
 *
 * `lipSyncModel` is intentionally NOT included. It is only consulted when
 * `audioStrategy === 'lip-sync'`; native dialogue remains on the selected
 * family and uses voice references when that family supports them.
 */
export function resolveVideoFamilyDefaults(
  family: VideoFamilyPreference,
): { actionModel: string; atmosphereModel: string; characterConsistencyModel: string } {
  switch (family) {
    case 'happyhorse':
      // HappyHorse 1.1 (2026-07): #1 blind-preference T2V + I2V, and its new
      // R2V lane accepts up to 9 reference images for stronger identity locks
      // than 1.0. The 1.0 IDs remain in the registry for back-compat.
      return {
        actionModel: 'happyhorse-1-1-image-to-video',
        atmosphereModel: 'happyhorse-1-1-image-to-video',
        characterConsistencyModel: 'happyhorse-1-1-reference-to-video',
      };
    case 'minimax-h3':
      // MiniMax H3 (2026-07-31): reference-first like Seedance, but every
      // render is 2K with native stereo audio. i2v carries action/atmosphere;
      // R2V carries identity with up to 9 reference images.
      return {
        actionModel: 'minimax-h3-image-to-video',
        atmosphereModel: 'minimax-h3-image-to-video',
        characterConsistencyModel: 'minimax-h3-reference-to-video',
      };
    case 'minimax-h3-max':
      // H3 Max (2026-09-03): 768P, private, simple-prompt. i2v carries
      // action/atmosphere; R2V carries identity with a 9-image stack.
      return {
        actionModel: 'minimax-h3-max-image-to-video',
        atmosphereModel: 'minimax-h3-max-image-to-video',
        characterConsistencyModel: 'minimax-h3-max-reference-to-video',
      };
    case 'minimax-h3-max-turbo':
      // Turbo is the same model shape at half the price, but ships NO R2V lane
      // ("Specified model not found" on -turbo-reference-to-video), so identity
      // shots cross to the non-turbo R2V. Action/atmosphere stay on turbo,
      // which is where the volume — and the savings — are.
      return {
        actionModel: 'minimax-h3-max-turbo-image-to-video',
        atmosphereModel: 'minimax-h3-max-turbo-image-to-video',
        characterConsistencyModel: 'minimax-h3-max-reference-to-video',
      };
    case 'grok-imagine':
      // Grok Imagine now ships its own R2V variant (2026-05+). Stays in-family.
      // Note: Grok R2V durations are stepped at 5s / 8s / 10s only — the
      // duration preflight in W1.6 will catch any shot scripted outside that
      // ladder.
      return {
        actionModel: 'grok-imagine-image-to-video',
        atmosphereModel: 'grok-imagine-image-to-video',
        characterConsistencyModel: 'grok-imagine-reference-to-video',
      };
    case 'wan-3-0':
      // Wan 3.0 (2026-08-05): 30s natives, 480p drafts, native audio always
      // on. R2V carries identity with up to 9 reference images.
      return {
        actionModel: 'wan-3-0-image-to-video',
        atmosphereModel: 'wan-3-0-image-to-video',
        characterConsistencyModel: 'wan-3-0-reference-to-video',
      };
    case 'kling-o3':
      return {
        actionModel: 'kling-o3-standard-image-to-video',
        atmosphereModel: 'kling-o3-standard-image-to-video',
        characterConsistencyModel: 'kling-o3-standard-reference-to-video',
      };
    case 'seedance':
    case 'auto':
    default:
      // Seedance 2.5 R2V for all three lanes (2026-08-07): reference-first
      // generation on the newest Seedance family. Every shot — action,
      // atmosphere, character — renders on the R2V lane with the full
      // reference stack (up to 30 refs); no start image needed. 2.5 R2V is
      // 480p/720p (the harness pins 720p for Seedance) and renders every
      // integer 4-30s in a single pass, which is what the montage lane rides.
      // Seedance 2.0 R2V Enhanced (1080p-capable) remains available via an
      // explicit videoDefaults override.
      return {
        actionModel: 'seedance-2-5-reference-to-video',
        atmosphereModel: 'seedance-2-5-reference-to-video',
        characterConsistencyModel: 'seedance-2-5-reference-to-video',
      };
  }
}

/**
 * Recommended `seedanceCompatibility` mode given an image-generation model.
 * Used by `saveSeries` to auto-fill the field when the operator hasn't
 * explicitly set it. The table is intentionally conservative: models known
 * to produce face-bearing images Seedance will accept get `prompt` (run a
 * fast preflight, but expect success); known-bad pairings get `fallback`
 * (auto-switch to a Kling fallback); unknowns get `launder` (rewrite the
 * image through Seedream before sending to Seedance).
 */
export const SEEDANCE_COMPATIBILITY_BY_IMAGE_MODEL: Record<string, SeedanceCompatibilityMode> = {
  // Native Seedream outputs are accepted by Seedance directly.
  'seedream-v4': 'prompt',
  'seedream-v5-lite': 'prompt',
  // Other faceless-friendly families: Seedance won't reject these for
  // atmosphere shots but face-bearing images need laundering.
  'nano-banana-2': 'launder',
  'nano-banana-pro': 'launder',
  'gpt-image-1-5': 'launder',
  'gpt-image-2': 'launder',
  // Stylized models: fall back to a Kling R2V/i2v path entirely.
  'flux-2-pro': 'fallback',
  'flux-2-max': 'fallback',
  'hidream': 'fallback',
  'recraft-v4': 'fallback',
  'recraft-v4-pro': 'fallback',
  'imagineart-1.5-pro': 'fallback',
  'qwen-image': 'fallback',
  'qwen-image-2': 'fallback',
  'qwen-image-2-pro': 'fallback',
  'grok-imagine': 'fallback',
  'hunyuan-image-v3': 'fallback',
  'venice-sd35': 'fallback',
  'chroma': 'fallback',
  'z-image-turbo': 'fallback',
  'wai-Illustrious': 'fallback',
  'lustify-sdxl': 'fallback',
  'lustify-v7': 'fallback',
};

export function recommendedSeedanceCompatibility(
  generationModel: string | undefined,
): SeedanceCompatibilityMode | undefined {
  if (!generationModel) return undefined;
  return SEEDANCE_COMPATIBILITY_BY_IMAGE_MODEL[generationModel];
}

// ---------------------------------------------------------------------------
// Character (general-purpose, not mini-drama specific)
// ---------------------------------------------------------------------------

export interface Character {
  name: string;
  gender: 'male' | 'female' | 'other';
  age: string;
  description: string;
  fullDescription: string;
  wardrobe: string;
  voiceDescription: string;
  voiceId?: string;
  voiceName?: string;
  baseTraits?: string;
  /**
   * Path (relative to the series output dir or absolute) to a short
   * voice-donor clip used as a `reference_audio_urls` entry (bound in-prompt
   * as @AudioN) so the character's voice — timbre, accent, pacing — stays
   * consistent across shots on reference-audio-capable video models
   * (Seedance 2.0 R2V family, HappyHorse 1.1 R2V). Generated via
   * `generate-voice-reference` (default source: seed-audio-1-0 from
   * `voiceDescription`) or supplied by the operator via
   * `lock-character --voice-reference`. Convention:
   * `characters/<slug>/voice-reference.mp3`. See AGENTS.md rule 40.
   */
  voiceReferencePath?: string;
  /** Model that produced the voice reference (e.g. `seed-audio-1-0`), or `user-supplied`. */
  voiceReferenceModel?: string;
  /**
   * The cast member is an object (a prop with a locked design: a red
   * umbrella, a ledger, a recurring tram), not a person. Its reference slot asks the
   * video model to match shape, materials, colours and marks instead of face,
   * hair and wardrobe. Object cast members the workshop or the Cast tab make
   * are recognised from `baseTraits` alone ("inanimate object, prop; ..."), so
   * set this for one whose traits say otherwise. See `isObjectCastMember`.
   */
  prop?: boolean;
  locked: boolean;
  seed: number;
}

/**
 * An object cast member: a recurring prop cast like a person (RECURRING PROPS
 * ARE CAST), flagged `prop`, or with traits that start "inanimate object". It
 * gets product-plate reference sheets, object role clauses, and stays out of
 * location plates.
 */
export function isObjectCastMember(character: Pick<Character, 'prop' | 'baseTraits'>): boolean {
  return character.prop === true || /^\s*inanimate object/i.test(character.baseTraits ?? '');
}

// ---------------------------------------------------------------------------
// Location (first-class environment entity with generated reference images)
//
// Locations mirror characters: a named entity with a locked description,
// deterministic seed, and generated reference images (wide / medium / detail
// angles). They anchor the environment across storyboard panels, starting
// frames, and video generations the same way character refs anchor identity —
// serving the lighting-consistency anti-pattern (see AGENTS.md anti-pattern 7).
//
// Reference images are FACELESS by design (generated with nano-banana-pro,
// provenance hasFace:false) so they flow through the Seedance pre-flight gate
// without laundering. On Kling O3 R2V they populate `scene_image_urls`; on
// Seedance / HappyHorse (which lack scene_image_urls) the wide ref folds into
// `reference_image_urls` with a matching @ImageN environment tag.
// ---------------------------------------------------------------------------

export interface Location {
  /** Display name, e.g. "Sietch Workshop". */
  name: string;
  /** Filesystem-safe slug; also the directory name under locations/. */
  slug: string;
  /** Locked prose description of the environment (drives panel + ref prompts). */
  description: string;
  /**
   * Lighting notes carried into every panel prompt for this location so
   * consecutive shots in the same place stay lit consistently (anti-pattern 7).
   */
  lightingNotes?: string;
  /**
   * Locked spatial geography of the location: the named landmarks and their
   * fixed positions relative to each other (e.g. "bar counter runs along the
   * north wall; entrance door opposite it; window with neon sign to the left
   * of the door as seen from the counter"). Carried into every panel, plate,
   * and video prompt for shots tagged with this location so character/object
   * placement can be expressed relative to STABLE anchors instead of vague
   * prose — the geography must never rearrange between shots (rule 49).
   */
  spatialAnchors?: string;
  /**
   * Optional time-of-day / weather variants keyed by label
   * (e.g. { "night": "…", "dawn": "…" }). Reserved for future per-shot
   * variant selection; the base `description` is used when unset.
   */
  timeVariants?: Record<string, string>;
  /** Deterministic seed so the reference angles stay reproducible. */
  seed: number;
  /** Image-generation model used for the reference angles (default nano-banana-pro). */
  referenceModel?: string;
  /**
   * The existing location this place adjoins or is part of (its slug), when a
   * new place is the same place from a new standing point: the landing stage
   * at the end of a station platform, the deck of a boat another set shows
   * moored. Planning text: the workshop records it, so whoever authors the new
   * place's plates can copy the neighbour's architecture, materials, light and
   * vehicles and the two sets read as one place.
   */
  near?: string;
}

/** A location reference view, by compass direction (the plate set's four views, rule 61). */
export type PlateView = 'north' | 'east' | 'south' | 'west';

/** How a shot joins the shot before it. */
export interface ShotContinuity {
  /**
   * `continuous`: picks up the previous shot's last moment (a cut inside one
   * action). `later`: same thread, time has passed. `new-scene`: a new place
   * or thread; nothing carries over.
   */
  from?: 'continuous' | 'later' | 'new-scene';
  /**
   * Where the people, vehicles and props are when the shot ends, which way
   * they face and move (screen direction). The next continuous shot starts
   * from this state.
   */
  endState?: string;
}

/**
 * An edited image a person picked for one shot (`stage-ref`): a copy of a
 * location plate or of a frame, changed by an image-edit model, so the video
 * model draws the fix instead of the original. It belongs to this shot alone;
 * the location's own plates are never changed.
 */
export interface ShotStagingRef {
  /** The image, relative to the project directory. */
  path: string;
  /**
   * `plate`: stands in for the location view it was edited from, in the
   * shot's reference stack (R2V). `start-frame`: the first frame the shot is
   * re-generated from (i2v), so it keeps the frame's place, people, light and
   * lens and only the edit changes.
   */
  use: 'plate' | 'start-frame';
  /** The image it was edited from, relative to the project directory when inside it. */
  source: string;
  /** With `plate`: the view of the shot's location it replaces (that view is not sent). */
  replacesView?: PlateView;
  /** The edit model that made the picked image, and the edit prompt. */
  model: string;
  prompt: string;
  /** sha256 of the picked image. A clip not rendered from it is rendered again. */
  sha256: string;
  /** The stage-ref session folder holding every candidate, relative to the project directory. */
  session: string;
  pickedAt: string;
  /** The shot's `mustStaySingle` before the pick (a staged shot renders on its own); restored on clear. */
  mustStaySingleBefore?: boolean;
}

// ---------------------------------------------------------------------------
// Storyboard reference (composed blocking plate)
//
// A storyboard reference is a COMPOSED image showing multiple characters
// positioned in a location, in relation to each other — e.g. "Bob and Alice
// fighting over the golden chalice inside the courtyard". It is NOT a start
// frame: it is sent as one of the reference_image_urls with an @ImageN role
// clause that tells the model "use this for composition, blocking, and
// spatial relationships; take each character's appearance from their own
// reference". Generated per scene BEAT (key moment) during storyboarding and
// reused by every shot in that beat, so consecutive shots agree about where
// everyone is standing across space and time even as camera angles change.
// ---------------------------------------------------------------------------

export interface StoryboardReference {
  /** Filesystem-safe slug; also the file stem under storyboards/<episode>/. */
  slug: string;
  /**
   * Prose description of the moment: who is where, doing what, with what.
   * Should be SPATIALLY explicit — name each character's position relative to
   * the location's spatialAnchors and to each other (left/right of frame,
   * foreground/background, facing direction), so the composed plate encodes
   * unambiguous geometry for the video model to follow.
   */
  description: string;
  /** Character names composed into the plate (drives face refs at gen time). */
  characters: string[];
  /** Location slug the moment takes place in (drives the env ref at gen time). */
  location?: string;
  /** Episode this beat belongs to. */
  episode: number;
  /** Shot numbers (or suffixed ids like "3b") this plate anchors. */
  shotIds: Array<number | string>;
  /** Deterministic seed for reproducible regeneration. */
  seed: number;
  /** Image model used to compose the plate. */
  referenceModel?: string;
}

/**
 * @deprecated Use Character instead. Kept for backward compatibility.
 */
export type MiniDramaCharacter = Character;

// ---------------------------------------------------------------------------
// Episode / Script
// ---------------------------------------------------------------------------

export interface EpisodeMeta {
  number: number;
  title: string;
  status: 'draft' | 'scripted' | 'storyboarded' | 'produced' | 'assembled';
}

export interface EpisodeScript {
  episode: number;
  title: string;
  seriesName: string;
  totalDuration: string;
  status?: 'draft' | 'approved';
  shots: ShotScript[];
  /**
   * First-class locations introduced by this episode's script (from
   * workshop-episode). Merged into SeriesState.locations on save so their
   * reference images can be generated once and reused across shots/episodes.
   */
  locations?: Location[];
  /**
   * Composed storyboard blocking plates for this episode's key beats
   * (see StoryboardReference). Planned during workshop/storyboard, generated
   * per beat, and referenced by shots via ShotScript.storyboardRef.
   */
  storyboardRefs?: StoryboardReference[];
  /**
   * Optional per-act music cues. When set, the assembler renders each cue
   * and ffmpeg-crossfades between adjacent cues at their fade points. The
   * single static music-bed path on the assembler options is kept for
   * back-compat — when both are present, cues win.
   */
  musicCues?: MusicCueSpec[];
  /**
   * Audio-mix defaults for this episode. Overrides the assembler's built-in
   * defaults. Optional — sensible -16 LUFS targeting is applied when omitted.
   */
  audioMix?: AudioMixDefaults;
}

/**
 * Per-act music cue. References shot ids by **string** so that suffixed
 * inserts like "3b" / "3c" can be addressed without coercion bugs. The
 * assembler converts shot-id → start/end seconds via the placementMap
 * built during segment iteration.
 */
export interface MusicCueSpec {
  /**
   * Shot id at which this cue starts. Numeric shot numbers (e.g. `6`) or
   * the suffixed string form (`"3b"`) are both accepted; the assembler
   * normalizes via the same path builder it uses for dialogue placement.
   */
  startShot: number | string;
  /** Shot id at which this cue ends (inclusive). */
  endShot: number | string;
  /** Prompt for the music generation model. */
  prompt: string;
  /** Music model id. Defaults to `elevenlabs-music`. */
  model?: string;
  /** Output gain in dB. Defaults to -22. */
  gain?: number;
  /**
   * Optional time-varying gain stops for a single cue. Each stop says "by the
   * time we reach shot `atShot`, ramp gain to `gainDb`." Stops are ramped with
   * a smooth volume crossfade `rampSec` seconds long (default 2.0). Stops
   * outside the cue's [startShot, endShot] window are ignored. When supplied,
   * this layers on top of the base `gain`.
   *
   * Example: "drop -20% by the time of the florida porch shot"
   *   { startShot: 1, endShot: 10, gain: -22,
   *     gainStops: [{ atShot: 7, gainDb: -24, rampSec: 3 }] }
   */
  gainStops?: Array<{ atShot: number | string; gainDb: number; rampSec?: number }>;
  /** Fade-in in seconds. Defaults to 1.0. */
  fadeIn?: number;
  /** Fade-out in seconds. Defaults to 1.5. */
  fadeOut?: number;
  /**
   * How this music cue behaves over the underlying score:
   *   - 'sustain' — flat bed (default)
   *   - 'swell'   — ramp +4 dB across the cue
   *   - 'drop'    — duck to -inf for the cue's range
   *   - 'stinger' — 0.4s pulse +6 dB then return to bed
   * Per-shot `shot.musicHold` automation is layered on top of this.
   */
  musicHold?: 'sustain' | 'swell' | 'drop' | 'stinger';
  /**
   * Optional pre-rendered audio file. When set, the assembler skips the
   * generation step and uses this directly. Useful for music beds that
   * were rendered by other harnesses or hand-edited.
   */
  audioPath?: string;
}

/**
 * Episode-level audio-mix defaults.
 */
export interface AudioMixDefaults {
  /** Cap any SFX clip to this many seconds. Defaults to 2.0. */
  sfxMaxDurationSec?: number;
  /** Fade-out applied after the SFX trim. Defaults to 0.3. */
  sfxFadeOutSec?: number;
  /** Dialogue track gain in dB. Defaults to 0. */
  dialogueGainDb?: number;
  /** Music bed gain in dB. Defaults to -22. */
  musicGainDb?: number;
  /** SFX track gain in dB. Defaults to -16. */
  sfxGainDb?: number;
  /** Final-pass integrated loudness target. Defaults to -16 LUFS. */
  lufsTarget?: number;
  /** Final-pass true peak target. Defaults to -1 dBTP. */
  truePeakDb?: number;
  /**
   * When true, every shot that has dialogue is queued at Seedance / Wan with
   * `audio: false` so the model doesn't synthesize its own narrator on top of
   * the Venice TTS that will be mixed in by the assembler. Strongly recommended
   * whenever the script's primary speaker is `NARRATOR` — Seedance i2v with
   * `audio: true` will eagerly generate a competing English narration track
   * when the prompt contains "narrator" / "documentary" / "naturalist". When
   * unset, the buildVideoPrompt heuristic forces `audio: false` for NARRATOR
   * shots anyway (since there's nothing on-camera to lip-sync to).
   */
  suppressModelNarration?: boolean;
}

// ---------------------------------------------------------------------------
// Shot Environment
// ---------------------------------------------------------------------------

export type ShotEnvironment =
  | 'DAY_INTERIOR'
  | 'DAY_EXTERIOR'
  | 'NIGHT_INTERIOR'
  | 'NIGHT_EXTERIOR';

export const DAYTIME_ENVIRONMENTS = new Set<ShotEnvironment>(['DAY_INTERIOR', 'DAY_EXTERIOR']);
export const INTERIOR_ENVIRONMENTS = new Set<ShotEnvironment>(['DAY_INTERIOR', 'NIGHT_INTERIOR']);

// ---------------------------------------------------------------------------
// Shot Script
// ---------------------------------------------------------------------------

export interface ShotScript {
  shotNumber: number;
  type: 'establishing' | 'dialogue' | 'action' | 'reaction' | 'insert' | 'close-up';
  duration: string;
  videoModel: 'action' | 'atmosphere';
  environment?: ShotEnvironment;
  description: string;
  panelDescription?: string;
  characters: string[];
  /**
   * Characters visible as silhouettes/distant figures but not requiring R2V
   * identity anchoring. Included in panel prompts but don't trigger R2V routing.
   * Example: a silhouetted figure in a doorway for an establishing shot.
   */
  silhouetteCharacters?: string[];
  /**
   * Slug of the Location this shot takes place in (see SeriesState.locations).
   * When set and the location has generated reference images, the storyboard
   * folds the location's wide/medium ref into the panel generation and the
   * video generator folds it into scene_image_urls (Kling O3 R2V) or
   * reference_image_urls + an @ImageN env tag (Seedance / HappyHorse).
   */
  location?: string;
  /**
   * Slug of the StoryboardReference (composed blocking plate) for this shot's
   * scene beat. When set and the plate exists on disk, the video generator
   * appends it to reference_image_urls with an @ImageN blocking role clause —
   * PROTECTED in the budget allocator (dropped last, after extra character
   * angles and extra location angles). Set by the beat planner during
   * storyboarding or by hand.
   */
  storyboardRef?: string;
  /**
   * Explicit spatial blocking for the shot: where each character/object is
   * relative to the location's fixed anchors (Location.spatialAnchors), to
   * each other, and to the frame — plus facing/eyeline direction. One or two
   * sentences of concrete geometry, e.g. "MARA at the bar counter, screen
   * left, facing right toward the door; JAX enters through the door in the
   * background, screen right, walking toward her."
   *
   * Authored by the workshop/script LLM (or by hand) and injected verbatim
   * into panel, blocking-plate, and video prompts so placement is stated the
   * same way in every generation instead of being re-inferred per shot.
   * Continuity rule: keep screen direction and geography consistent with the
   * previous shot in the same scene unless the cut deliberately crosses the
   * line (rule 49).
   */
  blocking?: string;
  /**
   * The location view the shot is staged on: the plate whose frame the
   * camera looks along. It leads the shot's location references (panel and
   * video), so the model draws that view's background. The video model draws
   * what the plate shows, so the action's place and the things it touches
   * must be in this view, near enough to stage the action (rule 64).
   */
  plateView?: PlateView;
  /** What in that view the action uses ("the ferry's gangway, centre, 3 m away"). Planning text, checked against the location. */
  stagedOn?: string;
  /** How this shot joins the previous one, and the state it ends in. */
  continuity?: ShotContinuity;
  /** An edited plate or first frame a person picked for this shot (`stage-ref`, rule 65). */
  stagingRef?: ShotStagingRef;
  dialogue: { character: string; line: string; delivery?: string } | null;
  sfx: string | null;
  cameraMovement: string;
  transition: string;
  trimStart?: number;
  trimEnd?: number;
  flip?: boolean;
  allowMultiShot?: boolean;
  mustStaySingle?: boolean;
  continuityPriority?: 'identity' | 'continuity' | 'balanced';
  /**
   * Per-shot motion intensity. Drives planner routing between:
   *   - Wan 2.7 i2v (lip-sync) for low/medium-motion dialogue shots, and
   *   - Seedance R2V (identity preservation, no lip-sync) for high motion.
   *
   * Defaults to `'medium'` when unset. Camera prompt suggestions:
   *   - 'low'    -> slow push-in, subtle parallax, still hold
   *   - 'medium' -> gentle tracking, lateral pan
   *   - 'high'   -> tracking action, dynamic camera, whip pan
   */
  motion?: 'low' | 'medium' | 'high';
  /**
   * Whether the character's face is visible in the shot. Used by the
   * planner to decide if lip-sync makes sense. When false, dialogue-bearing
   * shots can stay on Seedance because there's no mouth to animate.
   */
  faceVisible?: boolean;
  titleOverlay?: {
    text: string;
    fadeInSec?: number;
    holdSec?: number;
  };
  episodeWardrobe?: Record<string, string>;
  skipRefine?: boolean;
  useElements?: boolean;
  useReferenceImages?: boolean;
  sceneImagePaths?: string[];
  /** Describes what the scene reference image should visually contribute (used in Pass 3 multi-edit). */
  sceneRefDescription?: string;
  /** Negative prompt appended during video generation for this shot. */
  negativePrompt?: string;
  /** Audio URL to use as background audio input for models that support it. */
  audioUrl?: string;
  /** Video URL to use as reference input for models that support it. */
  videoUrl?: string;
  /**
   * When true, skip the automatic Seedance R2V → Wan 2.7 keyframe pipeline
   * for this shot even if it routes to the lip-sync model. Use when you
   * have a specific reason to prefer the panel as the Wan 2.7 keyframe
   * (e.g. you've manually retouched the panel for this shot). Default
   * undefined → the series-level `videoDefaults.seedanceKeyframeForWan`
   * (default `true`) decides.
   */
  disableSeedanceKeyframe?: boolean;
  /**
   * Per-shot music-cue automation. Layered on top of the containing
   * `MusicCueSpec.musicHold`. Set when a story beat (reveal, lightbulb
   * moment, drop) needs audio emphasis at this shot.
   */
  musicHold?: 'sustain' | 'swell' | 'drop' | 'stinger';
  /**
   * How the assembler should treat the video model's native (Seedance / Wan)
   * audio track during dialogue replacement:
   *   - 'mute' — multiply native by 0 (silenced; only Venice TTS audible)
   *   - 'duck' — multiply native by 0.2 (legacy default; keeps ambient bed)
   *   - 'keep' — multiply native by 1.0 (no ducking; competes with TTS)
   * Per-shot value wins over the CLI's `--native-volume`. Use when one shot
   * has genuine ambient (paper rustle, room tone) you want to preserve while
   * the rest of the episode mutes a competing AI narrator.
   */
  nativeAudio?: 'mute' | 'duck' | 'keep';
  /**
   * Optional suffix letter for inserted shots. When set, the canonical
   * shot id becomes `shotNumber + shotIdSuffix` — for example, shotNumber 3
   * with shotIdSuffix "b" → "3b" → key "003b". Inserted shots use this so
   * the order of the original shotNumbers is preserved.
   */
  shotIdSuffix?: string;
  /**
   * The camera for this shot in coverage takes 2 and 3 (rule 68), in place of
   * the harness's own ("low on her trainers as she lands, the bridge above").
   * One line each, plain camera direction; the action stays the shot's.
   */
  coverageAngles?: string[];
}

// ---------------------------------------------------------------------------
// Generation Planning
// ---------------------------------------------------------------------------

/**
 * `multishot` is the current multi-shot unit type (model comes from
 * `resolveMultiShotModel`, default Seedance R2V Enhanced). `kling-multishot`
 * is the legacy name, still accepted when reading old generation-plan.json
 * files.
 */
export type GenerationUnitType = 'single' | 'multishot' | 'kling-multishot' | 'montage';
export type StartFrameStrategy = 'panel' | 'previous-last-frame';
export type EndFrameStrategy = 'natural' | 'next-panel-target';

export interface GenerationUnitSegment {
  shotNumber: number;
  /** A suffixed insert's suffix ("b" for 13b), which shares its base shot's number. */
  shotIdSuffix?: string;
  startOffsetSec: number;
  durationSec: number;
  outputFile: string;
}

/**
 * A montage unit's planned beat: one shot's window inside the single
 * 30-second Seedance 2.5 generation. `startSec`/`endSec` are the timestamps
 * written into the prompt (`Shot 2 | 5-9s | ...` in the shot list,
 * `[0:05-0:09] ...` in the SEQUENCE grammar) and are ALSO the planned cut
 * points the montage cutter starts from afterwards (it snaps each one to the
 * detected cut nearby) — the prompt and the edit come from the same list.
 */
export interface MontageBeat {
  shotNumber: number;
  /** A suffixed insert's suffix ("b" for 13b): its clip is `shot-013b.mp4`, not its base shot's. */
  shotIdSuffix?: string;
  startSec: number;
  endSec: number;
}

export interface GenerationUnit {
  unitId: string;
  unitType: GenerationUnitType;
  shotNumbers: number[];
  outputFile: string;
  model: string;
  duration: string;
  startFrameStrategy: StartFrameStrategy;
  endFrameStrategy: EndFrameStrategy;
  decisionReasons: string[];
  fallbackToSingles: boolean;
  renderedDurationSec?: number;
  segments?: GenerationUnitSegment[];
  /**
   * When true, render the keyframe via Seedance R2V first and use it as the
   * Wan 2.7 `image_url`. Set by the planner when the unit routes to the
   * lip-sync model on a single-character dialogue shot. See AGENTS.md
   * rule 32.
   */
  useSeedanceKeyframe?: boolean;
  /** Model used for the Seedance keyframe stage when `useSeedanceKeyframe`. */
  keyframeModel?: string;
  /**
   * Montage units only: the timestamped beat map for the single-pass
   * generation. Written into the prompt's SEQUENCE block and consumed by the
   * montage cutter to slice the rendered clip at the exact beat boundaries.
   */
  montageBeats?: MontageBeat[];
  /**
   * Montage units only: 1-based scene index within the episode. Cut clips
   * land in the media library under `media-library/scene-NN/`.
   */
  sceneNumber?: number;
  /**
   * Shot-list montage units only: notes the generation planner
   * (`plan-generations`) writes into a shot's line of the prompt, by shot id
   * (`shotNumber` + `shotIdSuffix`, e.g. "13b"), without changing the script.
   * Typically a state change the shot must show ("the doors close, the lines
   * are cast off"), because one generation carries the first plate's state
   * forward.
   */
  shotNotes?: Record<string, string>;
  /**
   * Shot-list montage units only: takes this unit renders, counting the
   * scripted one (rule 68). Takes 2 and 3 keep the shots and move the camera;
   * the edit intercuts them. Unset or 1: one take, as before.
   */
  coverageTakes?: number;
  /** The unit is the episode's hook (its first montage unit), which gets its own take count and cuts faster. */
  coverageHook?: boolean;
}

/**
 * What decides how an episode's shots are packaged into generations: what the
 * planner of the project's route reads, and what the packaging agent reads.
 * An approved generation plan applies only while this is unchanged. A field
 * no planner of the route reads is left out (the montage settings on the
 * standard route, `continuity.from` there), and so is everything that changes
 * a shot's prompt line only: its view, dialogue, blocking, `stagedOn`,
 * `endState`, and its words, except where a plan's shot note amends them.
 */
export interface GenerationPackagingInputs {
  settings: {
    /** `resolveMontageMode`: false on the standard route (`--no-montage`). */
    montage: boolean;
    /** Montage route only. */
    grammar?: 'shots' | 'sequence';
    montageModel?: string;
    /** The montage window ceiling and floor, in seconds. */
    maxSec?: number;
    minSec?: number;
    /** Shot-list montages: coverage takes per long unit and for the hook, and the length that counts as long (rule 68). */
    coverage?: { takes: number; hookTakes: number; minSec: number };
  };
  shots: Array<{
    /** Shot id: `shotNumber` + `shotIdSuffix` ("13b"). */
    id: string;
    seconds: number;
    location: string | null;
    /** `type: 'insert'`: renders alone, unless it continues the action in a shot-list montage. */
    insert: boolean;
    /** Standard route: `type: 'establishing'` keeps the shot out of multi-shot windows. */
    establishing?: boolean;
    /** Cast names, upper case, sorted: who is in the shot (standard route and the packaging agent). */
    characters?: string[];
    /** `continuity.from` (the shot-list montage grouping and the packaging agent). */
    from?: string | null;
    /** `mustStaySingle`, or a staging ref (a staged shot renders alone whatever the flag says). */
    mustStaySingle: boolean;
    /** Standard route: `allowMultiShot: false` keeps the shot out of multi-shot windows. */
    allowMultiShot?: boolean;
    /** The use of the shot's staging ref (stage-ref): a staged shot always renders alone. */
    staged: 'plate' | 'start-frame' | null;
    /** The description names a title card (the shot renders alone). */
    titleCard: boolean;
    /** The shot renders as an exact lip-sync clip (audioStrategy, dialogue, motion, faceVisible). */
    lipSync: boolean;
    /** A shot the plan's shot note amends: sha256 (16 hex) of its description, so a rewrite stales the plan. */
    description?: string;
  }>;
}

/** How a generation plan was made (`plan-generations`), and whether a person approved it. */
export interface GenerationPlanning {
  /** `agent`: the packaging sub-agent's units, validated. `rules`: the deterministic planner. */
  by: 'agent' | 'rules';
  /** The intelligence model that planned (agent plans). */
  model?: string;
  /** sha256 (first 16 hex characters) of `inputs`. */
  packagingHash: string;
  inputs: GenerationPackagingInputs;
  /**
   * Agent plans: the units as shot ids, in script order. The plan that renders
   * is rebuilt from them with the settings of the run, so its models and frame
   * strategies are current while the packaging stays the approved one.
   */
  groups?: Array<{ shots: string[]; reason: string }>;
  /** Agent plans: every validated shot note, by shot id. Units carry the ones a prompt reads. */
  shotNotes?: Record<string, string>;
  createdAt: string;
  approved?: boolean;
  approvedBy?: string;
  approvedAt?: string;
  /** Why each split was made (after shot id N). */
  splits?: Array<{ after: string; reason: string }>;
  /** What the planner wants a person to know: risks, state changes, notes a prompt cannot use. */
  notes?: string[];
  /** Problems the validator found in the agent's answer (the plan was then made by rules). */
  problems?: string[];
}

export interface GenerationPlan {
  episode: number;
  generatedAt: string;
  units: GenerationUnit[];
  /** Set on plans made by `plan-generations` (and copied onto the rendered plan when one was used). */
  planning?: GenerationPlanning;
}

// ---------------------------------------------------------------------------
// Default Models
//
// These are sensible defaults. Override per-project via series.json videoDefaults.
// ---------------------------------------------------------------------------

// Seedance 2.5 R2V is the default for ALL THREE lanes (2026-08-07).
// Reference-first generation: consistency comes from the full reference stack
// (character sheets, location angles, storyboard blocking plates) rather than
// a start image. Seedance 2.5 is live on quote/queue only (not on GET /models),
// renders every integer 4-30s in a single pass at 480p/720p (the harness pins
// 720p for Seedance), takes up to 30 reference images, and honors @Image tags —
// the same reference-first grammar as the 2.0 R2V lane, extended to montage.
// Seedance 2.0 R2V Enhanced (the prior default; 1080p-capable, ~1.5x price)
// remains registry-known and selectable via a videoDefaults override.
export const DEFAULT_ACTION_MODEL = 'seedance-2-5-reference-to-video';
export const DEFAULT_ATMOSPHERE_MODEL = 'seedance-2-5-reference-to-video';
export const DEFAULT_CHARACTER_CONSISTENCY_MODEL = 'seedance-2-5-reference-to-video';
export const KLING_R2V_MODEL = 'kling-o3-standard-reference-to-video';

/**
 * Default model for multi-shot units (2026-08-07): Seedance 2.5 R2V — the SAME
 * reference-first lane as every other shot. Multi-beat sequences render as ONE
 * Seedance native multi-shot generation with `Lens switch.` separators
 * (rule 21), anchored to the full @Image slot plan (character sheets, blocking
 * plate, location angles), so identity AND geography hold across the internal
 * cuts. This is the lane used only when montage-first is disabled
 * (`videoDefaults.montageMode: false`); otherwise scenes ride the montage lane
 * (`DEFAULT_MONTAGE_MODEL`, also Seedance 2.5).
 *
 * The old default, `kling-o3-pro-image-to-video`, had NO `elements` and NO
 * `reference_image_urls` support — every multi-shot unit silently dropped all
 * identity anchoring (the anti-pattern 1 trap). It remains available as an
 * explicit `videoDefaults.multiShotModel` override only.
 */
export const DEFAULT_MULTISHOT_MODEL = 'seedance-2-5-reference-to-video';

/**
 * @deprecated The Kling i2v multi-shot lane is no longer the default
 * (2026-08-05) — multi-shot units render on `DEFAULT_MULTISHOT_MODEL`
 * (Seedance R2V Enhanced, reference-first). Kept resolvable for projects
 * that explicitly set `videoDefaults.multiShotModel` to it.
 */
export const KLING_MULTISHOT_MODEL = 'kling-o3-pro-image-to-video';

/** Resolve the model multi-shot units render on. */
export function resolveMultiShotModel(videoDefaults?: Pick<VideoModelDefaults, 'multiShotModel'>): string {
  return videoDefaults?.multiShotModel ?? DEFAULT_MULTISHOT_MODEL;
}

// ---------------------------------------------------------------------------
// Montage-first defaults (Seedance 2.5 branch, 2026-08-07)
//
// Seedance 2.5 R2V renders up to 30s in a single pass with up to 30 image
// references, so a whole scene of beats renders as ONE generation prompted
// with a shot list ("Shot 2 | 5-9s | <place>: ...", the default) or the
// timestamped SEQUENCE list ("[0:03-0:05] macro on the ignition ..."), the
// "Make a full trailer with Seedance 2.5" grammar. The montage cutter then
// slices the render at the planned timestamps, snapped to the detected cuts,
// into per-shot clips.
// ---------------------------------------------------------------------------

export const DEFAULT_MONTAGE_MODEL = 'seedance-2-5-reference-to-video';

/** Seedance 2.5 single-pass ceiling (every integer 4-30s at quote). */
export const DEFAULT_MONTAGE_MAX_DURATION_SEC = 30;

/** Minimum montage generation length; below this a plain single is cheaper. */
export const MONTAGE_MIN_DURATION_SEC = 4;

/** Montage-first is the default on this branch. */
export function resolveMontageMode(
  videoDefaults?: Pick<VideoModelDefaults, 'montageMode'>,
): boolean {
  return videoDefaults?.montageMode !== false;
}

/**
 * Montage prompt grammar: the shot list (default) or the SEQUENCE fallback,
 * which also brings back the SEQUENCE-era grouping and references.
 */
export function resolveMontageGrammar(
  videoDefaults?: Pick<VideoModelDefaults, 'montageGrammar'>,
): 'shots' | 'sequence' {
  return videoDefaults?.montageGrammar === 'sequence' ? 'sequence' : 'shots';
}

/** Location views a shot-list montage unit sends: staged views (default) or all of them. */
export function resolveMontageReferenceViews(
  videoDefaults?: Pick<VideoModelDefaults, 'montageReferenceViews'>,
): 'staged' | 'all' {
  return videoDefaults?.montageReferenceViews === 'all' ? 'all' : 'staged';
}

/**
 * Auto-generate storyboard blocking plates? Off by default (2026-08-13) —
 * the reference-first path relies on coherent location angles + text blocking.
 * Plates are opt-in series-wide (`videoDefaults.useStoryboardPlates: true`) or
 * on demand via `generate-storyboard-refs`.
 */
export function resolveUseStoryboardPlates(
  videoDefaults?: Pick<VideoModelDefaults, 'useStoryboardPlates'>,
): boolean {
  return videoDefaults?.useStoryboardPlates === true;
}

export function resolveMontageModel(
  videoDefaults?: Pick<VideoModelDefaults, 'montageModel'>,
): string {
  return videoDefaults?.montageModel ?? DEFAULT_MONTAGE_MODEL;
}

/**
 * Montage window ceiling, in seconds.
 *
 * This used to return a flat 30 — Seedance 2.5's single-pass max — while
 * accepting `montageModel` and ignoring it. Any montage model with a shorter
 * ladder (MiniMax H3 Max tops out at 15s) therefore got 30s windows planned
 * against it, and every one of those units failed `assertShotDurationsValid`
 * after the plan was already written. The model's own ceiling now bounds the
 * window, and an explicit `montageMaxDurationSec` is clamped to it rather than
 * overriding it into an invalid request.
 */
export function resolveMontageMaxDurationSec(
  videoDefaults?: Pick<VideoModelDefaults, 'montageMaxDurationSec' | 'montageModel'>,
): number {
  const modelCeiling = getVideoModel(resolveMontageModel(videoDefaults))?.maxDurationSec;
  const requested = videoDefaults?.montageMaxDurationSec ?? modelCeiling ?? DEFAULT_MONTAGE_MAX_DURATION_SEC;
  return modelCeiling ? Math.min(requested, modelCeiling) : requested;
}

/**
 * Shortest montage generation the montage model will actually accept.
 *
 * `MONTAGE_MIN_DURATION_SEC` (4s) is the Seedance floor; MiniMax H3 Max starts
 * at 5s and hard-400s below it. Windows under this go out as plain singles
 * instead, and unit durations are floored here.
 */
export function resolveMontageMinDurationSec(
  videoDefaults?: Pick<VideoModelDefaults, 'montageModel'>,
): number {
  const ladder = getVideoModel(resolveMontageModel(videoDefaults))?.durations ?? [];
  const floors = ladder
    .map(d => parseInt(d, 10))
    .filter(n => Number.isFinite(n));
  const ladderFloor = floors.length > 0 ? Math.min(...floors) : undefined;
  return Math.max(MONTAGE_MIN_DURATION_SEC, ladderFloor ?? MONTAGE_MIN_DURATION_SEC);
}

/**
 * Auto-edit toggle: `true` → the harness assembles the cut automatically;
 * `false` (default) → cut clips are provided in the media library only,
 * organized by scene and shot (the Venice Video Creator lane).
 */
export function resolveAutoEdit(
  videoDefaults?: Pick<VideoModelDefaults, 'autoEdit'>,
): boolean {
  return videoDefaults?.autoEdit === true;
}

/** Coverage takes (rule 68): the defaults, and the most takes a unit renders. */
export const DEFAULT_COVERAGE_TAKES = 2;
export const DEFAULT_COVERAGE_HOOK_TAKES = 3;
export const DEFAULT_COVERAGE_MIN_SEC = 10;
export const DEFAULT_COVERAGE_CUT_SEC = 2;
export const MAX_COVERAGE_TAKES = 3;

function coverageTakeCount(value: unknown, fallback: number): number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 1
    ? Math.min(value, MAX_COVERAGE_TAKES)
    : fallback;
}

/** Takes per long montage unit, counting the scripted one (1: coverage off). */
export function resolveCoverageTakes(videoDefaults?: Pick<VideoModelDefaults, 'coverageTakes'>): number {
  return coverageTakeCount(videoDefaults?.coverageTakes, DEFAULT_COVERAGE_TAKES);
}

/** Takes for the hook, the episode's first montage unit, at any length. */
export function resolveCoverageHookTakes(videoDefaults?: Pick<VideoModelDefaults, 'coverageHookTakes'>): number {
  return coverageTakeCount(videoDefaults?.coverageHookTakes, DEFAULT_COVERAGE_HOOK_TAKES);
}

/** The length from which a montage unit gets coverage takes, in seconds. */
export function resolveCoverageMinSec(videoDefaults?: Pick<VideoModelDefaults, 'coverageMinSec'>): number {
  const value = videoDefaults?.coverageMinSec;
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : DEFAULT_COVERAGE_MIN_SEC;
}

/** About how long an intercut piece holds, in seconds (never under 1). */
export function resolveCoverageCutSec(videoDefaults?: Pick<VideoModelDefaults, 'coverageCutSec'>): number {
  const value = videoDefaults?.coverageCutSec;
  return typeof value === 'number' && Number.isFinite(value) && value >= 1 ? value : DEFAULT_COVERAGE_CUT_SEC;
}

/**
 * Fallback exact-lip-sync model, used when the project's chosen family has no
 * audio-driven lane of its own. Wan 2.7 i2v inherits aspect ratio from the
 * input image and follows the exact supplied `audio_url`, but it takes no
 * reference images, so it needs the keyframe pre-pass in rule 32.
 *
 * Prefer `resolveLipSyncModel(family)` over reading this directly.
 */
export const DEFAULT_LIP_SYNC_MODEL = 'wan-2-7-image-to-video';

/**
 * Exact-lip-sync model for a family, consulted only when
 * `audioStrategy === 'lip-sync'` on visible, low/medium-motion single-speaker
 * dialogue. Native dialogue never routes through here.
 *
 * Families whose own R2V lane accepts a top-level `audio_url` stay in-family,
 * which is both cheaper and more faithful than leaving the family for Wan 2.7:
 * the R2V lane keeps the full reference stack, so identity is anchored from
 * frame 0 and the two-stage keyframe pre-pass (rule 32) is unnecessary.
 * Everything else falls back to Wan 2.7 i2v.
 */
export function resolveLipSyncModel(family: VideoFamilyPreference): string {
  switch (family) {
    case 'seedance':
    case 'auto':
      // Seedance 2.5 R2V accepts a top-level `audio_url` (quote probe
      // 2026-08-07; the i2v/t2v lanes reject it), so exact lip-sync stays
      // in-family on the default model — the reference stack keeps anchoring
      // identity from frame 0, no keyframe pre-pass needed (rule 32).
      return 'seedance-2-5-reference-to-video';
    case 'minimax-h3':
      // The only H3 lane with `audio_input: true` in GET /models.
      return 'minimax-h3-reference-to-video';
    case 'minimax-h3-max':
    case 'minimax-h3-max-turbo':
      // Same split on H3 Max: only the R2V lane reports audio_input:true, and
      // it is also the only R2V in the pair (Turbo has none).
      return 'minimax-h3-max-reference-to-video';
    case 'wan-3-0':
      // Wan 3.0 R2V lip-syncs the reference face to a dialogue MP3 sent as
      // `reference_audio_urls` (it rejects `audio_url`). Staying in-family
      // keeps the 30s duration ladder and the reference stack, and skips the
      // Wan 2.7 keyframe pre-pass (rule 32).
      return 'wan-3-0-reference-to-video';
    case 'happyhorse':
    case 'grok-imagine':
    case 'kling-o3':
    default:
      return DEFAULT_LIP_SYNC_MODEL;
  }
}

/**
 * Does this lip-sync model need the Seedance R2V keyframe pre-pass (rule 32)?
 *
 * Only models with no `reference_image_urls` lane do. Their single identity
 * anchor is the `image_url` keyframe, and a panel-derived keyframe drifts
 * mid-clip. A reference-capable lip-sync model already carries the full
 * reference stack into the render, so the extra pass is wasted spend.
 */
export function lipSyncModelNeedsKeyframe(modelId: string): boolean {
  return !MODELS_SUPPORTING_REFERENCE_IMAGES.has(modelId);
}

/**
 * Default image models for ALL panels — character-bearing and faceless alike.
 *
 * Historical note: Seedance 2.0 used to reject face-bearing input images that
 * weren't produced by `seedream-v5-lite`, so the harness forced seedream on any
 * panel with a character. **Venice removed that cross-family restriction (2026-07)**
 * — Seedance now accepts face-bearing images from any image family — so a single
 * high-quality default is used everywhere. `nano-banana-2` is the global default.
 */
export const DEFAULT_IMAGE_GENERATION_MODEL = 'nano-banana-2';
export const DEFAULT_IMAGE_EDIT_MODEL = 'nano-banana-2-edit';

/**
 * @deprecated Venice removed the Seedance seedream-only face restriction (2026-07).
 * These constants are retained only for backward-compatible imports; the harness
 * no longer forces seedream on face-bearing panels. Use
 * `DEFAULT_IMAGE_GENERATION_MODEL` / `DEFAULT_IMAGE_EDIT_MODEL` instead.
 */
export const SEEDANCE_FACE_GENERATION_MODEL = 'seedream-v5-lite';
export const SEEDANCE_FACE_EDIT_MODEL = 'seedream-v5-lite-edit';

/**
 * @deprecated Venice removed the Seedance face-image family restriction (2026-07).
 * Seedance now accepts face-bearing images from any image family; these sets are
 * kept only so older imports keep compiling.
 */
export const SEEDANCE_COMPATIBLE_GENERATION_MODELS = new Set<string>([
  'seedream-v5-lite',
]);
export const SEEDANCE_COMPATIBLE_EDIT_MODELS = new Set<string>([
  'seedream-v5-lite-edit',
]);

/** True when the model id belongs to the Seedance 2.0 family. */
export function isSeedanceVideoModel(modelId: string): boolean {
  return modelId.startsWith('seedance-');
}

/**
 * Atmosphere/i2v fallback when the user is on a Seedance default but the
 * images in the request are not Seedance-compatible (or the user is in a
 * region where Seedance is unavailable).
 */
export const SEEDANCE_FALLBACK_ATMOSPHERE_MODEL = 'veo3.1-fast-image-to-video';
export const SEEDANCE_FALLBACK_R2V_MODEL = KLING_R2V_MODEL;

export const VIDEO_NO_MUSIC_SUFFIX = 'No background music. Only generate dialogue, ambient sound, and sound effects.';

// ---------------------------------------------------------------------------
// Model Capability Sets
//
// Derived from the model registry but kept here as fast lookup sets for
// the video generator and prompt builder.
// ---------------------------------------------------------------------------

export const MODELS_SUPPORTING_ELEMENTS = new Set([
  'kling-o3-standard-reference-to-video',
  'kling-o3-pro-reference-to-video',
  'kling-o3-4k-reference-to-video',
]);

export const MODELS_SUPPORTING_REFERENCE_IMAGES = new Set([
  'seedance-2-5-reference-to-video',
  'seedance-2-5-enhanced-reference-to-video',
  'kling-o3-standard-reference-to-video',
  'kling-o3-pro-reference-to-video',
  'kling-o3-4k-reference-to-video',
  'kling-v3-4k-reference-to-video',
  'seedance-2-0-reference-to-video',
  'seedance-2-0-enhanced-reference-to-video',
  'seedance-2-0-fast-reference-to-video',
  'happyhorse-1-0-reference-to-video',
  // HappyHorse 1.1 R2V accepts up to 9 reference images (flat reference_image_urls).
  'happyhorse-1-1-reference-to-video',
  // MiniMax H3 R2V takes a flat reference_image_urls array (9-image budget).
  'minimax-h3-reference-to-video',
  // MiniMax H3 Max R2V — same flat array. Venice documents a 256px minimum
  // short side and a 0.4-2.5 aspect window on its reference images.
  'minimax-h3-max-reference-to-video',
  'pixverse-c1-reference-to-video',
  'grok-imagine-reference-to-video',
  // Live catalog sync 2026-09-07: R2V lanes of the newly-registered families.
  'minimax-hailuo-03-reference-to-video',
  'wan-3-0-prime-reference-to-video',
  'seedance-2-0-reference-to-video-basic',
  // Wan 2.7 R2V uses per_reference_audio (elements[].audio_url) for lip-sync;
  // it still exposes reference_image_urls at the API level.
  'wan-2-7-reference-to-video',
  'wan-2.6-reference-to-video',
  // Wan 3.0 R2V (standard + enhanced). Reference images need a short side
  // of at least 240px.
  'wan-3-0-reference-to-video',
  'wan-3-0-enhanced-reference-to-video',
  'vidu-q3-image-to-video',
  'vidu-q3-text-to-video',
  // Drift triage 2026-10-06: twins / tier variants of lanes above (see models.ts).
  'grok-imagine-1-5-reference-to-video-private',
  'grok-imagine-reference-to-video-private',
  'minimax-h3-enhanced-reference-to-video',
  'seedance-2-0-fast-reference-to-video-basic',
  'seedance-2-5-reference-to-video-basic',
  'seedance-2-5-us-reference-to-video-private',
  'wan-3-0-prime-pro-reference-to-video',
  'wan-3-0-pro-reference-to-video',
  // Catalog sync 2026-12-09.
  'gemini-omni-flash-1-1-reference-to-video',
  'seedance-2-0-mini-reference-to-video',
  'seedance-2-0-mini-reference-to-video-basic',
  'seedance-2-5-edit-video',
  'seedance-2-5-edit-video-basic',
  'seedance-2-5-flash-reference-to-video',
  'seedance-2-5-flash-reference-to-video-basic',
  'seedance-2-5-flash-edit-video',
  'seedance-2-5-flash-edit-video-basic',
  'happywan-reference-to-video',
  'happywan-video-to-video',
  'happywan-prime-reference-to-video',
  'happywan-prime-video-to-video',
  'minimax-h3-max-recast',
  'kling-v4-reference-to-video',
  'kling-v4-video-to-video',
  'kling-v4-flash-reference-to-video',
  'kling-v4-flash-video-to-video',
  'gemini-omni-flash-reference-to-video',
  'minimax-h3-hyper-reference-to-video',
  'minimax-h3-chili-reference-to-video',
]);

export const MODELS_SUPPORTING_SCENE_IMAGES = new Set([
  'kling-o3-standard-reference-to-video',
  'kling-o3-pro-reference-to-video',
  'kling-o3-4k-reference-to-video',
  'kling-v3-4k-reference-to-video',
]);

export const MODELS_SUPPORTING_END_IMAGE = new Set([
  'kling-v3-pro-image-to-video',
  'kling-v3-standard-image-to-video',
  'kling-v3-4k-reference-to-video',
  'kling-o3-pro-image-to-video',
  'kling-o3-standard-image-to-video',
  'kling-o3-4k-image-to-video',
  'kling-o3-pro-reference-to-video',
  'kling-o3-standard-reference-to-video',
  'kling-o3-4k-reference-to-video',
  'kling-2.6-pro-image-to-video',
  'kling-2.5-turbo-pro-image-to-video',
  'pixverse-v5.6-transition',
  'pixverse-c1-transition',
  // Wan 2.7 i2v was listed here for keyframe bookending, but the live queue
  // REJECTS end_image_url on Wan 2.7 i2v (Uncensored/Spicy): "This model does
  // not support end_image_url" — probed 2026-07-06 (Venice Video Creator app
  // sync). The VideoModelSpec entries already said supportsEndImage: false;
  // this set had drifted from them. Removed 2026-08-06.
  // Drift triage 2026-10-06: twins / tier variants of lanes above (see models.ts).
  'flux-3-first-last-frame-to-video',
  'kling-v3-turbo-pro-image-to-video',
  'kling-v3-turbo-standard-image-to-video',
  // Catalog sync 2026-12-09: the description says the lane takes a last frame.
  'happywan-image-to-video',
  'happywan-prime-image-to-video',
  'kling-v4-image-to-video',
  'flux-3-max-image-to-video',
]);

export const MODELS_USING_IMAGE_TAGS = new Set([
  // Seedance 2.5 R2V is pure-reference like 2.0 R2V and honors @ImageN tags
  // (same prompt grammar per the 2.5 release notes; quote probed 2026-08-07).
  'seedance-2-5-reference-to-video',
  'seedance-2-5-enhanced-reference-to-video',
  'seedance-2-0-reference-to-video',
  'seedance-2-0-enhanced-reference-to-video',
  'seedance-2-0-fast-reference-to-video',
  'seedance-2-0-reference-to-video-basic',
  'grok-imagine-reference-to-video',
  // MiniMax H3 R2V REQUIRES pure reference mode: sending `image_url` alongside
  // `reference_image_urls` is a hard 400 ("image_url and end_image_url cannot
  // be combined with reference media for this model", probed 2026-07-31), so
  // it has to be in this set or every H3 character shot fails at queue time.
  // It honors @ImageN tags — same probe, a paid 5s render placed both tagged
  // characters exactly per their @Image1/@Image2 assignments.
  'minimax-h3-reference-to-video',
  // MiniMax H3 Max R2V. Unlike base H3 R2V, /video/quote ACCEPTED `image_url`
  // alongside `reference_image_urls` (probe 2026-09-03) — but quote validates
  // less than queue, and pure-reference is the right mode regardless: it drops
  // the start frame so the reference stack keeps compositional authority, and
  // it is what makes @ImageN tags resolve. Kept in-set for family parity.
  'minimax-h3-max-reference-to-video',
  // HappyHorse 1.1 R2V honors @ImageN prompt mentions — probed 2026-07-30
  // (quote accepted @ImageN prompt + 9 refs + reference_audio_urls with no
  // image_url; paid 3s render placed both tagged characters correctly per
  // the prompt's @Image1/@Image2 assignments). NOTE: quote did NOT reject a
  // 10th ref, but we keep the documented 9-image budget.
  'happyhorse-1-1-reference-to-video',
  // Drift triage 2026-10-06: twins / tier variants of lanes above (see models.ts).
  'grok-imagine-1-5-reference-to-video-private',
  'grok-imagine-reference-to-video-private',
  'minimax-h3-enhanced-reference-to-video',
  'seedance-2-0-fast-reference-to-video-basic',
  'seedance-2-5-reference-to-video-basic',
  'seedance-2-5-us-reference-to-video-private',
  // Catalog sync 2026-12-09. Seedance Flash and Mini keep the Seedance R2V
  // @Image grammar. Hyper and Chili state @Image1 in the catalog, like base H3.
  'seedance-2-5-flash-reference-to-video',
  'seedance-2-5-flash-reference-to-video-basic',
  'seedance-2-0-mini-reference-to-video',
  'seedance-2-0-mini-reference-to-video-basic',
  'minimax-h3-hyper-reference-to-video',
  'minimax-h3-chili-reference-to-video',
]);

export const MODELS_SUPPORTING_AUDIO_INPUT = new Set([
  'wan-2.6-image-to-video',
  'wan-2.6-text-to-video',
  'wan-2.6-flash-image-to-video',
  'wan-2.6-reference-to-video',
  'wan-2.5-preview-image-to-video',
  'wan-2.5-preview-text-to-video',
  // Wan 2.7 lip-sync family
  'wan-2-7-image-to-video',
  'wan-2-7-spicy-image-to-video',
  'wan-2-7-text-to-video',
  'wan-2-7-video-to-video',
  // Seedance 2.0 R2V family — GET /models reports audio_input:false, but a live
  // queue probe (2026-07-23) accepted top-level `audio_url` on all three R2V
  // variants (real job completed on Fast R2V); i2v/t2v still reject it. Kept in
  // sync with the audioInput:true specs in models.ts (registry-coverage test).
  'seedance-2-0-reference-to-video',
  'seedance-2-0-enhanced-reference-to-video',
  'seedance-2-0-fast-reference-to-video',
  // Seedance 2.5 R2V — quote probe (2026-08-07) accepted a top-level
  // `audio_url` (plus reference_audio_urls + reference_video_urls); the
  // i2v/t2v 2.5 lanes reject it. Matches the audioInput:true spec in
  // models.ts (registry-coverage test) and is the default exact-lip-sync
  // lane for the seedance/auto family (resolveLipSyncModel).
  'seedance-2-5-reference-to-video',
  'seedance-2-5-enhanced-reference-to-video',
  // MiniMax H3 R2V — GET /models reports audio_input:true on the R2V variant
  // only; the t2v/i2v lanes report false and are deliberately left out.
  'minimax-h3-reference-to-video',
  // MiniMax H3 Max R2V — same audio_input:true split (t2v/i2v report false).
  'minimax-h3-max-reference-to-video',
  // Live catalog sync 2026-09-07: the live-listed Seedance 2.0 "basic" R2V id
  // reports audio_input:true (matches the audioInput:true spec in models.ts).
  'seedance-2-0-reference-to-video-basic',
  // Drift triage 2026-10-06: twins / tier variants of lanes above (see models.ts).
  'minimax-h3-enhanced-reference-to-video',
  'seedance-2-0-fast-reference-to-video-basic',
  'seedance-2-5-reference-to-video-basic',
  'seedance-2-5-us-reference-to-video-private',
  // Catalog sync 2026-12-09. audio_input is true on these lanes.
  'seedance-2-0-mini-reference-to-video',
  'seedance-2-0-mini-reference-to-video-basic',
  'seedance-2-5-edit-video',
  'seedance-2-5-edit-video-basic',
  'seedance-2-5-flash-reference-to-video',
  'seedance-2-5-flash-reference-to-video-basic',
  'seedance-2-5-flash-edit-video',
  'seedance-2-5-flash-edit-video-basic',
  'minimax-h3-hyper-reference-to-video',
  'minimax-h3-chili-reference-to-video',
]);

/**
 * Models that accept per-reference `audio_url` inside `elements[]`.
 *
 * Wan 2.7 R2V is the only one today. Each `elements[].audio_url` drives a
 * different speaker's lip-sync inside a single render — useful for
 * multi-character speaking scenes. NOT interchangeable with the global
 * `audio_url` field used by the i2v / t2v variants.
 */
export const MODELS_SUPPORTING_PER_REFERENCE_AUDIO = new Set([
  'wan-2-7-reference-to-video',
]);

/**
 * Models that accept `reference_audio_urls` — voice-donor clips bound
 * in-prompt as @Audio1, @Audio2, … to keep a character's voice (timbre,
 * accent, pacing) consistent across shots. Up to 3 clips, 2-15s each,
 * ≤15s aggregate, wav/mp3, ≤15MB per file, and Venice REQUIRES at least
 * one reference image alongside them (audio-only is rejected at
 * validation). Mirror of `MODELS_SUPPORTING_AUDIO_INPUT` — kept here as a
 * fast lookup set for the video generator. Confirmed live via /video/quote
 * (HTTP 200) 2026-07-23 on all four; these do NOT set `audio_input: true`
 * in GET /models, so reference audio is a separate capability from the
 * lip-sync `audio_url` lane.
 */
export const MODELS_SUPPORTING_REFERENCE_AUDIO = new Set([
  'seedance-2-5-reference-to-video',
  'seedance-2-5-enhanced-reference-to-video',
  'seedance-2-0-reference-to-video',
  'seedance-2-0-enhanced-reference-to-video',
  'seedance-2-0-fast-reference-to-video',
  'seedance-2-0-reference-to-video-basic',
  'happyhorse-1-1-reference-to-video',
  // Drift triage 2026-10-06: twins / tier variants of lanes above (see models.ts).
  'seedance-2-0-fast-reference-to-video-basic',
  'seedance-2-5-reference-to-video-basic',
  'seedance-2-5-us-reference-to-video-private',
  // Catalog sync 2026-12-09. Same Seedance R2V request shape; the catalog
  // description names reference audio. Not paid-probed on these lanes.
  'seedance-2-5-flash-reference-to-video',
  'seedance-2-5-flash-reference-to-video-basic',
  'seedance-2-0-mini-reference-to-video',
  'seedance-2-0-mini-reference-to-video-basic',
]);

/**
 * Models whose exact lip-sync takes the dialogue MP3 as a
 * `reference_audio_urls` entry rather than `audio_url`. The clip is the
 * performance to follow (the render's audio is that file, verbatim, when the
 * render is at least as long as the clip), not a voice donor. Mirror of
 * `lipSyncViaReferenceAudio: true` in models.ts.
 */
export const MODELS_LIP_SYNC_VIA_REFERENCE_AUDIO = new Set([
  'wan-3-0-reference-to-video',
]);

/**
 * Reference-audio ceiling per render on the lip-sync-via-reference-audio lane,
 * summed across clips. Probed 2026-09-28 on Wan 3.0 R2V: 10s and 14s clips
 * render; 16s, 20s, 25s, and 9.8s + 14.1s split across two clips all fail at
 * retrieve with 422 "Audio duration exceeds the maximum allowed. Maximum is 30
 * seconds." (the message overstates the cap). Queue accepts the job first,
 * so the harness refuses over-cap audio before queueing.
 */
export const LIP_SYNC_REFERENCE_AUDIO_MAX_SEC = 15;

/**
 * Per-model reference_image_urls budget. The Venice API cap is 9 (per the
 * venice-video SKILL.md params table); models not listed here fall back to
 * the legacy conservative cap of 4. The old universal `.slice(0, 4)` was a
 * harness convention, NOT the API limit — Seedance 2.0 R2V and HappyHorse
 * 1.1 R2V both accept up to 9 flat reference images, which is what makes the
 * full reference stack (character sheets + multi-angle locations + storyboard
 * blocking plates) possible.
 */
export const MAX_REFERENCE_IMAGES_BY_MODEL: Record<string, number> = {
  // Seedance 2.5 raises the image-reference ceiling to 30 (release notes:
  // up to 30 image / 10 video / 10 audio, 50 total). The quote endpoint does
  // not police the count, so this budget is the harness-side enforcement.
  'seedance-2-5-reference-to-video': 30,
  'seedance-2-5-enhanced-reference-to-video': 30,
  'seedance-2-0-reference-to-video': 9,
  'seedance-2-0-enhanced-reference-to-video': 9,
  'seedance-2-0-fast-reference-to-video': 9,
  'seedance-2-0-reference-to-video-basic': 9,
  'minimax-hailuo-03-reference-to-video': 9,
  'wan-3-0-prime-reference-to-video': 9,
  'happyhorse-1-1-reference-to-video': 9,
  'minimax-h3-reference-to-video': 9,
  'minimax-h3-max-reference-to-video': 9,
  'wan-3-0-reference-to-video': 9,
  'wan-3-0-enhanced-reference-to-video': 9,
  // Catalog sync 2026-12-09. Flash and Kling 4.0 say "up to 10". Mini uses
  // the Seedance 2.0 ceiling; its own cap is not stated.
  'seedance-2-5-flash-reference-to-video': 10,
  'seedance-2-5-flash-reference-to-video-basic': 10,
  'seedance-2-0-mini-reference-to-video': 9,
  'seedance-2-0-mini-reference-to-video-basic': 9,
  'kling-v4-reference-to-video': 10,
  'kling-v4-flash-reference-to-video': 10,
  'kling-v4-video-to-video': 10,
  'kling-v4-flash-video-to-video': 10,
};

export const DEFAULT_MAX_REFERENCE_IMAGES = 4;

export function getMaxReferenceImages(modelId: string): number {
  return MAX_REFERENCE_IMAGES_BY_MODEL[modelId] ?? DEFAULT_MAX_REFERENCE_IMAGES;
}

// ---------------------------------------------------------------------------
// Video Element (for elements param)
// ---------------------------------------------------------------------------

export interface VideoElement {
  frontalImageUrl?: string;
  referenceImageUrls?: string[];
  videoUrl?: string;
  /**
   * Per-reference audio for Wan 2.7 R2V (`per_reference_audio: true`).
   * When set, this element's character lip-syncs to the supplied audio
   * while other characters in the same render stay silent. NOT used by
   * models that lack `MODELS_SUPPORTING_PER_REFERENCE_AUDIO`.
   *
   * Pass as a data URL or a local file path — `audioPath` is preferred so
   * the audio pre-flight pad can run.
   */
  audioUrl?: string;
  audioPath?: string;
}

// ---------------------------------------------------------------------------
// Character Appearance Defaults
//
// These are used by the prompt builder when constructing character descriptions
// for image and video generation. Override per-project or per-character as needed.
// ---------------------------------------------------------------------------

export const FEMALE_BASE_TRAITS = 'beautiful, elegant, detailed features';
export const MALE_BASE_TRAITS = 'handsome, strong features, detailed features';
