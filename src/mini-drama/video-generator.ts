import { writeFile, mkdir, appendFile } from 'node:fs/promises';
import { join, dirname, basename, resolve as resolvePath } from 'node:path';
import { copyFileSync, existsSync, mkdtempSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { spawnSync } from 'node:child_process';
import { measureLipSyncFidelity, type LipSyncFidelity } from './lip-sync-fidelity.js';
import type { VeniceClient } from '../venice/client.js';
import { VeniceRequestError } from '../venice/client.js';
import type {
  GenerationPlan,
  GenerationUnit,
  GenerationUnitSegment,
  SeriesState,
  ShotScript,
  VideoElement,
} from 'venice-video-harness/core/series/types.js';
import {
  MODELS_SUPPORTING_ELEMENTS,
  MODELS_SUPPORTING_REFERENCE_IMAGES,
  MODELS_SUPPORTING_SCENE_IMAGES,
  MODELS_SUPPORTING_END_IMAGE,
  MODELS_SUPPORTING_AUDIO_INPUT,
  MODELS_SUPPORTING_PER_REFERENCE_AUDIO,
  MODELS_SUPPORTING_REFERENCE_AUDIO,
  MODELS_LIP_SYNC_VIA_REFERENCE_AUDIO,
  LIP_SYNC_REFERENCE_AUDIO_MAX_SEC,
  MODELS_USING_IMAGE_TAGS,
  isSeedanceVideoModel,
  DEFAULT_CHARACTER_CONSISTENCY_MODEL,
  getMaxReferenceImages,
  resolveCoverageCutSec,
} from 'venice-video-harness/core/series/types.js';
import { padAudioForModel, probeAudioDurationSec } from '../venice/audio-preflight.js';
import { generateSpeech } from '../venice/audio.js';
import { getCharacterDir, getLocationDir, getLocation } from '../series/manager.js';
import { locationPlateOrder } from './reference-slots.js';
import {
  buildMontagePrompt,
  buildMultiShotPrompt,
  buildVideoPrompt,
  resolveVideoModel,
  type MiniDramaVideoPrompt,
} from './prompt-builder.js';
import { cutMontageIntoShots } from './montage.js';
import {
  COVERAGE_TAKE_ANGLES,
  coverageAngleOf,
  coverageClipMetadata,
  coverageCutCount,
  coverageCutList,
  coverageCutListFile,
  coverageEditFile,
  coverageMasterFile,
  coverageTakeDir,
  coverageTakeFromCut,
  coverageTakeJoins,
  planCoverageEdit,
  renderCoverageClips,
  reviewCoverageEdit,
  type CoverageTake,
} from './coverage.js';
import { speaksOnCamera } from './video-qa.js';
import {
  generateVoiceReference,
  resolveVoiceReferenceAbsPath,
  VOICE_REF_MIN_SEC,
  VOICE_REF_MAX_SEC,
} from './voice-reference.js';
import { mustRenderAsExactLipSync, parseShotDuration, resolveUnitShots } from './generation-planner.js';
import { dialogueFileForShot, shotIdOf, shotKey } from './shot-paths.js';
import { getVideoModel, i2vRejectsFaceStartFrame, modelSupportsDuration, resolveBitrateMode, validateCameraTrajectory, type BitrateMode } from 'venice-video-harness/core/venice/models.js';
import type { CameraKeyframe } from 'venice-video-harness/core/venice/types.js';
import { assertFacesOffCompatible, FacesOffModelError } from '../venice/seedance-preflight.js';
import { appendRecipePass, readShotRecipe } from '../venice/recipe.js';
import { readImageProvenance } from '../venice/provenance.js';
import {
  generateVideosCommand,
  pickedPlate,
  pickedStartFrame,
  repickArgs,
  stageRefCommand,
  stagedClipIsStale,
  stagingJobTag,
  stagingMetadata,
  stagingRefPath,
} from './staging.js';
import { classifyVideoRetrieveStatus, VideoGenerationFailedError } from '../venice/video.js';
import {
  clearPendingJob,
  findPendingJob,
  recordPendingJob,
  touchPendingJob,
  type PendingJob,
} from '../venice/job-store.js';
import {
  abortableSleep,
  isAbortError,
  reportProgress,
  throwIfAborted,
} from '../venice/operation-context.js';
import { hasLinePrefix, runWithLinePrefix } from '../venice/line-prefix.js';
import { classifyVideoQueueRefusal, parseProviderRefusal, type VideoRefusal } from '../venice/refusal.js';

const VIDEO_QUEUE_PATH = '/api/v1/video/queue';
const VIDEO_RETRIEVE_PATH = '/api/v1/video/retrieve';
const VIDEO_COMPLETE_PATH = '/api/v1/video/complete';
const POLL_INTERVAL_MS = 10_000;
/** With units rendering side by side, an unchanged poll status is reprinted this often. */
const POLL_LINE_EVERY_MS = 60_000;
const MULTISHOT_RETRY_DELAY_MS = 15_000;
/** Units `generateEpisodeVideos` renders at once unless told otherwise. */
export const DEFAULT_RENDER_CONCURRENCY = 3;
/**
 * Ceiling on a single shot's poll loop. Generous relative to real render times
 * (~30 min worst case) but finite: the loop used to be `while (true)`, so a job
 * that never resolved hung the process forever.
 */
const MAX_POLL_MS = 60 * 60 * 1000;
/** Consecutive /retrieve failures tolerated before abandoning a shot. */
const MAX_CONSECUTIVE_POLL_ERRORS = 6;

/**
 * True when Venice no longer recognises a queue id -- the job was reaped or
 * never existed. Only meaningful for a resumed id; a fresh one just failed.
 */
function isQueueGoneError(error: unknown): boolean {
  return error instanceof VeniceRequestError
    && (error.status === 400 || error.status === 404 || error.status === 410);
}

function runCommand(command: string, args: string[]): string {
  const result = spawnSync(command, args, {
    encoding: 'utf-8',
    stdio: 'pipe',
  });
  if (result.error) throw result.error;
  if (result.status !== 0) {
    const stderr = typeof result.stderr === 'string' ? result.stderr.trim() : '';
    const stdout = typeof result.stdout === 'string' ? result.stdout.trim() : '';
    const detail = stderr || stdout || `exit code ${result.status}`;
    throw new Error(`${command} failed: ${detail}`);
  }
  return typeof result.stdout === 'string' ? result.stdout : '';
}

interface QueueResponse {
  model: string;
  queue_id: string;
}

function sleep(ms: number): Promise<void> {
  return new Promise(r => setTimeout(r, ms));
}

/**
 * Extract a frame near the end of a clip. `secondsFromEnd` (default 0) moves
 * the target earlier — stream mode uses it to step back through the previous
 * beat when the true last frame is rejected server-side as a start frame.
 */
export function extractLastFrame(videoPath: string, outputPath: string, secondsFromEnd = 0): void {
  // Probe the VIDEO stream duration, not the container: a longer audio track
  // puts the container end past the last decodable frame, and ffmpeg exits 0
  // having written nothing (loop-mode chaining hit this on MiniMax clips).
  const durationStr = runCommand('ffprobe', [
    '-v',
    'error',
    '-select_streams',
    'v:0',
    '-show_entries',
    'stream=duration',
    '-of',
    'csv=p=0',
    videoPath,
  ]).trim();
  let duration = parseFloat(durationStr);
  if (!Number.isFinite(duration)) {
    // Some files carry no per-stream duration; fall back to the container's.
    const formatStr = runCommand('ffprobe', [
      '-v',
      'error',
      '-show_entries',
      'format=duration',
      '-of',
      'csv=p=0',
      videoPath,
    ]).trim();
    duration = parseFloat(formatStr);
  }
  // Step back in widening offsets until a frame actually lands on disk.
  for (const back of [0.1, 0.3, 0.6, 1.0]) {
    const seekTo = Math.max(0, duration - secondsFromEnd - back);
    runCommand('ffmpeg', [
      '-y',
      '-ss',
      String(seekTo),
      '-i',
      videoPath,
      '-frames:v',
      '1',
      outputPath,
    ]);
    if (existsSync(outputPath)) return;
  }
  throw new Error(`ffmpeg could not extract a frame from ${videoPath}`);
}

function extractFirstFrame(videoPath: string, outputPath: string): void {
  runCommand('ffmpeg', [
    '-y',
    '-i',
    videoPath,
    '-frames:v',
    '1',
    '-q:v',
    '2',
    outputPath,
  ]);
}

function resolveDialogueShotId(shot: ShotScript): string | number {
  return shot.shotIdSuffix ? `${shot.shotNumber}${shot.shotIdSuffix}` : shot.shotNumber;
}

/**
 * Resolves the path to the dialogue MP3 for a shot, generating it inline
 * via Venice TTS if the shot has a locked voice and the file does not yet
 * exist. Returns undefined when the shot has no usable voice and no
 * pre-existing audio — the caller should fall back to letting the video model
 * synthesize audio from the prompt's dialogue block.
 */
async function ensureDialogueAudio(
  client: VeniceClient,
  series: SeriesState,
  shot: ShotScript,
  audioDir: string,
): Promise<string | undefined> {
  if (!shot.dialogue) return undefined;
  const shotId = resolveDialogueShotId(shot);
  const target = dialogueFileForShot(audioDir, shotId);
  if (existsSync(target)) return target;

  const character = series.characters.find(
    c => c.name.toUpperCase() === shot.dialogue!.character.toUpperCase(),
  );
  if (!character?.voiceId) {
    console.warn(
      `  No locked voice for ${shot.dialogue.character}; skipping inline TTS — the video model will synthesize from the prompt.`,
    );
    return undefined;
  }

  await mkdir(audioDir, { recursive: true });
  console.log(
    `  Inline TTS: shot ${shotKey(shotId)} [${character.name}, voice=${character.voiceName ?? character.voiceId}]`,
  );
  try {
    await generateSpeech(
      client,
      {
        voiceId: character.voiceId,
        text: shot.dialogue.line,
        prompt: character.voiceDescription,
      },
      target,
    );
    return target;
  } catch (err) {
    console.warn(`  Inline TTS failed (${(err as Error).message}); falling back to model-synthesized audio.`);
    return undefined;
  }
}

interface SeedanceKeyframeArtifacts {
  keyframePngPath: string;
  stageAVideoPath: string;
  dialogueAudioPath?: string;
  referenceImagePaths: string[];
}

/**
 * Stage A + Stage B of AGENTS.md rule 32: render a Seedance R2V identity-
 * lock pass (no audio, all character refs) and extract frame 1 as a PNG.
 * Returns paths for both the intermediate video and the keyframe so the
 * caller can wire them into the Wan 2.7 i2v stage and the saved metadata.
 *
 * Throws on any failure; the caller is responsible for falling back to
 * the panel-anchored single-pass render.
 */
async function renderSeedanceKeyframe(
  client: VeniceClient,
  series: SeriesState,
  shot: ShotScript,
  sceneDir: string,
  outputVideoPath: string,
  previousShot: ShotScript | undefined,
): Promise<SeedanceKeyframeArtifacts> {
  const stageAVideoPath = outputVideoPath.replace(/\.mp4$/, '-r2v-keyframe.mp4');
  const keyframePngPath = outputVideoPath.replace(/\.mp4$/, '-r2v-keyframe.png');

  if (existsSync(keyframePngPath) && existsSync(stageAVideoPath)) {
    // A keyframe rendered before the shot's plate staging ref was picked does
    // not carry the pick; Stage A renders again so the pick reaches the clip.
    const plate = pickedPlate(series, shot);
    const sentRefs = await renderedReferencePaths(stageAVideoPath);
    if (!plate || sentRefs?.some(path => resolvePath(path) === resolvePath(plate.path))) {
      console.log(`  Stage A: reusing existing keyframe ${keyframePngPath}`);
      return {
        keyframePngPath,
        stageAVideoPath,
        referenceImagePaths: sentRefs ?? collectReferenceImagePathsForShot(series, shot),
      };
    }
    console.log('  Stage A: the existing keyframe predates the shot\'s staging ref; rendering it again');
  }

  // Re-route the shot to Seedance R2V by cloning it with no dialogue and
  // forcing motion to 'high' (the planner skips Wan 2.7 routing on both
  // signals). This re-uses the entire prompt-builder pipeline including
  // the Seedance compatibility pre-flight and image-tag handling.
  const stageAShot: ShotScript = {
    ...shot,
    dialogue: null,
    motion: 'high',
    useReferenceImages: true,
  };
  const stageAPrompt = buildVideoPrompt(stageAShot, series, previousShot);
  // Wan 2.7's audio + R2V's audio metadata don't mix — force off explicitly.
  stageAPrompt.audio = false;

  if (!isSeedanceVideoModel(stageAPrompt.model)) {
    // Defensive: if the series's character consistency model isn't a Seedance
    // family member, we still skip lip-sync at this stage but warn the user
    // since the keyframe may inherit drift from the chosen model.
    console.warn(
      `  Stage A: characterConsistencyModel=${stageAPrompt.model} is not Seedance — keyframe will inherit that model's identity behavior.`,
    );
  }

  const panelPath = getShotPanelPath(sceneDir, resolveDialogueShotId(shot));
  const { elements, referenceImagePaths } = resolveCharacterElements(series, stageAShot, stageAPrompt);

  console.log(`  Stage A/3: ${stageAPrompt.model} keyframe render (identity lock, no audio)`);
  // Tagged with the shot's staging ref, like the clip: a keyframe render
  // queued before a pick is collected (it is paid for) and then rendered
  // again from the current inputs, so the keyframe carries the pick.
  const resumed: { tag?: string; seen: boolean } = { seen: false };
  const stageAOptions: RenderVideoOptions = {
    prompt: stageAPrompt,
    anchorImagePath: panelPath,
    outputPath: stageAVideoPath,
    elements,
    referenceImagePaths,
    aspectRatio: series.storyboardAspectRatio ?? '16:9',
    seedanceCompatibility: series.videoDefaults.seedanceCompatibility,
    characters: stageAShot.characters,
    project: series.outputDir,
    jobTag: stagingJobTag(shot),
    onResumed: job => { resumed.seen = true; resumed.tag = job.tag; },
  };
  await renderVideoFile(client, stageAOptions);
  if (resumed.seen && resumed.tag !== stagingJobTag(shot)) {
    console.log('  Stage A: the collected keyframe render was queued from other inputs; rendering it again from the current ones');
    await renderVideoFile(client, { ...stageAOptions, forceRequeue: true, onResumed: undefined });
  }

  console.log(`  Stage B/3: extracting first frame -> ${keyframePngPath}`);
  extractFirstFrame(stageAVideoPath, keyframePngPath);
  if (!existsSync(keyframePngPath)) {
    throw new Error(`Stage B keyframe extraction produced no file at ${keyframePngPath}`);
  }
  await appendRecipePass(keyframePngPath, {
    kind: 'mechanical',
    role: 'mechanical',
    model: 'ffmpeg',
    label: 'keyframe extraction (frame 1 of Seedance R2V identity-lock pass)',
    anchorImagePath: stageAVideoPath,
  });

  return {
    keyframePngPath,
    stageAVideoPath,
    referenceImagePaths: referenceImagePaths ?? [],
  };
}

/** The reference images the latest render of a clip was sent, from its recipe sidecar. */
async function renderedReferencePaths(videoPath: string): Promise<string[] | undefined> {
  const recipe = await readShotRecipe(videoPath);
  const pass = recipe?.passes.filter(item => item.kind === 'video-generate').pop();
  return pass?.referenceImagePaths;
}

function collectReferenceImagePathsForShot(
  series: SeriesState,
  shot: ShotScript,
  modelId: string = DEFAULT_CHARACTER_CONSISTENCY_MODEL,
): string[] {
  const budget = getMaxReferenceImages(modelId);
  const resolved = shot.characters
    .map(name => series.characters.find(c => c.name.toUpperCase() === name.toUpperCase()))
    .filter(Boolean) as typeof series.characters;
  if (resolved.length === 0) return [];
  return resolved
    .slice(0, budget)
    .flatMap(c => {
      const dir = getCharacterDir(series, c.name);
      return ['front.png', 'three-quarter.png']
        .map(f => join(dir, f))
        .filter(p => existsSync(p));
    })
    .slice(0, budget);
}

function imageToDataUri(imagePath: string, mimeType = 'image/png'): string {
  const buffer = readFileSync(imagePath);
  return `data:${mimeType};base64,${buffer.toString('base64')}`;
}

/**
 * Resolve the best location reference image for a shot. Closer shot types
 * (close-up / reaction / insert) prefer the medium ref; everything else
 * prefers the wide establishing ref. Falls back through the other angles.
 * Returns undefined when the shot has no location or no ref images exist.
 * A plate staging ref (stage-ref) stands in for the plates: the view it was
 * edited from must not reach the model, or what the edit removed comes back.
 */
function getLocationRefPath(series: SeriesState, shot: ShotScript): string | undefined {
  const staged = pickedPlate(series, shot);
  if (staged) return staged.path;
  if (!shot.location) return undefined;
  const loc = getLocation(series, shot.location);
  if (!loc) return undefined;
  const dir = getLocationDir(series, loc.slug);
  // The shot's own view first (plateView), else north (hero plate), then the
  // derived plates, then legacy names for pre-2026-10-05 projects.
  for (const f of locationPlateOrder(shot)) {
    const p = join(dir, f);
    if (existsSync(p)) return p;
  }
  return undefined;
}

/**
 * Fold a location reference into the character reference_image_urls for a
 * Seedance / HappyHorse R2V shot. Characters come first (one ref per
 * character to keep the @ImageN mapping aligned with the prompt's
 * characterElements), then the location takes the last free slot within the
 * per-model budget (9 on Seedance R2V / HappyHorse 1.1 R2V).
 *
 * LEGACY fallback: shots whose prompt carries a full `referenceSlots` plan
 * (the normal path on @Image-tag models) never reach this — the slot plan
 * already interleaves characters, storyboard plates, and location angles.
 */
function foldLocationIntoReferences(
  series: SeriesState,
  shot: ShotScript,
  prompt: MiniDramaVideoPrompt,
  locationRefPath: string,
  existingCharRefs: string[] | undefined,
): string[] {
  const budget = getMaxReferenceImages(prompt.model);
  // One image per character, ordered to match the prompt's @Image1..@ImageN.
  const slotNames = (prompt.characterElements && prompt.characterElements.length > 0)
    ? prompt.characterElements.map(s => s.characterName)
    : shot.characters;
  const charRefs = slotNames
    .map(name => {
      const dir = getCharacterDir(series, name);
      return ['front.png', 'three-quarter.png']
        .map(f => join(dir, f))
        .find(p => existsSync(p));
    })
    .filter((p): p is string => Boolean(p));

  if (charRefs.length >= budget) {
    console.warn(`  ⚠ Location ref for "${shot.location}" dropped: character refs already fill the ${budget}-image budget.`);
    return existingCharRefs ?? charRefs.slice(0, budget);
  }
  console.log(`  Location ref -> reference_image_urls slot @Image${charRefs.length + 1} (${shot.location})`);
  return [...charRefs, locationRefPath].slice(0, budget);
}

async function persistCharacterJson(series: SeriesState, character: SeriesState['characters'][number]): Promise<void> {
  const dir = getCharacterDir(series, character.name);
  if (!existsSync(dir)) await mkdir(dir, { recursive: true });
  await writeFile(join(dir, 'character.json'), JSON.stringify(character, null, 2), 'utf-8');
}

/** Voice-reference generations under way, keyed by project and character. */
const voiceReferencesInFlight = new Map<string, Promise<void>>();

/**
 * Ensure the dialogue speaker for a shot has a voice-donor reference clip when
 * the shot routes to a reference-audio-capable model and voice references
 * aren't disabled. Auto-generates one via seed-audio-1-0 (mirrors the inline
 * TTS pattern in ensureDialogueAudio) and persists it to character.json so the
 * prompt builder picks it up. Best-effort — a failure just skips the ref.
 */
export async function ensureVoiceReferenceForShot(
  client: VeniceClient,
  series: SeriesState,
  shot: ShotScript,
  previousShot: ShotScript | undefined,
): Promise<void> {
  if (series.videoDefaults.voiceReferenceForDialogue === false) return;
  if (!shot.dialogue) return;
  const speaker = shot.dialogue.character.toUpperCase();
  if (speaker === 'NARRATOR' || speaker === 'V.O.' || speaker === 'VO') return;

  const resolution = resolveVideoModel(shot, series, previousShot);
  if (!MODELS_SUPPORTING_REFERENCE_AUDIO.has(resolution.modelId)) return;

  const character = series.characters.find(c => c.name.toUpperCase() === speaker);
  if (!character) return;

  const abs = resolveVoiceReferenceAbsPath(series, character);
  if (character.voiceReferencePath && abs && existsSync(abs)) return; // already present

  // Units render concurrently, so two dialogue shots for one speaker can get
  // here together; the second waits on the first instead of paying again.
  const key = `${resolvePath(series.outputDir)}::${character.name.toUpperCase()}`;
  const inFlight = voiceReferencesInFlight.get(key);
  if (inFlight) return inFlight;

  const generation = (async () => {
    try {
      const { relPath, model } = await generateVoiceReference(client, series, character);
      character.voiceReferencePath = relPath;
      character.voiceReferenceModel = model;
      await persistCharacterJson(series, character);
    } catch (err) {
      console.warn(`  ⚠ Voice reference generation failed for ${character.name} (${(err as Error).message}); shot will fall back to the [Char, voiceDesc] text.`);
    }
  })().finally(() => voiceReferencesInFlight.delete(key));
  voiceReferencesInFlight.set(key, generation);
  return generation;
}

function resolveVoiceReferencePaths(
  series: SeriesState,
  prompt: MiniDramaVideoPrompt,
): string[] {
  if (!prompt.voiceReferenceSlots || prompt.voiceReferenceSlots.length === 0) return [];
  return [...prompt.voiceReferenceSlots]
    .sort((a, b) => a.audioIndex - b.audioIndex)
    .map(slot => {
      const char = series.characters.find(
        c => c.name.toUpperCase() === slot.characterName.toUpperCase(),
      );
      const abs = char ? resolveVoiceReferenceAbsPath(series, char) : undefined;
      return abs && existsSync(abs) ? abs : undefined;
    })
    .filter((p): p is string => Boolean(p));
}

function getVideoDuration(path: string): number {
  const out = runCommand('ffprobe', [
    '-v',
    'error',
    '-show_entries',
    'format=duration',
    '-of',
    'csv=p=0',
    path,
  ]).trim();
  return parseFloat(out);
}

function archiveExisting(outputPath: string): void {
  if (!existsSync(outputPath)) return;

  let version = 1;
  let archivePath = outputPath.replace(/\.mp4$/, `-v${version}.mp4`);
  while (existsSync(archivePath)) {
    version += 1;
    archivePath = outputPath.replace(/\.mp4$/, `-v${version}.mp4`);
  }

  renameSync(outputPath, archivePath);
  console.log(`  Archived previous: ${archivePath}`);
}

function saveJson(path: string, data: unknown): Promise<void> {
  return writeFile(path, JSON.stringify(data, null, 2), 'utf-8');
}

async function logFailedRequest(
  outputPath: string,
  body: Record<string, unknown>,
  error: unknown,
): Promise<void> {
  const logDir = dirname(outputPath);
  const logFile = join(logDir, 'failed-requests.log');
  const timestamp = new Date().toISOString();

  const sanitizedBody = { ...body };
  if (sanitizedBody.image_url && typeof sanitizedBody.image_url === 'string' && sanitizedBody.image_url.length > 200) {
    sanitizedBody.image_url = `${(sanitizedBody.image_url as string).slice(0, 80)}...[${(sanitizedBody.image_url as string).length} chars]`;
  }
  if (sanitizedBody.end_image_url && typeof sanitizedBody.end_image_url === 'string' && sanitizedBody.end_image_url.length > 200) {
    sanitizedBody.end_image_url = `${(sanitizedBody.end_image_url as string).slice(0, 80)}...[${(sanitizedBody.end_image_url as string).length} chars]`;
  }

  let errorDetail: Record<string, unknown>;
  if (error instanceof VeniceRequestError) {
    errorDetail = { status: error.status, message: error.message, body: error.body };
  } else if (error instanceof Error) {
    errorDetail = { message: error.message };
  } else {
    errorDetail = { raw: String(error) };
  }

  const entry = {
    timestamp,
    targetOutput: outputPath,
    promptLength: (body.prompt as string)?.length,
    request: sanitizedBody,
    error: errorDetail,
  };

  await appendFile(logFile, JSON.stringify(entry, null, 2) + '\n---\n', 'utf-8');
  console.warn(`  Failed request logged to: ${logFile}`);
}

export interface RenderVideoOptions {
  prompt: MiniDramaVideoPrompt;
  /** Start-frame image. Omitted in pure reference mode (slot-plan renders). */
  anchorImagePath?: string;
  outputPath: string;
  endFrameImagePath?: string;
  elements?: VideoElement[];
  referenceImagePaths?: string[];
  sceneImagePaths?: string[];
  negativePrompt?: string;
  /**
   * Pre-encoded data URL for `audio_url`. Used by callers that already
   * encoded the audio themselves. Prefer `audioPath` for new callsites —
   * it runs the Wan 2.7 audio pre-flight pad.
   */
  audioUrl?: string;
  /**
   * Path to a dialogue audio file for `audio_url`.
   * When supplied, the audio is probed against the model's
   * `minAudioInputSec` and padded with trailing silence if needed.
   * The resolved path is then encoded as a data URL into `audio_url`.
   */
  audioPath?: string;
  videoUrl?: string;
  aspectRatio?: string;
  /**
   * Output encoding bitrate mode. Only attached for models that accept it
   * (Seedance 2.x); Seedance 2.5 defaults to `'high'` for a large fidelity
   * gain at no extra cost. Pass `'standard'` to opt back into smaller files.
   */
  bitrateMode?: BitrateMode;
  /** Seedance compatibility strategy when images aren't seedream-originated. */
  seedanceCompatibility?: 'prompt' | 'fallback' | 'launder';
  /**
   * Characters the shot (or unit) places on screen. Feeds the faces-off
   * preflight: a shot with people must not go to a `-basic` Seedance id.
   */
  characters?: string[];
  /**
   * Voice-donor reference clips (on-disk paths), ordered to match the prompt's
   * @Audio1, @Audio2, … bindings. Sent as `reference_audio_urls` only when the
   * effective model supports reference audio AND at least one reference image
   * is present (Venice rejects audio-only reference audio).
   */
  voiceReferencePaths?: string[];
  /** Project directory, recorded on the pending job for `venice-video queue`. */
  project?: string;
  episode?: number;
  /**
   * Ignore any recorded in-flight queue id for this output and generate fresh.
   * Set automatically when a resumed job turns out to be gone on Venice's side.
   */
  forceRequeue?: boolean;
  /**
   * What the request is made from beyond its output path (a staging ref's
   * hash). Recorded with the pending job. A recorded job is re-attached by
   * output path whatever its tag (it is paid for, rule 43); `onResumed` tells
   * the caller which tag the collected render was queued with.
   */
  jobTag?: string;
  /** Called when a re-attached (not freshly queued) render is saved. */
  onResumed?: (job: { queueId: string; model: string; tag?: string }) => void;
  /**
   * Explicit output resolution override. Honored ONLY when the effective model
   * actually lists it (so a bad value can't 400), otherwise the model-family
   * default below applies. The loop-preview engine passes `480P` here to render
   * MiniMax H3 Max Turbo drafts on the cheap tier, which the auto-pin never
   * selects (it forces `768P` for every `minimax-h3-max*` id).
   */
  resolution?: string;
  /**
   * Camera-orbit keyframes for MiniMax H3 Max Multi-Angle. Attached as
   * `camera_trajectory` only when the effective model supports it; validated
   * before the request goes out. Build with `buildOrbitTrajectory` /
   * `buildStartEndTrajectory` from `../venice/models.js`.
   */
  cameraTrajectory?: CameraKeyframe[];
}

function fileToDataUri(filePath: string, mimeType = 'image/png'): string | undefined {
  if (!filePath || !existsSync(filePath)) return undefined;
  const buffer = readFileSync(filePath);
  return `data:${mimeType};base64,${buffer.toString('base64')}`;
}

/**
 * Reference images over this size are re-encoded as quality-92 JPEG before
 * they are inlined. Twelve 2 MB PNG references (4 characters x 2 angles + 4
 * location plates) base64-encode past Venice's request-body limit and the
 * queue answers HTTP 413; the same stack as JPEG is a fraction of that.
 */
const REFERENCE_IMAGE_INLINE_MAX_BYTES = 1_000_000;

async function referenceImageToDataUri(filePath: string): Promise<string | undefined> {
  if (!filePath || !existsSync(filePath)) return undefined;
  if (statSync(filePath).size <= REFERENCE_IMAGE_INLINE_MAX_BYTES) return fileToDataUri(filePath);
  const sharp = (await import('sharp')).default;
  const jpeg = await sharp(filePath).flatten({ background: '#808080' }).jpeg({ quality: 92 }).toBuffer();
  return `data:image/jpeg;base64,${jpeg.toString('base64')}`;
}
/**
 * Thrown when `/video/queue` refused the request and no retry is warranted.
 * `refusal.kind` tells a face-screening refusal (an image problem: nothing
 * queued or charged, the same images fail every time) from a provider
 * content-policy refusal (carries `credits_refunded` / `recommended_model`).
 */
export class VideoRefusalError extends VeniceRequestError {
  public readonly refusal: VideoRefusal;

  constructor(refusal: VideoRefusal, status: number, body: unknown) {
    super(refusal.message, status, body);
    this.name = 'VideoRefusalError';
    this.refusal = refusal;
  }
}

/**
 * POST the queue body once, with the two Venice handshakes layered on top:
 *
 *  - 409 `needs_consent` (Seedance face media): non-charging; resubmit the
 *    identical body with `consents.seedance` attesting the policy text.
 *    https://docs.venice.ai/guides/media/seedance-face-consent
 *  - Refusals (`src/venice/refusal.ts`): a refunded `provider_content_policy`
 *    is retried exactly once; a second refusal, an unrefunded one, or a
 *    face-screening 422 throws `VideoRefusalError` with a message that says
 *    what actually went wrong (and names `recommended_model` when given).
 *
 * The queue call itself is never auto-retried for 5xx (see `PostOptions.retry`).
 */
async function submitVideoQueue(
  client: VeniceClient,
  model: string,
  body: Record<string, unknown>,
  outputPath: string,
): Promise<QueueResponse> {
  let refusals = 0;
  let consented = false;
  let current = body;

  while (true) {
    try {
      // retry:false — a 5xx can arrive after Venice already queued and billed
      // the job; a blind retry would pay for the shot twice (see PostOptions).
      return await client.post<QueueResponse>(VIDEO_QUEUE_PATH, current, { retry: false });
    } catch (err) {
      if (!(err instanceof VeniceRequestError)) {
        await logFailedRequest(outputPath, current, err);
        throw err;
      }

      const isNeedsConsent = err.status === 409
        && (err.body as { error?: { code?: string } } | undefined)?.error?.code === 'needs_consent';
      if (isNeedsConsent && !consented) {
        console.log('  Seedance face consent requested (409 needs_consent) — resubmitting with attestation.');
        consented = true;
        current = {
          ...current,
          consents: {
            seedance: {
              confirmed_terms_and_privacy: true,
              confirmed_legal_right: true,
              confirmed_screening_acknowledged: true,
            },
          },
        };
        continue;
      }

      const refusal = classifyVideoQueueRefusal({
        status: err.status,
        message: err.message,
        body: err.body,
        model,
        requestBody: current,
        priorRefusals: refusals,
      });
      if (refusal) {
        refusals += 1;
        if (refusal.retryable) {
          console.warn(`  ⚠ ${refusal.message}`);
          continue;
        }
        console.error(`  ✖ ${refusal.message}`);
        await logFailedRequest(outputPath, current, err);
        throw new VideoRefusalError(refusal, err.status, err.body);
      }

      console.error(`  Venice queue error${consented ? ' after consent' : ''} (HTTP ${err.status}): ${err.message}`);
      console.error(`  Error body: ${JSON.stringify(err.body, null, 2)}`);
      await logFailedRequest(outputPath, current, err);
      throw err;
    }
  }
}

/**
 * The resolution `renderVideoFile` requests for a model when no override
 * applies, by family. Undefined leaves the field off (the model's default).
 */
export function defaultRenderResolution(modelId: string): string | undefined {
  if (modelId.includes('seedance')) return '720p';
  // H3 Max / Max Turbo top out at 768P and reject 2K outright. This branch
  // MUST stay above the `minimax-h3` one — the substring match below would
  // otherwise pin them to 2K and 400 every render. 480P exists as a draft
  // tier but is not auto-selected; 768P is the finish resolution.
  if (modelId.includes('minimax-h3-max')) return '768P';
  // 2K is H3's only resolution — anything else is a hard 400.
  if (modelId.includes('minimax-h3')) return '2K';
  if (modelId.includes('veo')) return '720p';
  if (modelId.includes('wan-2.6') || modelId.includes('wan-2.5')) return '1080p';
  if (modelId.includes('ltx-2')) return '1080p';
  if (modelId.includes('sora-2-pro')) return '1080p';
  if (modelId.includes('sora-2')) return '720p';
  return undefined;
}

/**
 * The resolution `renderVideoFile` requests: an override the model lists
 * (a single shot passes `videoDefaults.resolution`), else the family default.
 */
export function resolveRenderResolution(modelId: string, override?: string): string | undefined {
  if (override && getVideoModel(modelId)?.resolutions.includes(override)) return override;
  return defaultRenderResolution(modelId);
}

/**
 * Whether `renderVideoFile` sends `aspect_ratio` for a model. Image-to-video
 * inherits aspect from the start image. Reference-to-video and text-to-video
 * variants take aspect_ratio explicitly — MiniMax H3 / H3 Max t2v go further
 * and return HTTP 400 ("aspect_ratio: Required") without it, which made loop
 * watch mode's opening t2v take unqueueable.
 */
export function sendsAspectRatio(modelId: string): boolean {
  return modelId.includes('reference-to-video')
    || modelId.includes('text-to-video')
    || (modelId.includes('seedance') && !modelId.includes('image-to-video'));
}

export async function renderVideoFile(
  client: VeniceClient,
  options: RenderVideoOptions,
): Promise<string> {
  const { prompt, anchorImagePath, outputPath, endFrameImagePath,
    elements, referenceImagePaths, sceneImagePaths,
    negativePrompt, audioUrl, audioPath, videoUrl, voiceReferencePaths } = options;
  await mkdir(dirname(outputPath), { recursive: true });

  // NOTE: the former Seedance seedream-provenance pre-flight gate was removed
  // (2026-07). Venice dropped the restriction that Seedance 2.0 only accepts
  // face-bearing input images produced by seedream-v5-lite / -edit — it now
  // accepts face-bearing images from any image family — so there is nothing to
  // check, reroute, or launder before building the body. The Seedance face
  // *consent* attestation (409 needs_consent) is a separate mechanism and is
  // still handled at queue time below.
  const effectiveModel = prompt.model;

  // Faces-off preflight: a `-basic` Seedance id refuses any input image that
  // shows a person, so a shot with characters (or a face-bearing reference)
  // must not be submitted to one. Throws before the paid call, naming the
  // face-capable twin. Reads the `hasFace` provenance sidecars.
  await assertFacesOffCompatible({
    model: effectiveModel,
    characters: options.characters,
    imagePaths: [
      anchorImagePath,
      endFrameImagePath,
      ...(referenceImagePaths ?? []),
      ...(sceneImagePaths ?? []),
      ...(elements ?? []).flatMap(el => [el.frontalImageUrl, ...(el.referenceImageUrls ?? [])]),
    ].filter((p): p is string => Boolean(p)),
  });

  // Pure reference mode (2026-07-30): on @Image-tag R2V models with a full
  // slot plan, the references carry ALL consistency — character sheets,
  // storyboard blocking plates, and location angles. No start image is sent;
  // a start frame would fight the blocking plate for compositional authority
  // and re-introduce the panel-drift problem R2V exists to solve. Shots with
  // no references at all (rare: no characters, no location, no storyboard)
  // still anchor on the panel.
  const hasSlotPlan = (prompt.referenceSlots?.length ?? 0) > 0;
  const hasReferenceImages = Boolean(referenceImagePaths && referenceImagePaths.length > 0);
  // Reference-audio lip-sync (Wan 3.0 R2V) is sent in the only shape probed
  // live: reference image(s) + the dialogue clip, no start frame.
  const lipSyncViaReferenceAudio = MODELS_LIP_SYNC_VIA_REFERENCE_AUDIO.has(effectiveModel)
    && Boolean(audioPath)
    && hasReferenceImages;
  const refsOnly = lipSyncViaReferenceAudio
    || (hasSlotPlan && MODELS_USING_IMAGE_TAGS.has(effectiveModel) && hasReferenceImages);

  const body: Record<string, unknown> = {
    model: effectiveModel,
    prompt: prompt.prompt,
    duration: prompt.duration,
    audio: prompt.audio,
  };

  // Models with audioConfigurable:false (e.g. HappyHorse 1.1) return HTTP 400
  // when the `audio` field is present with a non-default value — probed
  // 2026-07-30 (`audio: false` 400'd on happyhorse-1-1-reference-to-video).
  // Omit the field entirely for those models.
  const modelSpecForAudio = getVideoModel(effectiveModel);
  if (modelSpecForAudio && modelSpecForAudio.audioConfigurable === false) {
    if (prompt.audio === false) {
      console.warn(`  ⚠ ${effectiveModel} does not support audio toggling; omitting audio:false (model output will include native audio).`);
    }
    delete body.audio;
  }

  if (refsOnly) {
    console.log('  Start frame: none (pure reference mode — refs carry consistency)');
  } else if (anchorImagePath && existsSync(anchorImagePath)) {
    body.image_url = imageToDataUri(anchorImagePath);
  } else if (!effectiveModel.includes('text-to-video')) {
    console.warn(`  ⚠ No start image available (${anchorImagePath ?? 'none'}) and not in reference mode — request may fail on i2v models.`);
  }

  if (negativePrompt) {
    body.negative_prompt = negativePrompt;
  }

  if (endFrameImagePath && existsSync(endFrameImagePath) && MODELS_SUPPORTING_END_IMAGE.has(effectiveModel)) {
    body.end_image_url = imageToDataUri(endFrameImagePath);
  }

  // camera_trajectory: MiniMax H3 Max Multi-Angle only. Validate up front so a
  // malformed orbit path fails here, not as a paid queue round-trip.
  if (options.cameraTrajectory && options.cameraTrajectory.length > 0) {
    if (getVideoModel(effectiveModel)?.supportsCameraTrajectory) {
      const { ok, errors } = validateCameraTrajectory(options.cameraTrajectory);
      if (!ok) throw new Error(`Invalid camera_trajectory for ${effectiveModel}: ${errors.join('; ')}`);
      body.camera_trajectory = options.cameraTrajectory;
      console.log(`  Camera trajectory: ${options.cameraTrajectory.length} keyframe(s), azimuth ${options.cameraTrajectory[0].azimuth}°→${options.cameraTrajectory[options.cameraTrajectory.length - 1].azimuth}°`);
    } else {
      console.warn(`  ⚠ Model ${effectiveModel} does not support camera_trajectory; dropping it.`);
    }
  }

  // Explicit override wins, but only when the model actually lists it —
  // otherwise a stray value would 400 the render. Falls through to the
  // family defaults below when absent or unsupported. The loop-preview engine
  // uses this to pin MiniMax H3 Max Turbo to its 480P draft tier.
  const resolutionOverride = options.resolution;
  if (resolutionOverride && !getVideoModel(effectiveModel)?.resolutions.includes(resolutionOverride)) {
    console.warn(`  ⚠ Resolution override ${resolutionOverride} not valid for ${effectiveModel}; using the model default.`);
  }
  const resolution = resolveRenderResolution(effectiveModel, resolutionOverride);
  if (resolution) body.resolution = resolution;

  // bitrate_mode: Seedance 2.5 encodes at 'high' by default — ~5-6x the
  // bitrate for a sharp, artifact-free file at no extra token cost. Other
  // families don't accept the field, so resolveBitrateMode returns undefined
  // and it's left off the body.
  const bitrateMode = resolveBitrateMode(effectiveModel, options.bitrateMode);
  if (bitrateMode) body.bitrate_mode = bitrateMode;

  if (sendsAspectRatio(effectiveModel)) {
    body.aspect_ratio = options.aspectRatio ?? '16:9';
  }

  // audio_url attach with Wan 2.7 minimum-duration pre-flight.
  // - `audioPath` (preferred for new callers) runs ffprobe + ffmpeg apad to
  //   pad short dialogue to the model's minAudioInputSec before encoding.
  // - `audioUrl` (legacy) is taken at face value; the silent-reject guard
  //   on the rendered video will surface a downstream failure if the audio
  //   was too short. Migrate callers to `audioPath` when possible.
  // - `wan-2-7-reference-to-video` uses per_reference_audio inside elements
  //   instead of a global audio_url — see element loop below.
  if (MODELS_SUPPORTING_AUDIO_INPUT.has(effectiveModel)) {
    if (audioPath) {
      try {
        const result = await padAudioForModel({ model: effectiveModel, audioPath });
        if (result.padded) {
          console.log(`  Padded ${audioPath} -> ${result.outputPath} (${result.durationSec.toFixed(2)}s) for ${effectiveModel}.`);
        }
        body.audio_url = fileToDataUri(result.outputPath, 'audio/mpeg') ?? audioUrl;
      } catch (err) {
        console.warn(`  Wan audio pre-flight failed (${(err as Error).message}). Falling back to raw audioUrl.`);
        if (audioUrl) body.audio_url = audioUrl;
      }
    } else if (audioUrl) {
      body.audio_url = audioUrl;
    }
  } else if (MODELS_LIP_SYNC_VIA_REFERENCE_AUDIO.has(effectiveModel) && audioPath) {
    // Attached as reference_audio_urls after the reference images are set.
  } else if (audioPath || audioUrl) {
    // Model doesn't accept audio_url — drop quietly rather than 400.
    // For per-reference-audio R2V models, the audio attaches per element below.
    if (!MODELS_SUPPORTING_PER_REFERENCE_AUDIO.has(effectiveModel)) {
      console.warn(`  Model ${effectiveModel} does not accept audio_url; dropping audio attach.`);
    }
  }

  if (videoUrl) {
    body.video_url = videoUrl;
  }

  if (elements && elements.length > 0 && MODELS_SUPPORTING_ELEMENTS.has(effectiveModel)) {
    const supportsPerRefAudio = MODELS_SUPPORTING_PER_REFERENCE_AUDIO.has(effectiveModel);
    const apiElements = await Promise.all(elements.map(async el => {
      const out: Record<string, unknown> = {};
      if (el.frontalImageUrl) {
        out.frontal_image_url = el.frontalImageUrl.startsWith('data:')
          ? el.frontalImageUrl
          : fileToDataUri(el.frontalImageUrl) ?? el.frontalImageUrl;
      }
      if (el.referenceImageUrls && el.referenceImageUrls.length > 0) {
        out.reference_image_urls = el.referenceImageUrls.map(url =>
          url.startsWith('data:') ? url : (fileToDataUri(url) ?? url),
        );
      }
      if (el.videoUrl) out.video_url = el.videoUrl;
      // per-reference audio for Wan 2.7 R2V — each element drives
      // a different character's lip-sync. Run the same pad pre-flight here.
      if (supportsPerRefAudio) {
        if (el.audioPath) {
          try {
            const result = await padAudioForModel({ model: effectiveModel, audioPath: el.audioPath });
            if (result.padded) {
              console.log(`  [per-ref] Padded ${el.audioPath} -> ${result.outputPath} for ${effectiveModel}.`);
            }
            const uri = fileToDataUri(result.outputPath, 'audio/mpeg');
            if (uri) out.audio_url = uri;
            else if (el.audioUrl) out.audio_url = el.audioUrl;
          } catch (err) {
            console.warn(`  [per-ref] audio pre-flight failed (${(err as Error).message}); using raw audioUrl.`);
            if (el.audioUrl) out.audio_url = el.audioUrl;
          }
        } else if (el.audioUrl) {
          out.audio_url = el.audioUrl;
        }
      }
      return out;
    }));
    body.elements = apiElements;
    console.log(`  Elements: ${apiElements.length} character/object reference(s)`);
  }

  if (referenceImagePaths && referenceImagePaths.length > 0
    && MODELS_SUPPORTING_REFERENCE_IMAGES.has(effectiveModel)) {
    const refBudget = getMaxReferenceImages(effectiveModel);
    if (referenceImagePaths.length > refBudget) {
      console.warn(`  ⚠ ${referenceImagePaths.length} reference images exceed ${effectiveModel}'s ${refBudget}-image budget; truncating (check the slot allocator).`);
    }
    body.reference_image_urls = (await Promise.all(referenceImagePaths
      .slice(0, refBudget)
      .map(async p => p.startsWith('data:') ? p : ((await referenceImageToDataUri(p)) ?? p))))
      .filter(Boolean);
    console.log(`  Reference images (@Image1..@Image${(body.reference_image_urls as string[]).length}): ${(body.reference_image_urls as string[]).length}`);
  }

  if (sceneImagePaths && sceneImagePaths.length > 0
    && MODELS_SUPPORTING_SCENE_IMAGES.has(effectiveModel)) {
    body.scene_image_urls = (await Promise.all(sceneImagePaths
      .slice(0, 4)
      .map(async p => p.startsWith('data:') ? p : ((await referenceImageToDataUri(p)) ?? p))))
      .filter(Boolean);
    console.log(`  Scene images: ${(body.scene_image_urls as string[]).length}`);
  }

  if (MODELS_LIP_SYNC_VIA_REFERENCE_AUDIO.has(effectiveModel) && audioPath) {
    if (!lipSyncViaReferenceAudio) {
      console.warn('  ⚠ Lip-sync audio present but no reference image — dropping it (Venice rejects audio-only reference audio).');
    } else if (!existsSync(audioPath)) {
      console.warn(`  ⚠ Lip-sync audio missing on disk, rendering without it: ${audioPath}`);
    } else {
      const audioSec = await probeAudioDurationSec(audioPath);
      // An MP3's probed length includes encoder padding (~20-50ms, varies by
      // encoder build); the clip is re-cut to at most the cap below, so only
      // refuse a line that is really over it.
      if (audioSec > LIP_SYNC_REFERENCE_AUDIO_MAX_SEC + 0.05) {
        throw new Error(
          `Lip-sync audio ${audioPath} is ${audioSec.toFixed(2)}s; ${effectiveModel} accepts at most ` +
          `${LIP_SYNC_REFERENCE_AUDIO_MAX_SEC}s of reference audio per render (split the line). Not queued.`,
        );
      }
      const renderSec = parseInt(String(prompt.duration), 10);
      // Unpadded tails get invented speech, so pad with silence to the render
      // length. Always sent as PCM WAV: an MP3's encoder delay decodes ~50ms
      // long on the provider side, which tips a 15.0s clip over the cap.
      let targetSec = audioSec;
      if (Number.isFinite(renderSec)) {
        if (audioSec > renderSec + 0.05) {
          // Wan re-performs the reference instead of following it when the
          // clip outruns the render, so the mouth no longer matches the file.
          console.warn(`  ⚠ Lip-sync audio is ${audioSec.toFixed(2)}s but the render is ${renderSec}s; Wan will re-perform it rather than follow it.`);
        } else {
          targetSec = Math.min(renderSec, LIP_SYNC_REFERENCE_AUDIO_MAX_SEC);
          if (renderSec > LIP_SYNC_REFERENCE_AUDIO_MAX_SEC) {
            console.warn(`  ⚠ Render is ${renderSec}s but reference audio caps at ${LIP_SYNC_REFERENCE_AUDIO_MAX_SEC}s; the model may invent speech after it.`);
          }
        }
      }
      const sendPath = join(dirname(audioPath), 'padded', basename(audioPath).replace(/\.[^.]+$/, '') + '.wav');
      await mkdir(dirname(sendPath), { recursive: true });
      const ff = spawnSync('ffmpeg', [
        '-y', '-v', 'error', '-i', audioPath,
        '-af', `apad=whole_dur=${targetSec.toFixed(3)}`, '-t', targetSec.toFixed(3),
        '-ac', '1', '-ar', '44100', '-c:a', 'pcm_s16le', sendPath,
      ]);
      if (ff.status !== 0) {
        throw new Error(`ffmpeg could not prepare lip-sync audio ${audioPath}: ${ff.stderr?.toString().trim()}`);
      }
      const uri = fileToDataUri(sendPath, 'audio/wav');
      if (uri) {
        body.reference_audio_urls = [uri];
        console.log(`  Lip-sync audio (reference_audio_urls): ${audioSec.toFixed(2)}s, sent as ${targetSec.toFixed(2)}s WAV`);
      }
    }
  }

  // Voice-donor reference audio (@Audio1, @Audio2, …). Gated on model support
  // AND the presence of ≥1 reference image (Venice rejects audio-only). Each
  // clip must be 2-15s with an aggregate ≤15s across ≤3 clips; out-of-budget
  // clips are dropped with a warning so the render still proceeds.
  if (voiceReferencePaths && voiceReferencePaths.length > 0
    && MODELS_SUPPORTING_REFERENCE_AUDIO.has(effectiveModel)) {
    const hasReferenceImage = Array.isArray(body.reference_image_urls)
      && (body.reference_image_urls as string[]).length > 0;
    if (!hasReferenceImage) {
      console.warn('  ⚠ Voice references present but no reference image — dropping (Venice rejects audio-only reference audio).');
    } else {
      const accepted: string[] = [];
      let aggregateSec = 0;
      for (const p of voiceReferencePaths) {
        if (accepted.length >= 3) {
          console.warn(`  ⚠ Voice reference budget: >3 clips, dropping extras.`);
          break;
        }
        if (p.startsWith('data:')) { accepted.push(p); continue; }
        if (!existsSync(p)) { console.warn(`  ⚠ Voice reference missing on disk, skipping: ${p}`); continue; }
        let durSec: number;
        try {
          durSec = await probeAudioDurationSec(p);
        } catch (err) {
          console.warn(`  ⚠ Could not probe voice reference (${(err as Error).message}); skipping ${p}`);
          continue;
        }
        if (durSec < VOICE_REF_MIN_SEC || durSec > VOICE_REF_MAX_SEC) {
          console.warn(`  ⚠ Voice reference ${p} is ${durSec.toFixed(2)}s (must be ${VOICE_REF_MIN_SEC}-${VOICE_REF_MAX_SEC}s); skipping.`);
          continue;
        }
        if (aggregateSec + durSec > VOICE_REF_MAX_SEC) {
          console.warn(`  ⚠ Voice reference aggregate would exceed ${VOICE_REF_MAX_SEC}s; skipping ${p}.`);
          continue;
        }
        const mime = p.toLowerCase().endsWith('.wav') ? 'audio/wav' : 'audio/mpeg';
        const uri = fileToDataUri(p, mime);
        if (uri) { accepted.push(uri); aggregateSec += durSec; }
      }
      if (accepted.length > 0) {
        body.reference_audio_urls = accepted;
        console.log(`  Reference audio (@Audio1..@Audio${accepted.length}): ${accepted.length} voice clip(s), ${aggregateSec.toFixed(2)}s total`);
      }
    }
  } else if (voiceReferencePaths && voiceReferencePaths.length > 0) {
    console.warn(`  ⚠ Model ${effectiveModel} does not support reference_audio_urls; dropping ${voiceReferencePaths.length} voice reference(s).`);
  }

  if (options.aspectRatio && body.aspect_ratio && body.aspect_ratio !== options.aspectRatio) {
    console.warn(`  ⚠ Aspect ratio mismatch: sending ${body.aspect_ratio} but series expects ${options.aspectRatio}`);
  }

  if (prompt.characterElements && prompt.characterElements.length > 0
    && !effectiveModel.includes('reference-to-video')) {
    console.warn(`  ⚠ Shot has characters but model ${effectiveModel} is NOT R2V — character identity may drift`);
  }

  console.log(`  Queueing video: model=${effectiveModel}, duration=${prompt.duration}, aspect=${body.aspect_ratio ?? 'default'}, prompt=${(prompt.prompt).length} chars`);

  // Re-attach to an in-flight generation for this exact output rather than
  // paying for it again. Populated by a previous run that was interrupted
  // mid-poll (Ctrl-C, crash, closed terminal). See venice/job-store.ts.
  const jobKey = resolvePath(outputPath);
  const recordedJob = options.forceRequeue ? undefined : await findPendingJob(jobKey);
  if (recordedJob && recordedJob.kind === 'video') {
    console.log(`  Re-attaching to in-flight job ${recordedJob.queueId} (${recordedJob.model}) — not re-queueing.`);
    if (recordedJob.tag !== options.jobTag) {
      console.warn('  ⚠ That job was queued from other inputs than this request (a staging ref picked or changed since); collecting it anyway, it is paid for.');
    }
    return pollRenderedVideo(client, {
      ...options,
      queueId: recordedJob.queueId,
      model: recordedJob.model,
      effectiveModel,
      body,
      resumed: true,
      resumedTag: recordedJob.tag,
    });
  }

  const queueResponse = await submitVideoQueue(client, effectiveModel, body, outputPath);

  const { queue_id, model } = queueResponse;
  console.log(`  Queue ID: ${queue_id}`);
  await recordPendingJob({
    kind: 'video',
    model,
    queueId: queue_id,
    outputPath: jobKey,
    project: options.project,
    episode: options.episode,
    prompt: prompt.prompt,
    ...(options.jobTag ? { tag: options.jobTag } : {}),
  });

  return pollRenderedVideo(client, {
    ...options,
    queueId: queue_id,
    model,
    effectiveModel,
    body,
    resumed: false,
    resumedTag: undefined,
  });
}

interface PollRenderedVideoOptions extends RenderVideoOptions {
  queueId: string;
  /** Model as Venice echoed it back from /queue -- /retrieve keys on this. */
  model: string;
  /** Model actually used for the render, for recipe/provenance output. */
  effectiveModel: string;
  /** The queue request body, kept for failure diagnostics. */
  body: Record<string, unknown>;
  /** True when the queue id came from the pending-job registry, not a fresh queue. */
  resumed: boolean;
  /** The tag the re-attached job was recorded with. */
  resumedTag?: string;
  /**
   * Collect the recorded job and nothing else: its request is not known here,
   * so a job Venice no longer has is dropped (RecordedJobGoneError), never
   * queued again, and the recipe does not claim inputs it cannot vouch for.
   */
  collectOnly?: boolean;
}

/** A recorded job Venice no longer has, met while only collecting (nothing was saved). */
class RecordedJobGoneError extends Error {
  constructor(queueId: string) {
    super(`Recorded job ${queueId} is gone on Venice's side.`);
    this.name = 'RecordedJobGoneError';
  }
}

/**
 * Poll a queued video to completion, save it, and write its recipe sidecar.
 *
 * Split out of renderVideoFile so a resumed queue id can enter the same path
 * without re-queueing. Cancellation propagates (the shell's Ctrl-C leaves the
 * pending-job record in place so the next run re-attaches), while a resumed id
 * Venice has already reaped falls back to a fresh generation.
 */
async function pollRenderedVideo(
  client: VeniceClient,
  options: PollRenderedVideoOptions,
): Promise<string> {
  const {
    prompt, anchorImagePath, outputPath, endFrameImagePath,
    elements, referenceImagePaths, sceneImagePaths,
    negativePrompt, audioPath, voiceReferencePaths,
    queueId: queue_id, model, effectiveModel, body, resumed,
  } = options;
  const jobKey = resolvePath(outputPath);

  let elapsed = 0;
  let consecutiveErrors = 0;
  let lastPrintedStatus: string | undefined;
  let lastPrintedAt = 0;
  while (true) {
    throwIfAborted();
    if (elapsed >= MAX_POLL_MS) {
      throw new Error(
        `Timed out after ${Math.round(MAX_POLL_MS / 60_000)} min waiting for ${model} (${queue_id}). `
        + `The job is still recorded — re-run to re-attach, or drop it with \`venice-video queue clear\`.`,
      );
    }
    await abortableSleep(POLL_INTERVAL_MS);
    elapsed += POLL_INTERVAL_MS;

    try {
      const result = await client.postBinaryOrJson<{ status: string; execution_duration?: number }>(
        VIDEO_RETRIEVE_PATH,
        { model, queue_id },
      );
      consecutiveErrors = 0;

      if (Buffer.isBuffer(result.value)) {
        const videoBuffer = result.value;

        archiveExisting(outputPath);

        await writeFile(outputPath, videoBuffer);
        await clearPendingJob(jobKey);
        console.log(`  Video saved: ${outputPath} (${(videoBuffer.length / 1024 / 1024).toFixed(1)} MB, ${(elapsed / 1000).toFixed(0)}s)`);
        if (resumed) options.onResumed?.({ queueId: queue_id, model, tag: options.resumedTag });

        try {
          await client.post(VIDEO_COMPLETE_PATH, { model, queue_id });
        } catch { /* cleanup is optional */ }

        // A re-attached job queued from other inputs than this request (a
        // staging ref picked or changed since), or one only collected: its
        // request is not this one, so the recipe says so instead of recording
        // the current inputs as if they had made it.
        if (options.collectOnly || (resumed && options.resumedTag !== options.jobTag)) {
          await appendRecipePass(outputPath, {
            kind: 'video-generate',
            role: 'content',
            // The job's own model, which need not be this request's.
            model,
            label: 'video render re-attached after an interruption; queued from inputs not recorded here',
            extra: { reattached: { queueId: queue_id, queuedWithTag: options.resumedTag ?? null } },
          });
          return outputPath;
        }

        // Recipe sidecar: log the resolved video call with stable on-disk
        // paths (never data: URIs) so a finishing agent can replay or
        // continue this shot. `elements` mapping goes in `extra` since it
        // carries per-character frontal/reference structure.
        const isPath = (p?: string): p is string => !!p && !p.startsWith('data:');
        await appendRecipePass(outputPath, {
          kind: 'video-generate',
          role: (prompt.characterElements && prompt.characterElements.length > 0)
            || (referenceImagePaths && referenceImagePaths.length > 0)
            || (elements && elements.length > 0)
            ? 'identity' : 'content',
          model: effectiveModel,
          label: effectiveModel !== prompt.model
            ? `video render (fallback from ${prompt.model})`
            : 'video render',
          prompt: prompt.prompt,
          negativePrompt,
          duration: prompt.duration,
          aspectRatio: (body.aspect_ratio as string | undefined) ?? options.aspectRatio,
          resolution: body.resolution as string | undefined,
          anchorImagePath: isPath(anchorImagePath) ? anchorImagePath : undefined,
          endImagePath: isPath(endFrameImagePath) ? endFrameImagePath : undefined,
          audioPath: isPath(audioPath) ? audioPath : undefined,
          referenceImagePaths: referenceImagePaths?.filter(isPath),
          extra: {
            audio: prompt.audio,
            ...(body.bitrate_mode ? { bitrateMode: body.bitrate_mode } : {}),
            ...(voiceReferencePaths && voiceReferencePaths.length > 0
              ? { voiceReferencePaths: voiceReferencePaths.filter(isPath) } : {}),
            ...(sceneImagePaths && sceneImagePaths.length > 0
              ? { sceneImagePaths: sceneImagePaths.filter(isPath) } : {}),
            ...(elements && elements.length > 0
              ? {
                elements: elements.map(el => ({
                  frontalImageUrl: isPath(el.frontalImageUrl) ? el.frontalImageUrl : undefined,
                  referenceImageUrls: el.referenceImageUrls?.filter(isPath),
                  audioPath: isPath(el.audioPath) ? el.audioPath : undefined,
                })),
              } : {}),
          },
        });

        return outputPath;
      }

      const status = result.value as { status: string; execution_duration?: number };
      const verdict = classifyVideoRetrieveStatus(status);
      if (verdict.kind === 'failed') {
        // Terminal server-side failure: surface it now instead of polling to
        // the 30-minute deadline. The job is dead, so drop the pending record
        // rather than inviting the next run to re-attach to it.
        process.stdout.write('\n');
        await clearPendingJob(jobKey);
        throw new VideoGenerationFailedError(model, queue_id, verdict.status, status, verdict.detail);
      }
      const pct = status.execution_duration
        ? `${(status.execution_duration / 1000).toFixed(0)}s elapsed`
        : '';
      await touchPendingJob(jobKey);
      reportProgress({ phase: 'poll', detail: `${status.status} ${pct}`.trim() });
      if (!hasLinePrefix()) {
        process.stdout.write(`\r  Polling... ${status.status} ${pct}   `);
      } else if (status.status !== lastPrintedStatus || elapsed - lastPrintedAt >= POLL_LINE_EVERY_MS) {
        console.log(`  Polling... ${status.status} ${pct}`.trimEnd());
        lastPrintedStatus = status.status;
        lastPrintedAt = elapsed;
      }
    } catch (err) {
      if (isAbortError(err)) throw err;
      // Terminal verdicts are not transient poll errors; never count or retry them.
      if (err instanceof VideoGenerationFailedError || err instanceof VideoRefusalError) throw err;

      // A provider content-policy refusal at retrieve time is final: the job
      // will never produce a video and its credits were refunded. Polling it
      // again only burns a minute, and leaving the pending record makes every
      // later run re-attach to the same dead job instead of queueing afresh.
      const providerRefusal = err instanceof VeniceRequestError ? parseProviderRefusal(err.body) : undefined;
      if (providerRefusal) {
        process.stdout.write('\n');
        await clearPendingJob(jobKey);
        const refusal: VideoRefusal = {
          kind: 'provider-content-policy',
          model,
          refusal: providerRefusal,
          retryable: false,
          message: `${providerRefusal.message} (${model}, ${queue_id})`,
        };
        throw new VideoRefusalError(refusal, (err as VeniceRequestError).status, (err as VeniceRequestError).body);
      }

      // A resumed queue id Venice has already reaped can never complete —
      // without this the loop below would retry it forever.
      if (resumed && isQueueGoneError(err)) {
        await clearPendingJob(jobKey);
        if (options.collectOnly) {
          console.warn(`\n  ⚠ Recorded job ${queue_id} is gone on Venice's side; nothing to collect.`);
          throw new RecordedJobGoneError(queue_id);
        }
        console.warn(`\n  ⚠ Recorded job ${queue_id} is gone on Venice's side; queueing a fresh generation.`);
        return renderVideoFile(client, { ...options, forceRequeue: true });
      }

      consecutiveErrors++;
      if (consecutiveErrors >= MAX_CONSECUTIVE_POLL_ERRORS) {
        throw new Error(
          `Polling ${model} (${queue_id}) failed ${consecutiveErrors} times in a row; giving up. `
          + `Last error: ${(err as Error).message ?? err}`,
        );
      }
      console.warn(`  Poll error ${consecutiveErrors}/${MAX_CONSECUTIVE_POLL_ERRORS} (will retry): ${err}`);
    }
  }
}

function resolveCharacterElements(
  series: SeriesState,
  shot: ShotScript,
  prompt: MiniDramaVideoPrompt,
): { elements?: VideoElement[]; referenceImagePaths?: string[] } {
  // @Image-tag models with a slot plan: the plan IS the reference array.
  // Push in exactly the slot order so the prompt's @ImageN bindings match
  // (characters, storyboard blocking plate, location angles, extra angles).
  if (prompt.referenceSlots && prompt.referenceSlots.length > 0
    && MODELS_SUPPORTING_REFERENCE_IMAGES.has(prompt.model)) {
    const paths = prompt.referenceSlots
      .map(slot => slot.path)
      .filter(p => existsSync(p));
    if (paths.length !== prompt.referenceSlots.length) {
      console.warn('  ⚠ Reference slot images missing on disk — @ImageN bindings may misalign; regenerate refs.');
    }
    return { referenceImagePaths: paths.length > 0 ? paths : undefined };
  }

  if (!shot.characters || shot.characters.length === 0) return {};

  const resolvedChars = shot.characters
    .map(name => series.characters.find(c => c.name.toUpperCase() === name.toUpperCase()))
    .filter(Boolean) as typeof series.characters;

  if (resolvedChars.length === 0) return {};

  const charDirFn = (name: string) => getCharacterDir(series, name);

  const autoElements = prompt.modelResolution?.autoUseElements ?? false;
  const autoRefs = prompt.modelResolution?.autoUseReferenceImages ?? false;

  if ((prompt.characterElements && prompt.characterElements.length > 0 || autoElements)
    && MODELS_SUPPORTING_ELEMENTS.has(prompt.model)) {
    const slots = prompt.characterElements && prompt.characterElements.length > 0
      ? prompt.characterElements
      : resolvedChars.slice(0, 2).map((char, index) => ({
        characterName: char.name,
        elementIndex: index + 1,
      }));

    const elements: VideoElement[] = slots.map(slot => {
      const dir = charDirFn(slot.characterName);
      const frontal = join(dir, 'front.png');
      const refs = ['three-quarter.png', 'profile.png', 'back.png']
        .map(f => join(dir, f))
        .filter(p => existsSync(p))
        .slice(0, 3);

      return {
        frontalImageUrl: existsSync(frontal) ? frontal : undefined,
        referenceImageUrls: refs.length > 0 ? refs : undefined,
      };
    });
    return { elements };
  }

  if ((shot.useReferenceImages || autoRefs)
    && MODELS_SUPPORTING_REFERENCE_IMAGES.has(prompt.model)) {
    const budget = getMaxReferenceImages(prompt.model);
    // anchor.png (harvest-anchor, or an operator-locked frame) leads, as it
    // does in the slot planner (rule 53).
    const paths = resolvedChars
      .slice(0, budget)
      .flatMap(c => {
        const dir = charDirFn(c.name);
        return ['anchor.png', 'front.png', 'three-quarter.png']
          .map(f => join(dir, f))
          .filter(p => existsSync(p));
      })
      .slice(0, budget);
    return { referenceImagePaths: paths.length > 0 ? paths : undefined };
  }

  return {};
}

export interface ShotReferenceInputs {
  elements?: VideoElement[];
  referenceImagePaths?: string[];
  sceneImagePaths?: string[];
  voiceReferencePaths: string[];
  /** True when an @Image slot plan resolved to ≥1 on-disk reference. */
  hasSlotPlan: boolean;
}

/**
 * Resolve every reference-bearing input for a shot's render — character
 * elements / `reference_image_urls`, scene images, the location environment
 * fold, and voice-donor clips — from the already-built video prompt. Extracted
 * from `renderSingleShotUnit` so other callers (the loop-preview engine's
 * create mode) resolve the SAME reference stack the real pipeline does, instead
 * of a divergent copy. Pure w.r.t. Venice (reads disk only); voice-donor
 * GENERATION stays in `ensureVoiceReferenceForShot`, called before this.
 */
export function resolveShotReferenceInputs(
  series: SeriesState,
  shot: ShotScript,
  videoPrompt: MiniDramaVideoPrompt,
): ShotReferenceInputs {
  const resolved = resolveCharacterElements(series, shot, videoPrompt);
  const elements = resolved.elements;
  let referenceImagePaths = resolved.referenceImagePaths;
  let sceneImagePaths = shot.sceneImagePaths?.filter(p => existsSync(p));
  const hasSlotPlan = (videoPrompt.referenceSlots?.length ?? 0) > 0
    && (referenceImagePaths?.length ?? 0) > 0;

  // Location environment references. The slot plan already interleaves location
  // angles for @Image-tag models; this legacy fold only runs when no plan
  // exists. Kling O3 R2V takes environment refs via scene_image_urls; hand-set
  // sceneImagePaths always win, except over a plate staging ref (stage-ref),
  // which leads them in place of the view it was edited from. A staged first
  // frame is the whole stage: no location plate goes with it.
  const locationRefPath = shot.stagingRef?.use === 'start-frame' ? undefined : getLocationRefPath(series, shot);
  const plate = pickedPlate(series, shot);
  if (locationRefPath) {
    if (MODELS_SUPPORTING_SCENE_IMAGES.has(videoPrompt.model)) {
      if (!sceneImagePaths || sceneImagePaths.length === 0) {
        sceneImagePaths = [locationRefPath];
        console.log(`  Location ref -> scene_image_urls (${shot.location}${plate ? ', staging ref' : ''})`);
      } else if (plate) {
        const loc = shot.location ? getLocation(series, shot.location) : undefined;
        const replaced = loc && plate.ref.replacesView
          ? resolvePath(join(getLocationDir(series, loc.slug), `${plate.ref.replacesView}.png`))
          : undefined;
        sceneImagePaths = [plate.path, ...sceneImagePaths.filter(p => resolvePath(p) !== resolvePath(plate.path) && resolvePath(p) !== replaced)].slice(0, 4);
        console.log('  Staging ref -> scene_image_urls (leads the hand-set scene images)');
      }
    } else if (!hasSlotPlan && videoPrompt.locationEnvSlot) {
      referenceImagePaths = foldLocationIntoReferences(
        series, shot, videoPrompt, locationRefPath, referenceImagePaths,
      );
    }
  }

  // Voice-donor clips in the exact order the prompt's @AudioN slots expect.
  const voiceReferencePaths = resolveVoiceReferencePaths(series, videoPrompt);

  return { elements, referenceImagePaths, sceneImagePaths, voiceReferencePaths, hasSlotPlan };
}

function getShotPanelPath(sceneDir: string, shotId: number | string): string {
  return join(sceneDir, `shot-${shotKey(shotId)}.png`);
}

function getShotVideoPath(sceneDir: string, shotId: number | string): string {
  return join(sceneDir, `shot-${shotKey(shotId)}.mp4`);
}

/**
 * The clip files a unit's render writes, in shot order. A single and a
 * montage write each shot's own clip, keyed with an insert's suffix
 * ("shot-013b.mp4"; a single's `outputFile` does not carry the suffix), so an
 * insert riding in its base shot's montage gets its own file. Multi-shot units
 * cut their clips by shot number.
 */
export function unitClipPaths(sceneDir: string, unit: Pick<GenerationUnit, 'unitType'>, shots: ShotScript[]): string[] {
  const suffixed = unit.unitType === 'single' || unit.unitType === 'montage';
  return shots.map(shot => getShotVideoPath(sceneDir, suffixed ? resolveDialogueShotId(shot) : shot.shotNumber));
}

/**
 * Archive a unit's rendered outputs (a montage or multi-shot unit's master and
 * every clip cut from it, or a single's clip) so the next render of the unit
 * starts fresh. Files are renamed to `-vN`, never deleted. `shots` are the
 * unit's shots as `resolveUnitShots` matched them. Returns the archived paths.
 */
export function archiveUnitOutputs(
  sceneDir: string,
  unit: Pick<GenerationUnit, 'unitType' | 'outputFile' | 'coverageTakes'>,
  shots: ShotScript[],
): string[] {
  // A unit with coverage takes (rule 68) archives every take's master with its own.
  const takes = Math.max(1, unit.coverageTakes ?? 1);
  const master = unit.unitType === 'single'
    ? []
    : Array.from({ length: takes }, (_, i) => join(sceneDir, coverageMasterFile(unit.outputFile, i + 1)));
  const archived: string[] = [];
  for (const path of new Set([...master, ...unitClipPaths(sceneDir, unit, shots)])) {
    if (!existsSync(path)) continue;
    archiveExisting(path);
    archived.push(path);
  }
  return archived;
}

/**
 * Archive the outputs of the units a re-take renders (`generate-videos
 * --retake`; `indices` are plan positions from `unitIndicesForShots`). The
 * duration preflight runs first, so a run that would stop before rendering
 * leaves every clip where it was. Returns the archived paths.
 */
export function archiveRetakeUnits(sceneDir: string, shots: ShotScript[], plan: GenerationPlan, indices: number[]): string[] {
  assertShotDurationsValid(shots, plan);
  const unitShots = resolveUnitShots(plan, shots);
  return indices.flatMap(index => archiveUnitOutputs(sceneDir, plan.units[index], unitShots[index]));
}

/**
 * Take a montage or multi-shot unit's existing cut clips as its output:
 * segments laid end to end from the clips' durations, and the rendered length
 * from the master when it is on disk (else the sum of the clips).
 */
function adoptCutClips(unit: GenerationUnit, shots: ShotScript[], clipPaths: string[], masterPath: string): string[] {
  let offset = 0;
  unit.segments = clipPaths.map((path, index) => {
    const durationSec = getVideoDuration(path);
    const segment: GenerationUnitSegment = {
      shotNumber: shots[index].shotNumber,
      ...(shots[index].shotIdSuffix ? { shotIdSuffix: shots[index].shotIdSuffix } : {}),
      startOffsetSec: Number(offset.toFixed(3)),
      durationSec: Number(durationSec.toFixed(3)),
      outputFile: basename(path),
    };
    offset += durationSec;
    return segment;
  });
  unit.renderedDurationSec = Number((existsSync(masterPath) ? getVideoDuration(masterPath) : offset).toFixed(3));
  return clipPaths;
}

/**
 * A unit a re-take leaves alone: report the clips it already has (they feed
 * a chained unit's start frame and the saved plan's segments) without
 * rendering anything. Returns no paths when its clips are not all on disk.
 */
function adoptExistingOutputs(unit: GenerationUnit, shots: ShotScript[], sceneDir: string): string[] {
  const clipPaths = unitClipPaths(sceneDir, unit, shots);
  if (!clipPaths.every(path => existsSync(path))) return [];
  if (unit.unitType !== 'single') return adoptCutClips(unit, shots, clipPaths, join(sceneDir, unit.outputFile));
  const durationSec = getVideoDuration(clipPaths[0]);
  unit.renderedDurationSec = durationSec;
  unit.segments = [{ shotNumber: shots[0].shotNumber, startOffsetSec: 0, durationSec, outputFile: basename(clipPaths[0]) }];
  return clipPaths;
}

function chooseAnchorImagePath(
  unit: GenerationUnit,
  sceneDir: string,
  unitOutputPath: string,
  previousRenderedShotPath?: string,
  explicitPanelPath?: string,
): string {
  const firstShotNumber = unit.shotNumbers[0];
  const panelPath = explicitPanelPath ?? getShotPanelPath(sceneDir, firstShotNumber);

  if (unit.startFrameStrategy === 'previous-last-frame'
    && previousRenderedShotPath
    && existsSync(previousRenderedShotPath)) {
    const lastFramePath = unitOutputPath.replace(/\.mp4$/, '-lastframe.png');
    extractLastFrame(previousRenderedShotPath, lastFramePath);
    console.log('  Start frame: chained from previous rendered shot');
    return lastFramePath;
  }

  console.log('  Start frame: panel image');
  return panelPath;
}

function chooseEndFrameImagePath(
  unit: GenerationUnit,
  sceneDir: string,
  nextShotNumber?: number,
): string | undefined {
  if (unit.endFrameStrategy !== 'next-panel-target' || nextShotNumber === undefined) {
    console.log('  End frame: natural');
    return undefined;
  }

  const nextPanelPath = getShotPanelPath(sceneDir, nextShotNumber);
  if (!existsSync(nextPanelPath)) {
    console.log('  End frame: natural (next panel missing)');
    return undefined;
  }

  console.log(`  End frame: targeting shot-${String(nextShotNumber).padStart(3, '0')}`);
  return nextPanelPath;
}

async function saveSingleShotMetadata(
  series: SeriesState,
  shot: ShotScript,
  videoPath: string,
  videoPrompt: MiniDramaVideoPrompt,
  extraMetadata: Record<string, unknown> = {},
): Promise<void> {
  const videoJsonPath = videoPath.replace(/\.mp4$/, '.video.json');
  await saveJson(videoJsonPath, {
    panelId: `E${series.episodes.length}-S${shot.shotNumber}`,
    shotNumber: shot.shotNumber,
    video: {
      model: videoPrompt.model,
      prompt: videoPrompt.prompt,
      duration: videoPrompt.duration,
      audio: videoPrompt.audio,
    },
    metadata: {
      characters: shot.characters,
      dialogue: shot.dialogue,
      sfx: shot.sfx,
      transition: shot.transition,
      cameraMovement: shot.cameraMovement,
      ...extraMetadata,
    },
  });
}

function splitRenderedUnitIntoShots(
  unitOutputPath: string,
  unit: GenerationUnit,
  shotsByNumber: Map<number, ShotScript>,
  sceneDir: string,
): GenerationUnitSegment[] {
  const renderedDuration = getVideoDuration(unitOutputPath);
  const plannedTotal = unit.shotNumbers.reduce((sum, shotNumber) => {
    const shot = shotsByNumber.get(shotNumber);
    return sum + (shot ? parseShotDuration(shot.duration) : 0);
  }, 0);

  let offset = 0;
  const segments: GenerationUnitSegment[] = [];

  for (let index = 0; index < unit.shotNumbers.length; index++) {
    const shotNumber = unit.shotNumbers[index];
    const shot = shotsByNumber.get(shotNumber);
    if (!shot) continue;

    const outputPath = getShotVideoPath(sceneDir, shotNumber);
    const isLast = index === unit.shotNumbers.length - 1;
    const durationSec = isLast
      ? Math.max(0.1, renderedDuration - offset)
      : Math.max(0.1, renderedDuration * (parseShotDuration(shot.duration) / plannedTotal));

    archiveExisting(outputPath);
    runCommand('ffmpeg', [
      '-y',
      '-ss',
      String(offset),
      '-i',
      unitOutputPath,
      '-t',
      String(durationSec),
      '-c:v',
      'libx264',
      '-preset',
      'fast',
      '-crf',
      '18',
      '-c:a',
      'aac',
      '-ar',
      '44100',
      '-ac',
      '2',
      '-b:a',
      '192k',
      outputPath,
    ]);

    segments.push({
      shotNumber,
      startOffsetSec: Number(offset.toFixed(3)),
      durationSec: Number(durationSec.toFixed(3)),
      outputFile: `shot-${String(shotNumber).padStart(3, '0')}.mp4`,
    });

    offset += durationSec;
  }

  return segments;
}

/**
 * A shot generate-videos left without a clip from its staging ref (stage-ref,
 * rule 65), or that waits on one, and why.
 */
export interface UnrenderedStagedShot {
  shot: string;
  reason: string;
}

/** How a render reports a shot it left without a clip from its staging ref. */
interface StagingRun {
  /** For the runnable commands in the reasons (rule 44). */
  episode?: number;
  report: (entry: UnrenderedStagedShot) => void;
}

/**
 * Collect a render already queued for this output before anything decides
 * the shot's fate (rule 43: a billed job is never lost). Returns the job it
 * collected, or null when nothing was in flight or Venice no longer has it.
 */
async function collectRecordedRender(client: VeniceClient, outputPath: string): Promise<PendingJob | null> {
  const job = await findPendingJob(resolvePath(outputPath));
  if (!job || job.kind !== 'video') return null;
  console.log(`  Collecting in-flight job ${job.queueId} (${job.model}) first: it is paid for.`);
  try {
    await pollRenderedVideo(client, {
      prompt: { prompt: job.prompt ?? '', model: job.model, duration: '', audio: true },
      outputPath,
      queueId: job.queueId,
      model: job.model,
      effectiveModel: job.model,
      body: {},
      resumed: true,
      resumedTag: job.tag,
      collectOnly: true,
    });
    return job;
  } catch (err) {
    if (err instanceof RecordedJobGoneError) return null;
    throw err;
  }
}

/**
 * Why a staged shot (stage-ref, rule 65) cannot render from its pick, decided
 * from the shot and the pick alone, before anything is billed or moved: a
 * staging ref of another use, a picked image that is gone, a start frame with
 * no image-to-video lane in its lane's privacy tier or one that would drop
 * exact lip-sync, or a MiniMax image-to-video lane with a frame that may show
 * a face (it fails server-side after billing, anti-pattern 31). Undefined when
 * the shot is not staged or can render. generate-videos --retake asks before
 * it archives anything; the render asks again. (A plate pick on a lane that
 * sends no location reference is found once the shot's references resolve.)
 */
export async function stagedShotRefusal(
  series: SeriesState,
  shot: ShotScript,
  previousShot?: ShotScript,
  episode?: number,
): Promise<string | undefined> {
  const staging = shot.stagingRef;
  if (!staging) return undefined;
  const stageRef = (args: string) => stageRefCommand(series, episode, String(resolveDialogueShotId(shot)), args);
  if (staging.use !== 'plate' && staging.use !== 'start-frame') {
    return `its staging ref has use "${String(staging.use)}" (plate or start-frame); pick it again: ${stageRef('--pick <n>')}`;
  }
  const picked = stagingRefPath(series, staging);
  if (!existsSync(picked)) {
    return `the staging ref image ${staging.path} is not on disk; pick again (${stageRef('--pick <n>')}) or drop the pick (${stageRef('--clear')})`;
  }
  if (staging.use !== 'start-frame') return undefined;
  const resolution = resolveVideoModel(shot, series, previousShot);
  if (resolution.refused) return resolution.refused;
  if (i2vRejectsFaceStartFrame(resolution.modelId) && (await readImageProvenance(picked))?.hasFace !== false) {
    return `${resolution.modelId} fails server-side, after billing, on a start frame that shows a face (anti-pattern 31), and this staged frame may show one. ` +
      `Render the shot on a Seedance image-to-video lane, or, if the frame shows no face, set "hasFace": false in ${picked.replace(/\.(png|jpe?g|webp)$/i, '.provenance.json')}`;
  }
  return undefined;
}

async function renderSingleShotUnit(
  client: VeniceClient,
  series: SeriesState,
  shot: ShotScript,
  unit: GenerationUnit,
  sceneDir: string,
  previousRenderedShotPath: string | undefined,
  nextShotNumber: number | undefined,
  previousShot?: ShotScript,
  episodeAudioMix?: import('venice-video-harness/core/series/types.js').AudioMixDefaults,
  stagingRun: StagingRun = { report: () => {} },
): Promise<string[]> {
  // Suffixed inserts ("3b") must key their own panel/video files — using the
  // bare shotNumber here made every suffixed shot collide with its base shot
  // (path resolved to shot-003.*), so inserts were silently skipped as
  // "video exists".
  const shotId = resolveDialogueShotId(shot);
  const panelPath = getShotPanelPath(sceneDir, shotId);
  // A missing panel is only fatal for shots that will actually anchor on it.
  // Refs-only shots (Seedance R2V slot plan) don't send a start image, so the
  // decision to skip is deferred until after the prompt/references resolve.
  const panelExists = existsSync(panelPath);

  const videoPath = getShotVideoPath(sceneDir, shotId);

  // stage-ref (rule 65): a staged shot renders only from its pick. Every
  // reason not to render it is decided before anything is billed or moved,
  // and reported (generate-videos exits non-zero). The clip on disk stays as
  // it is; a stale one is archived only when its replacement lands.
  const staging = shot.stagingRef;
  const staleForPick = Boolean(staging) && existsSync(videoPath) && stagedClipIsStale(videoPath, shot);
  const stageRef = (args: string) => stageRefCommand(series, stagingRun.episode, String(shotId), args);
  const refuse = (reason: string): string[] => {
    const kept = existsSync(videoPath)
      ? ` Its clip on disk (${basename(videoPath)}) was not rendered from the pick and is left as it is.`
      : '';
    stagingRun.report({ shot: String(shotId), reason: `${reason}.${kept}` });
    console.warn(`  ⚠ Shot ${shotKey(shotId)}: not rendered from its staging ref: ${reason}.`);
    return [];
  };
  if (existsSync(videoPath) && !staleForPick) {
    console.log(`  Shot ${shotKey(shotId)}: video exists, skipping`);
    unit.renderedDurationSec = getVideoDuration(videoPath);
    unit.segments = [{
      shotNumber: shot.shotNumber,
      startOffsetSec: 0,
      durationSec: unit.renderedDurationSec,
      outputFile: `shot-${shotKey(shotId)}.mp4`,
    }];
    return [videoPath];
  }
  // From here the shot renders, so a staged one needs its pick.
  if (staging) {
    // A render already queued for this clip is collected first, whatever is
    // decided next (rule 43). One queued from this pick is the clip; one
    // queued before it is kept as the clip on disk, unmarked, until the
    // pick's own render lands.
    const collected = await collectRecordedRender(client, videoPath);
    if (collected) {
      const fromThisPick = collected.tag === stagingJobTag(shot);
      unit.model = collected.model;
      unit.renderedDurationSec = getVideoDuration(videoPath);
      unit.segments = [{ shotNumber: shot.shotNumber, startOffsetSec: 0, durationSec: unit.renderedDurationSec, outputFile: `shot-${shotKey(shotId)}.mp4` }];
      await saveSingleShotMetadata(series, shot, videoPath, { prompt: collected.prompt ?? '', model: collected.model, duration: shot.duration, audio: true }, {
        generationUnit: unit.unitId,
        collectedJob: { queueId: collected.queueId, queuedWithTag: collected.tag ?? null },
        ...(fromThisPick ? { stagingRef: stagingMetadata(shot) } : {}),
      });
      if (fromThisPick) return [videoPath];
      console.log(`  Shot ${shotKey(shotId)}: that render was queued before this staging ref was picked; it is kept as the clip until the pick's render lands.`);
    }
  }
  // Before any paid step (a voice reference, the render).
  const refusal = await stagedShotRefusal(series, shot, previousShot, stagingRun.episode);
  if (refusal) return refuse(refusal);
  if (staleForPick || (staging && existsSync(videoPath))) {
    console.log(`  Shot ${shotKey(shotId)}: the clip predates its staging ref (${staging!.use}, picked ${staging!.pickedAt.slice(0, 16)}); rendering it from the pick (the old clip is archived when the new one lands)`);
  }

  // Ensure the dialogue speaker has a voice-donor reference clip before the
  // prompt is built, so buildVideoPrompt can emit the @AudioN binding (A2/A3).
  await ensureVoiceReferenceForShot(client, series, shot, previousShot);

  const videoPrompt = buildVideoPrompt(shot, series, previousShot, episodeAudioMix);
  if (!videoPrompt.audio && shot.dialogue) {
    const reason = shot.nativeAudio === 'mute'
      ? 'shot.nativeAudio=mute'
      : episodeAudioMix?.suppressModelNarration
        ? 'episode.audioMix.suppressModelNarration'
        : shot.dialogue.character?.toUpperCase() === 'NARRATOR'
          ? 'NARRATOR shot (auto)'
          : 'unknown';
    console.log(`  Audio: model-native disabled (${reason})`);
  }
  unit.model = videoPrompt.model;

  if (videoPrompt.modelResolution) {
    const res = videoPrompt.modelResolution;
    console.log(`  Model: ${res.modelId}${res.upgraded ? ` (upgraded: ${res.reason})` : staging?.use === 'start-frame' ? ` (${res.reason})` : ''}`);
    if (res.autoUseElements) console.log('  Auto-enabled: elements (character identity anchoring)');
    if (res.autoUseReferenceImages) console.log('  Auto-enabled: reference images');
  }

  const { elements, referenceImagePaths, sceneImagePaths, voiceReferencePaths, hasSlotPlan } =
    resolveShotReferenceInputs(series, shot, videoPrompt);

  // An edited first frame picked with stage-ref is the shot's start frame,
  // over the panel and over a chained last frame (stagedShotRefusal checked
  // it against the lane).
  const stagedFrame = pickedStartFrame(series, shot);
  const plate = pickedPlate(series, shot);

  // Refs-only shots (Seedance R2V slot plan) don't anchor on the panel, so a
  // missing panel is fine there. Everything else still requires it.
  if (!panelExists && !hasSlotPlan && !stagedFrame) {
    if (staging) return refuse(`${videoPrompt.model} starts from the shot's panel, and ${basename(panelPath)} is missing`);
    console.warn(`  Panel not found: ${panelPath}, skipping shot ${shotId}`);
    return [];
  }

  // A plate staging ref must reach the model as a reference. A lane that
  // sends no location reference (image-to-video from the panel, text-to-video,
  // an R2V lane without @Image tags or scene images) cannot carry it, and a
  // render without it would be stamped as made from a pick it never saw. The
  // keyframe pipeline below carries it through its Stage A references.
  const sentPlate = (paths?: string[]): boolean =>
    Boolean(plate) && (paths ?? []).some(path => resolvePath(path) === resolvePath(plate!.path));
  // What renderVideoFile attaches: reference images and scene images only on the lanes that take them.
  const sentReferences = MODELS_SUPPORTING_REFERENCE_IMAGES.has(videoPrompt.model) ? referenceImagePaths : undefined;
  const sentScenes = MODELS_SUPPORTING_SCENE_IMAGES.has(videoPrompt.model) ? sceneImagePaths : undefined;
  if (plate && unit.useSeedanceKeyframe !== true && !sentPlate(sentReferences) && !sentPlate(sentScenes)) {
    return refuse(
      `${videoPrompt.model} sends no location reference, so its plate staging ref cannot reach the model. ` +
      `Pick it as a start frame instead (${stageRef(`${repickArgs(series, staging!)} --use start-frame`)}), or route the shot to an R2V lane with @Image tags`,
    );
  }

  let anchorImagePath = stagedFrame
    ?? chooseAnchorImagePath(unit, sceneDir, videoPath, previousRenderedShotPath, panelPath);
  if (stagedFrame) console.log(`  Start frame: staging ref ${staging!.path} (${staging!.model})`);
  const endFramePath = stagedFrame ? undefined : chooseEndFrameImagePath(unit, sceneDir, nextShotNumber);

  // --- AGENTS.md rule 32: Seedance R2V keyframe pipeline ---
  // Only for lip-sync models with no `reference_image_urls` lane (Wan 2.7
  // i2v), whose sole identity anchor is the single `image_url` keyframe. We
  // render a Seedance R2V identity-lock pass first, extract frame 1, and use
  // that frame as the keyframe. The planner skips this entirely when the
  // lip-sync model is itself an R2V lane.
  let keyframeArtifacts: SeedanceKeyframeArtifacts | undefined;
  let dialogueAudioPath: string | undefined;
  let stageAFailed = false;
  let stageAFailureReason: string | undefined;
  if (unit.useSeedanceKeyframe === true && !stagedFrame) {
    try {
      keyframeArtifacts = await renderSeedanceKeyframe(
        client,
        series,
        shot,
        sceneDir,
        videoPath,
        previousShot,
      );
      anchorImagePath = keyframeArtifacts.keyframePngPath;
    } catch (err) {
      stageAFailed = true;
      stageAFailureReason = err instanceof Error ? err.message : String(err);
      console.warn(
        `  ⚠ Seedance R2V keyframe pipeline failed (${stageAFailureReason}); falling back to panel-anchored single-pass render.`,
      );
      keyframeArtifacts = undefined;
      anchorImagePath = chooseAnchorImagePath(unit, sceneDir, videoPath, previousRenderedShotPath, panelPath);
    }
  }

  // The plate staging ref reached the model: as a reference of this render,
  // or through the Stage A keyframe it starts from.
  const plateSent = !plate
    || sentPlate(sentReferences)
    || sentPlate(sentScenes)
    || (keyframeArtifacts !== undefined && sentPlate(keyframeArtifacts.referenceImagePaths));
  if (!plateSent) {
    return refuse(
      stageAFailed
        ? `the keyframe pass that carries its plate staging ref failed (${stageAFailureReason}), and ${videoPrompt.model} alone cannot carry it`
        : `the keyframe pass for ${videoPrompt.model} did not carry its plate staging ref (check the reference budget)`,
    );
  }
  if (plate && !keyframeArtifacts && !(hasSlotPlan && MODELS_USING_IMAGE_TAGS.has(videoPrompt.model)) && existsSync(anchorImagePath)) {
    console.warn(
      `  ⚠ Shot ${shotKey(shotId)}: ${videoPrompt.model} also starts from ${anchorImagePath === panelPath ? 'the shot\'s panel' : 'a frame'} that was not edited. ` +
      `If it shows what the plate edit removed, stage the first frame instead: ${stageRef(`--from "${anchorImagePath}" --use start-frame --prompt "..."`)}`,
    );
  }

  // Exact lip-sync: wire the dialogue MP3 into the model so it follows the
  // real recording instead of synthesizing a voice. This is the step that
  // actually produces the lip-sync, so it runs for every audio-driven route —
  // `audio_url` on the keyframed Wan 2.7 i2v path and the in-family R2V path
  // (Seedance 2.x, MiniMax H3), `reference_audio_urls` on Wan 3.0 R2V.
  if (!stageAFailed
    && mustRenderAsExactLipSync(shot, series.videoDefaults)
    && (MODELS_SUPPORTING_AUDIO_INPUT.has(videoPrompt.model)
      || MODELS_LIP_SYNC_VIA_REFERENCE_AUDIO.has(videoPrompt.model))) {
    const audioDir = join(dirname(sceneDir), 'audio');
    console.log(`  Locating dialogue audio for ${videoPrompt.model} lip-sync`);
    dialogueAudioPath = await ensureDialogueAudio(client, series, shot, audioDir);
  }

  // A render queued before the pick (or for another pick) is told apart when
  // it is re-attached after an interruption (rule 43).
  const resumed: { job?: { tag?: string } } = {};
  const renderOptions: RenderVideoOptions = {
    prompt: videoPrompt,
    anchorImagePath,
    outputPath: videoPath,
    endFrameImagePath: endFramePath,
    elements,
    referenceImagePaths,
    sceneImagePaths,
    audioPath: dialogueAudioPath,
    voiceReferencePaths,
    aspectRatio: series.storyboardAspectRatio ?? '16:9',
    seedanceCompatibility: series.videoDefaults.seedanceCompatibility,
    characters: shot.characters,
    project: series.outputDir,
    resolution: series.videoDefaults.resolution,
    jobTag: stagingJobTag(shot),
    onResumed: job => { resumed.job = job; },
  };
  let savedPath = await renderVideoFile(client, renderOptions);

  // Reference-audio lip-sync takes sometimes re-perform the line instead of
  // following the clip. Keep a take only when its audio matches the clip;
  // set rejected takes aside so a re-run renders just those shots.
  let lipSyncFidelity: LipSyncFidelity | undefined;
  if (dialogueAudioPath && MODELS_LIP_SYNC_VIA_REFERENCE_AUDIO.has(videoPrompt.model)) {
    const maxAttempts = Math.max(1, series.videoDefaults.lipSyncMaxAttempts ?? 1);
    for (let attempt = 1; ; attempt++) {
      lipSyncFidelity = measureLipSyncFidelity(savedPath, dialogueAudioPath);
      const summary = `corr ${lipSyncFidelity.corr}, worst 1s window ${lipSyncFidelity.minWindowCorr}`;
      if (lipSyncFidelity.ok) {
        console.log(`  Lip-sync check: follows the clip (${summary})`);
        break;
      }
      let k = 1;
      while (existsSync(savedPath.replace(/\.mp4$/, `.rejected-${k}.mp4`))) k++;
      const rejectedPath = savedPath.replace(/\.mp4$/, `.rejected-${k}.mp4`);
      renameSync(savedPath, rejectedPath);
      console.warn(`  ⚠ Lip-sync check: take re-performed the line (${summary}); set aside as ${rejectedPath.split('/').pop()}`);
      if (attempt >= maxAttempts) {
        console.warn(`  ⚠ Shot ${shotKey(shotId)} left unrendered after ${attempt} take(s); re-run generate-videos to try again.`);
        if (staging) {
          stagingRun.report({ shot: String(shotId), reason: `the lip-sync check rejected ${attempt} take(s) rendered from its staging ref (set aside as .rejected-N.mp4); the shot has no current clip.` });
        }
        return [];
      }
      delete resumed.job;
      savedPath = await renderVideoFile(client, { ...renderOptions, forceRequeue: true });
    }
  }

  const durationSec = getVideoDuration(savedPath);
  unit.renderedDurationSec = durationSec;
  unit.segments = [{
    shotNumber: shot.shotNumber,
    startOffsetSec: 0,
    durationSec,
    outputFile: `shot-${shotKey(shotId)}.mp4`,
  }];

  const extraMetadata: Record<string, unknown> = { generationUnit: unit.unitId };
  // The clip is marked as made from the pick only when it was: the pick was
  // sent (refused above otherwise), and this is not a re-attached render that
  // was queued before the pick. Such a render is paid for, so it is kept, but
  // unmarked: it is stale, and the next run renders the shot from the pick.
  const resumedOtherInputs = resumed.job !== undefined && resumed.job.tag !== stagingJobTag(shot);
  const fromPick = Boolean(staging) && (staging!.use === 'plate' ? plateSent : anchorImagePath === stagedFrame);
  if (fromPick && !resumedOtherInputs) {
    extraMetadata.stagingRef = stagingMetadata(shot);
  } else if (staging) {
    const reason = resumedOtherInputs
      ? `generate-videos re-attached to a render queued before this staging ref was picked; it is paid for, so it is saved as the clip, but it is not from the pick. Render the shot from the pick: ${generateVideosCommand(series, stagingRun.episode)}`
      : 'the render did not use its staging ref.';
    stagingRun.report({ shot: String(shotId), reason });
    console.warn(`  ⚠ Shot ${shotKey(shotId)}: ${reason}`);
  }
  if (lipSyncFidelity) extraMetadata.lipSyncFidelity = lipSyncFidelity;
  if (keyframeArtifacts) {
    extraMetadata.seedanceKeyframe = {
      stageAVideo: relativeForMetadata(savedPath, keyframeArtifacts.stageAVideoPath),
      keyframePng: relativeForMetadata(savedPath, keyframeArtifacts.keyframePngPath),
      keyframeModel: unit.keyframeModel,
      dialogueAudio: dialogueAudioPath
        ? relativeForMetadata(savedPath, dialogueAudioPath)
        : null,
    };
  } else if (unit.useSeedanceKeyframe === true && stageAFailed) {
    extraMetadata.seedanceKeyframe = {
      attempted: true,
      success: false,
      reason: stageAFailureReason,
    };
  }

  await saveSingleShotMetadata(series, shot, savedPath, videoPrompt, extraMetadata);
  return [savedPath];
}

function relativeForMetadata(anchorPath: string, target: string): string {
  // Both anchorPath and target live in the same scene dir; return the
  // basename for compactness while preserving uniqueness within the dir.
  if (dirname(anchorPath) === dirname(target)) {
    return target.slice(dirname(target).length + 1);
  }
  return target;
}

async function renderMultiShotUnit(
  client: VeniceClient,
  series: SeriesState,
  shots: ShotScript[],
  unit: GenerationUnit,
  sceneDir: string,
  previousRenderedShotPath: string | undefined,
  nextShotNumber: number | undefined,
): Promise<string[]> {
  const shotOutputPaths = shots.map(shot => getShotVideoPath(sceneDir, shot.shotNumber));
  if (shotOutputPaths.every(path => existsSync(path))) {
    console.log(`  ${unit.unitId}: shot outputs exist, skipping`);
    let offset = 0;
    unit.segments = shotOutputPaths.map((path, index) => {
      const durationSec = getVideoDuration(path);
      const segment: GenerationUnitSegment = {
        shotNumber: shots[index].shotNumber,
        startOffsetSec: Number(offset.toFixed(3)),
        durationSec: Number(durationSec.toFixed(3)),
        outputFile: `shot-${String(shots[index].shotNumber).padStart(3, '0')}.mp4`,
      };
      offset += durationSec;
      return segment;
    });
    unit.renderedDurationSec = offset;
    return shotOutputPaths;
  }

  const unitOutputPath = join(sceneDir, unit.outputFile);
  const prompt = buildMultiShotPrompt(shots, unit, series);
  unit.model = prompt.model;

  // Reference-first multi-shot (Seedance R2V default): pure reference mode.
  // The slot plan carries all consistency; no panel anchor is needed or sent
  // (renderVideoFile omits image_url when a slot plan is present on an
  // @Image-tag model). Legacy i2v overrides still anchor on the first panel.
  const hasSlotPlan = (prompt.referenceSlots?.length ?? 0) > 0
    && MODELS_USING_IMAGE_TAGS.has(prompt.model);

  const firstPanelPath = getShotPanelPath(sceneDir, shots[0].shotNumber);
  if (!existsSync(firstPanelPath) && !hasSlotPlan) {
    console.warn(`  Panel not found: ${firstPanelPath}, skipping unit ${unit.unitId}`);
    return [];
  }

  const anchorImagePath = hasSlotPlan
    ? undefined
    : chooseAnchorImagePath(unit, sceneDir, unitOutputPath, previousRenderedShotPath);
  const endFramePath = hasSlotPlan
    ? undefined
    : chooseEndFrameImagePath(unit, sceneDir, nextShotNumber);

  if (prompt.modelResolution) {
    console.log(`  Model: ${prompt.model} (${prompt.modelResolution.reason})`);
  }

  // Resolve elements and references for multi-shot — same identity anchoring as single shots
  const allCharNames = Array.from(new Set(shots.flatMap(s => s.characters)));
  const resolvedChars = allCharNames
    .map(name => series.characters.find(c => c.name.toUpperCase() === name.toUpperCase()))
    .filter(Boolean) as typeof series.characters;

  const charDirFn2 = (name: string) => getCharacterDir(series, name);

  let elements: VideoElement[] | undefined;
  let referenceImagePaths: string[] | undefined;

  if (hasSlotPlan) {
    // Push reference_image_urls in EXACTLY the slot-plan order so the
    // prompt's @ImageN bindings match the request array (same invariant as
    // resolveCharacterElements on the single-shot path).
    const paths = prompt.referenceSlots!
      .map(slot => slot.path)
      .filter(p => existsSync(p));
    if (paths.length !== prompt.referenceSlots!.length) {
      console.warn('  ⚠ Multi-shot reference slot images missing on disk — @ImageN bindings may misalign; regenerate refs.');
    }
    referenceImagePaths = paths.length > 0 ? paths : undefined;
    if (referenceImagePaths) {
      console.log(`  Multi-shot slot plan: ${referenceImagePaths.length} reference(s) (pure reference mode)`);
    }
  } else if (prompt.characterElements && prompt.characterElements.length > 0
    && MODELS_SUPPORTING_ELEMENTS.has(prompt.model)) {
    elements = prompt.characterElements.map(slot => {
      const dir = charDirFn2(slot.characterName);
      const frontal = join(dir, 'front.png');
      const refs = ['three-quarter.png', 'profile.png', 'back.png']
        .map(f => join(dir, f))
        .filter(p => existsSync(p))
        .slice(0, 3);
      return {
        frontalImageUrl: existsSync(frontal) ? frontal : undefined,
        referenceImageUrls: refs.length > 0 ? refs : undefined,
      };
    });
    console.log(`  ${unit.unitId}: elements enabled for ${prompt.characterElements.map(s => s.characterName).join(', ')}`);
  } else if (MODELS_SUPPORTING_REFERENCE_IMAGES.has(prompt.model) && resolvedChars.length > 0) {
    referenceImagePaths = resolvedChars
      .flatMap(c => {
        const dir = charDirFn2(c.name);
        return ['front.png', 'three-quarter.png']
          .map(f => join(dir, f))
          .filter(p => existsSync(p));
      })
      .slice(0, 4);
    if (referenceImagePaths.length === 0) referenceImagePaths = undefined;
  }

  // Voice-donor clips for the unit's dialogue speakers, in @AudioN order
  // (only used by reference-audio-capable models with ≥1 reference image).
  const voiceReferencePaths = resolveVoiceReferencePaths(series, prompt);

  const savedUnitPath = await renderVideoFile(client, {
    prompt,
    anchorImagePath,
    outputPath: unitOutputPath,
    endFrameImagePath: endFramePath,
    elements,
    referenceImagePaths,
    voiceReferencePaths: voiceReferencePaths.length > 0 ? voiceReferencePaths : undefined,
    aspectRatio: series.storyboardAspectRatio ?? '16:9',
    seedanceCompatibility: series.videoDefaults.seedanceCompatibility,
    characters: Array.from(new Set(shots.flatMap(shot => shot.characters))),
    project: series.outputDir,
  });

  const segments = splitRenderedUnitIntoShots(savedUnitPath, unit, new Map(shots.map(shot => [shot.shotNumber, shot])), sceneDir);
  const shotPaths: string[] = [];

  for (const segment of segments) {
    const shot = shots.find(item => item.shotNumber === segment.shotNumber);
    if (!shot) continue;
    const shotPath = join(sceneDir, segment.outputFile);
    shotPaths.push(shotPath);

    await saveSingleShotMetadata(series, shot, shotPath, {
      ...prompt,
      duration: shot.duration,
    }, {
      generationUnit: unit.unitId,
      generatedFromUnit: unit.outputFile,
      unitStartOffsetSec: segment.startOffsetSec,
      unitDurationSec: segment.durationSec,
    });
  }

  unit.renderedDurationSec = Number(getVideoDuration(savedUnitPath).toFixed(3));
  unit.segments = segments;
  await saveJson(savedUnitPath.replace(/\.mp4$/, '.video.json'), {
    unitId: unit.unitId,
    shotNumbers: unit.shotNumbers,
    video: prompt,
    metadata: {
      unitType: unit.unitType,
      segments,
      decisionReasons: unit.decisionReasons,
    },
  });

  return shotPaths;
}

/**
 * Render a montage unit: ONE single-pass generation (Seedance 2.5, up to 30s)
 * prompted with the unit's shot list (or the SEQUENCE beat list), then cut at
 * the planned timestamps, snapped to the detected cuts, into per-shot clips —
 * canonical `shot-NNN.mp4` files for the assembler AND organized copies in
 * `media-library/scene-NN/` (with the uncut master and a manifest) for hand
 * editing / the Venice Video Creator.
 *
 * A unit whose clips are all on disk is skipped, even when no master carries
 * its name: the master is named after the scene and the first and last shot,
 * so a change in grouping (a script that gains `continuity` merges places and
 * renumbers later scenes) renames units whose shots did not change. Rendering
 * them again would bill them again; `generate-videos --retake` does that on
 * purpose. (Moving a master aside by hand no longer forces a re-render.)
 */
async function renderMontageUnit(
  client: VeniceClient,
  series: SeriesState,
  shots: ShotScript[],
  unit: GenerationUnit,
  sceneDir: string,
  coverage: CoverageRun = {},
): Promise<string[]> {
  const shotOutputPaths = unitClipPaths(sceneDir, unit, shots);
  const episodeDir = dirname(sceneDir);
  const unitOutputPath = join(sceneDir, unit.outputFile);
  const coverageTakes = unit.coverageTakes ?? 1;
  const addingCoverage = coverage.add === true && coverageTakes > 1 && !existsSync(join(sceneDir, coverageEditFile(unit.outputFile)));

  if (shotOutputPaths.every(path => existsSync(path)) && !addingCoverage) {
    if (existsSync(unitOutputPath)) {
      console.log(`  ${unit.unitId}: montage master and shot cuts exist, skipping`);
    } else {
      const episode = /episode-(\d+)$/.exec(basename(episodeDir))?.[1];
      console.log(`  ${unit.unitId}: shot cuts exist, skipping (no ${unit.outputFile} on disk; the cuts are kept and nothing is billed).`);
      // A bare number re-takes the units holding the shot and its inserts; an
      // insert whose base shot is in another unit is named by its own id.
      const ids = shots.map(shot => String(resolveDialogueShotId(shot)));
      const tokens = [...new Set(ids.map(id => (ids.includes(id.replace(/[a-z]+$/i, '')) ? id.replace(/[a-z]+$/i, '') : id)))];
      console.log(`    To render shots ${ids.join(', ')} again as one generation: generate-videos -p ${series.outputDir} -e ${episode ? Number(episode) : '<episode>'} --retake ${tokens.join(',')}`);
    }
    return adoptCutClips(unit, shots, shotOutputPaths, unitOutputPath);
  }

  if (coverageTakes > 1) {
    return renderMontageCoverage(client, series, shots, unit, sceneDir, coverage);
  }

  const prompt = buildMontagePrompt(shots, unit, series);
  unit.model = prompt.model;

  if (prompt.modelResolution) {
    console.log(`  Model: ${prompt.model} (${prompt.modelResolution.reason})`);
  }

  // Pure reference mode — same invariant as the multi-shot lane: push
  // reference_image_urls in EXACTLY the slot-plan order so @ImageN bindings
  // match the request array.
  let referenceImagePaths: string[] | undefined;
  if ((prompt.referenceSlots?.length ?? 0) > 0) {
    const paths = prompt.referenceSlots!
      .map(slot => slot.path)
      .filter(p => existsSync(p));
    if (paths.length !== prompt.referenceSlots!.length) {
      console.warn('  ⚠ Montage reference slot images missing on disk — @ImageN bindings may misalign; regenerate refs.');
    }
    referenceImagePaths = paths.length > 0 ? paths : undefined;
    if (referenceImagePaths) {
      console.log(`  Montage slot plan: ${referenceImagePaths.length} reference(s) (pure reference mode, ${getMaxReferenceImages(prompt.model)}-image budget)`);
    }
  }

  const voiceReferencePaths = resolveVoiceReferencePaths(series, prompt);

  const savedUnitPath = await renderVideoFile(client, {
    prompt,
    anchorImagePath: undefined,
    outputPath: unitOutputPath,
    referenceImagePaths,
    voiceReferencePaths: voiceReferencePaths.length > 0 ? voiceReferencePaths : undefined,
    aspectRatio: series.storyboardAspectRatio ?? '16:9',
    seedanceCompatibility: series.videoDefaults.seedanceCompatibility,
    characters: Array.from(new Set(shots.flatMap(shot => shot.characters))),
    project: series.outputDir,
  });

  // Cut at the beat boundaries — the same timestamps the prompt declared,
  // each snapped to the cut the model actually made near it.
  const { shotPaths, libraryPaths, segments } = cutMontageIntoShots({
    montagePath: savedUnitPath,
    unit,
    shots,
    sceneDir,
    episodeDir,
    archiveExisting,
  });
  console.log(`  Media library: ${libraryPaths.length} cut(s) + master → ${join(episodeDir, 'media-library', `scene-${String(unit.sceneNumber ?? 1).padStart(2, '0')}`)}`);

  for (const segment of segments) {
    const shot = shots.find(item => item.shotNumber === segment.shotNumber && (item.shotIdSuffix ?? '') === (segment.shotIdSuffix ?? ''));
    if (!shot) continue;
    await saveSingleShotMetadata(series, shot, join(sceneDir, segment.outputFile), {
      ...prompt,
      duration: shot.duration,
    }, {
      generationUnit: unit.unitId,
      generatedFromUnit: unit.outputFile,
      unitStartOffsetSec: segment.startOffsetSec,
      unitDurationSec: segment.durationSec,
      montageScene: unit.sceneNumber,
    });
  }

  unit.renderedDurationSec = Number(getVideoDuration(savedUnitPath).toFixed(3));
  unit.segments = segments;
  await saveJson(savedUnitPath.replace(/\.mp4$/, '.video.json'), {
    unitId: unit.unitId,
    shotNumbers: unit.shotNumbers,
    video: prompt,
    metadata: {
      unitType: unit.unitType,
      sceneNumber: unit.sceneNumber,
      montageBeats: unit.montageBeats,
      segments,
      decisionReasons: unit.decisionReasons,
    },
  });

  return shotPaths;
}

/** How a run treats coverage takes (rule 68). */
export interface CoverageRun {
  /** Check the intercut's joins with this vision model (the project's vision companion); unset: not checked. */
  qaModel?: string;
  /** Add coverage to a unit already cut from one take: render the missing takes and intercut (`--add-coverage`). */
  add?: boolean;
}

/** A take on disk rendered from this prompt (its recipe says so): kept, so an interrupted unit never bills a finished take twice. */
async function takeOnDisk(path: string, prompt: string): Promise<boolean> {
  if (!existsSync(path)) return false;
  const renders = ((await readShotRecipe(path))?.passes ?? []).filter(pass => pass.kind === 'video-generate');
  return renders.length > 0 && renders[renders.length - 1].prompt === prompt;
}

/**
 * A montage unit with coverage takes (rule 68): every take queued at once from
 * the same references and sound, each cut into its own folder of the media
 * library, then intercut (`coverage.ts`) into the canonical shot clips. Take 1
 * must render; a coverage take that fails leaves the edit to the takes that
 * did. The vision review runs when the run names a model.
 */
async function renderMontageCoverage(
  client: VeniceClient,
  series: SeriesState,
  shots: ShotScript[],
  unit: GenerationUnit,
  sceneDir: string,
  coverage: CoverageRun,
): Promise<string[]> {
  const episodeDir = dirname(sceneDir);
  const count = unit.coverageTakes ?? 1;
  const sceneNumber = unit.sceneNumber ?? 1;
  const prompts = Array.from({ length: count }, (_, i) => buildMontagePrompt(shots, unit, series, { coverageTake: i + 1 }));
  unit.model = prompts[0].model;
  if (prompts[0].modelResolution) console.log(`  Model: ${prompts[0].model} (${prompts[0].modelResolution.reason})`);
  console.log(`  Coverage: ${count} takes (${COVERAGE_TAKE_ANGLES.slice(0, count).join(', ')}), queued together, intercut after the render (rule 68)${unit.coverageHook ? '; the hook' : ''}`);

  // Every take sends the same references and voices, in the same order.
  const slots = prompts[0].referenceSlots ?? [];
  const slotPaths = slots.map(slot => slot.path).filter(path => existsSync(path));
  if (slotPaths.length !== slots.length) {
    console.warn('  ⚠ Montage reference slot images missing on disk — @ImageN bindings may misalign; regenerate refs.');
  }
  const referenceImagePaths = slotPaths.length > 0 ? slotPaths : undefined;
  const voiceReferencePaths = resolveVoiceReferencePaths(series, prompts[0]);

  const settled = await Promise.allSettled(prompts.map(async (prompt, i) => {
    const take = i + 1;
    const outputPath = join(sceneDir, coverageMasterFile(unit.outputFile, take));
    if (await takeOnDisk(outputPath, prompt.prompt)) {
      console.log(`  Take ${take}: ${basename(outputPath)} is on disk from this prompt; kept, nothing billed.`);
      return outputPath;
    }
    return renderVideoFile(client, {
      prompt,
      anchorImagePath: undefined,
      outputPath,
      referenceImagePaths,
      voiceReferencePaths: voiceReferencePaths.length > 0 ? voiceReferencePaths : undefined,
      aspectRatio: series.storyboardAspectRatio ?? '16:9',
      seedanceCompatibility: series.videoDefaults.seedanceCompatibility,
      characters: Array.from(new Set(shots.flatMap(shot => shot.characters))),
      project: series.outputDir,
      resolution: series.videoDefaults.resolution,
    });
  }));
  const first = settled[0];
  if (first.status === 'rejected') throw first.reason;
  const masters: Array<{ take: number; path: string }> = [];
  settled.forEach((result, i) => {
    if (result.status === 'fulfilled') masters.push({ take: i + 1, path: result.value });
    else console.warn(`  ⚠ Coverage take ${i + 1} did not render (${(result.reason as Error)?.message?.split('\n')[0] ?? result.reason}); the edit uses the takes that did.`);
  });

  // Each take into its own folder: media-library/scene-NN/take-K/.
  const takes: CoverageTake[] = [];
  let scriptedSegments: GenerationUnitSegment[] = [];
  for (const { take, path } of masters) {
    const { segments } = cutMontageIntoShots({
      montagePath: path, unit, shots, sceneDir, episodeDir, archiveExisting,
      takeDir: coverageTakeDir(episodeDir, sceneNumber, take),
    });
    if (take === 1) scriptedSegments = segments;
    takes.push(coverageTakeFromCut(take, basename(path), path, segments));
    await saveJson(path.replace(/\.mp4$/, '.video.json'), {
      unitId: unit.unitId,
      shotNumbers: unit.shotNumbers,
      video: prompts[take - 1],
      metadata: {
        unitType: unit.unitType,
        sceneNumber: unit.sceneNumber,
        montageBeats: unit.montageBeats,
        segments,
        decisionReasons: unit.decisionReasons,
        coverage: { take, of: count, angle: coverageAngleOf(take), edit: coverageEditFile(unit.outputFile) },
      },
    });
  }

  let edit = planCoverageEdit({
    unitId: unit.unitId,
    sceneNumber,
    hook: unit.coverageHook,
    shots: shots.map(shot => ({ id: shotIdOf(shot), file: `shot-${shotKey(shotIdOf(shot))}.mp4`, speech: speaksOnCamera(shot) })),
    takes,
    cutSec: resolveCoverageCutSec(series.videoDefaults),
  });
  if (coverage.qaModel && takes.length > 1) {
    console.log(`  Coverage review: ${coverageTakeJoins(edit)} join(s) between takes, checked with ${coverage.qaModel}...`);
    // Full-size frames, four a join: kept out of the project and removed after the review.
    const framesDir = mkdtempSync(join(tmpdir(), 'coverage-frames-'));
    try {
      edit = await reviewCoverageEdit(edit, {
        client,
        model: coverage.qaModel,
        baseDir: sceneDir,
        framesDir,
        text: index => shots[index]?.description,
        refs: index => castRefsFor(series, shots[index]?.characters ?? []),
      });
    } finally {
      rmSync(framesDir, { recursive: true, force: true });
    }
    const failed = edit.qa!.checks.filter(check => check.fix && !check.fix.startsWith('kept'));
    const unchecked = edit.qa!.checks.filter(check => check.errored).length;
    console.log(`  Coverage review: ${edit.qa!.checks.length} check(s), ${failed.length} join(s) repaired${unchecked ? `, ${unchecked} unchecked` : ''}.`);
  } else {
    edit.qa = { ran: false, checks: [], note: takes.length > 1 ? 'no vision model for this run: the joins are unchecked' : 'one take rendered: no joins between takes' };
  }
  writeFileSync(join(sceneDir, coverageEditFile(unit.outputFile)), `${JSON.stringify(edit, null, 2)}\n`);
  writeFileSync(join(sceneDir, coverageCutListFile(unit.outputFile)), `${JSON.stringify(coverageCutList(edit), null, 2)}\n`);

  const shotPaths = renderCoverageClips(edit, { baseDir: sceneDir, outputDir: sceneDir, archiveExisting });
  const libraryDir = join(episodeDir, 'media-library', `scene-${String(sceneNumber).padStart(2, '0')}`);
  for (const path of shotPaths) copyFileSync(path, join(libraryDir, basename(path)));
  console.log(`  Coverage edit: ${coverageCutCount(edit) + 1} piece(s) across ${shots.length} shot(s) from ${takes.length} take(s) → ${join(sceneDir, coverageEditFile(unit.outputFile))}`);

  let offset = 0;
  unit.segments = shotPaths.map((path, index) => {
    const durationSec = Number(getVideoDuration(path).toFixed(3));
    const segment: GenerationUnitSegment = {
      shotNumber: shots[index].shotNumber,
      ...(shots[index].shotIdSuffix ? { shotIdSuffix: shots[index].shotIdSuffix } : {}),
      startOffsetSec: scriptedSegments[index]?.startOffsetSec ?? Number(offset.toFixed(3)),
      durationSec,
      outputFile: basename(path),
    };
    offset += durationSec;
    return segment;
  });
  unit.renderedDurationSec = Number(getVideoDuration(join(sceneDir, unit.outputFile)).toFixed(3));
  for (const [index, shot] of shots.entries()) {
    await saveSingleShotMetadata(series, shot, shotPaths[index], { ...prompts[0], duration: shot.duration }, {
      generationUnit: unit.unitId,
      generatedFromUnit: unit.outputFile,
      unitStartOffsetSec: unit.segments[index].startOffsetSec,
      unitDurationSec: unit.segments[index].durationSec,
      montageScene: unit.sceneNumber,
      ...coverageClipMetadata(edit, index),
    });
  }
  return shotPaths;
}

/** Front sheets (and object references) for a shot's cast, for the coverage review. */
function castRefsFor(series: SeriesState, names: string[]): Array<{ name: string; file: string }> {
  const refs: Array<{ name: string; file: string }> = [];
  for (const name of names) {
    const member = series.characters.find(c => c.name.toUpperCase() === name.toUpperCase());
    if (!member) continue;
    const dir = getCharacterDir(series, member.name);
    const file = ['front.png', 'anchor.png', 'three-quarter.png'].map(f => join(dir, f)).find(path => existsSync(path));
    if (file) refs.push({ name: member.name, file });
  }
  return refs;
}

async function renderMultiShotUnitUntilSuccess(
  client: VeniceClient,
  series: SeriesState,
  shots: ShotScript[],
  unit: GenerationUnit,
  sceneDir: string,
  previousRenderedShotPath: string | undefined,
  nextShotNumber: number | undefined,
): Promise<string[]> {
  let attempt = 1;

  while (true) {
    try {
      if (attempt > 1) {
        console.log(`  ${unit.unitId}: retrying multi-shot render (attempt ${attempt})`);
      }

      return await renderMultiShotUnit(
        client,
        series,
        shots,
        unit,
        sceneDir,
        previousRenderedShotPath,
        nextShotNumber,
      );
    } catch (err) {
      // A classified refusal is final: a face-screening refusal fails on the
      // same images every time, and a provider refusal has already had its one
      // refunded retry inside submitVideoQueue. Looping here would only bill
      // (or spam the queue endpoint, anti-pattern 27b).
      if (err instanceof VideoRefusalError) throw err;
      // A FAILED render is final too: its pending-job record is already
      // cleared, so a retry re-queues and re-bills the same body. A faces-off
      // refusal is thrown before the queue call on the same images every time.
      if (err instanceof VideoGenerationFailedError) throw err;
      if (err instanceof FacesOffModelError) throw err;
      if (err instanceof VeniceRequestError) {
        console.warn(`  ${unit.unitId}: multi-shot attempt ${attempt} failed (HTTP ${err.status}): ${err.message}`);
        console.warn(`  Error body: ${JSON.stringify(err.body, null, 2)}`);
      } else {
        console.warn(`  ${unit.unitId}: multi-shot attempt ${attempt} failed - ${err}`);
      }
      console.warn(`  ${unit.unitId}: keeping multi-shot strategy, retrying in ${(MULTISHOT_RETRY_DELAY_MS / 1000).toFixed(0)}s`);
      attempt += 1;
      await sleep(MULTISHOT_RETRY_DELAY_MS);
    }
  }
}

export interface GenerateEpisodeVideosResult {
  videoPaths: string[];
  plan: GenerationPlan;
  /**
   * Staged shots (stage-ref) whose clip on disk is not from their staging ref
   * after this run, with why. The caller reports them and exits non-zero.
   */
  unrenderedStaged: UnrenderedStagedShot[];
}

/**
 * Pre-flight check that every shot's requested duration is renderable on the
 * model it was routed to. Throws a single error listing all violations so the
 * operator can fix the script in one pass rather than fail-and-retry against
 * Venice (which returns HTTP 422 deep into the queue call with a generic
 * message).
 *
 * Examples this catches:
 *   - duration: "16s" routed to seedance-2-0-* (max 15s)
 *   - duration: "12s" routed to veo3.1-fast-image-to-video (max 8s)
 *   - duration: "8s" routed to wan-2-7-reference-to-video (max 10s, but step
 *     restriction — 8s not in [5s, 10s])
 */
export function assertShotDurationsValid(
  shots: ShotScript[],
  plan: GenerationPlan,
): void {
  type Violation = {
    shotNumber: number;
    duration: string;
    durationSec: number;
    model: string;
    maxSec: number;
    allowed: string[];
  };
  const violations: Violation[] = [];

  const shotById = new Map(shots.map(s => [s.shotNumber, s]));
  for (const unit of plan.units) {
    const model = unit.model;
    const modelSpec = getVideoModel(model);
    if (!modelSpec) {
      // Unknown model — registry may be stale. Don't block; the API will
      // surface the real error if the model is actually missing.
      continue;
    }
    // Montage units render as ONE generation: per-shot durations are beat
    // windows inside it, not renderable clips, so only the unit's total
    // duration is validated against the model ladder.
    if (unit.unitType === 'montage') {
      const unitSec = parseShotDuration(unit.duration);
      if (unitSec > modelSpec.maxDurationSec || !modelSpec.durations.includes(unit.duration)) {
        violations.push({
          shotNumber: unit.shotNumbers[0],
          duration: unit.duration,
          durationSec: unitSec,
          model,
          maxSec: modelSpec.maxDurationSec,
          allowed: modelSpec.durations,
        });
      }
      continue;
    }
    for (const shotNum of unit.shotNumbers) {
      const shot = shotById.get(shotNum);
      if (!shot) continue;
      const requestedSec = parseShotDuration(shot.duration);
      if (!Number.isFinite(requestedSec) || requestedSec <= 0) continue;
      if (requestedSec > modelSpec.maxDurationSec) {
        violations.push({
          shotNumber: shotNum,
          duration: shot.duration,
          durationSec: requestedSec,
          model,
          maxSec: modelSpec.maxDurationSec,
          allowed: modelSpec.durations,
        });
        continue;
      }
      // The model may have a stepped duration ladder (e.g. Wan 2.7 R2V only
      // accepts 5s/10s). Use modelSupportsDuration for the loose
      // (under-the-ceiling) check, then a strict membership check when the
      // model exposes an explicit ladder. Strict check catches 8s on Wan 2.7
      // R2V which modelSupportsDuration's lenient fallback would let through.
      const passesLenient = modelSupportsDuration(model, shot.duration);
      const passesStrict = modelSpec.durations.length === 0
        || modelSpec.durations.includes(shot.duration);
      if (!passesLenient || !passesStrict) {
        violations.push({
          shotNumber: shotNum,
          duration: shot.duration,
          durationSec: requestedSec,
          model,
          maxSec: modelSpec.maxDurationSec,
          allowed: modelSpec.durations,
        });
      }
    }
  }

  if (violations.length === 0) return;
  const lines = violations.map(v =>
    `  shot ${v.shotNumber}: duration "${v.duration}" (${v.durationSec}s) exceeds model "${v.model}" ceiling ${v.maxSec}s (allowed: ${v.allowed.join(', ') || '<none>'})`,
  );
  throw new Error(
    `Shot duration preflight failed for ${violations.length} shot(s):\n${lines.join('\n')}\n` +
    `Edit script.json and re-run, or update the model registry in packages/core/src/venice/models.ts if the ceiling has changed.`,
  );
}

export interface GenerateEpisodeVideosOptions {
  /**
   * Units rendered at once (default {@link DEFAULT_RENDER_CONCURRENCY}). `1`
   * renders one unit at a time in plan order.
   */
  concurrency?: number;
  /**
   * Render only the units at these positions in `plan.units` (a re-take:
   * `unitIndicesForShots`). Every other unit is left as it is and never
   * rendered, even when its clips are missing; the clips it has still give a
   * chained unit its start frame and the returned plan its segments. Pass the
   * whole plan, not the selected units: shots are matched to units in plan
   * order. Positions, not unit ids: an insert's single shares its base
   * shot's id.
   */
  onlyUnits?: ReadonlySet<number>;
  /** Coverage takes (rule 68): the vision model that checks the intercut's joins, and `--add-coverage`. */
  coverage?: CoverageRun;
}

interface PreparedUnit {
  unit: GenerationUnit;
  shots: ShotScript[];
  /** Last shot of the closest earlier unit, for prompt continuity. */
  previousShot?: ShotScript;
  nextShotNumber?: number;
}

/**
 * Render every unit in the plan, up to `options.concurrency` at once.
 *
 * Units start in plan order. A unit whose start frame is the previous clip's
 * last frame (`startFrameStrategy: 'previous-last-frame'`) waits for that clip;
 * every other unit renders from its own panel or references and does not wait.
 * After a failure no further unit starts, and units already queued (Venice has
 * billed them) are polled to completion before the first error is rethrown.
 * With `options.onlyUnits`, only those units render; the returned plan is the
 * whole plan, with the others' segments read from their clips on disk.
 */
export async function generateEpisodeVideos(
  client: VeniceClient,
  series: SeriesState,
  shots: ShotScript[],
  sceneDir: string,
  plan: GenerationPlan,
  episodeAudioMix?: import('venice-video-harness/core/series/types.js').AudioMixDefaults,
  options: GenerateEpisodeVideosOptions = {},
): Promise<GenerateEpisodeVideosResult> {
  // Fail fast on duration / model mismatches before any Venice queue call.
  assertShotDurationsValid(shots, plan);

  const requested = options.concurrency ?? DEFAULT_RENDER_CONCURRENCY;
  if (!Number.isInteger(requested) || requested < 1) {
    throw new Error(`Render concurrency must be a whole number of at least 1 (got ${requested}).`);
  }

  // Suffixed inserts ("13b") share their base shotNumber, so a Map keyed by
  // shotNumber collapses "13" and "13b" onto one entry and the base shot is
  // silently skipped as "video exists" (the insert's video). The plan is
  // built from `shots` in order with each shot in exactly one unit, so
  // resolveUnitShots matches unit shots with a sequential cursor instead.
  const unitShotLists = resolveUnitShots(plan, shots);
  let previousShot: ShotScript | undefined;
  const prepared: PreparedUnit[] = plan.units.map((unit, unitIndex) => {
    const unitShots = unitShotLists[unitIndex];
    const entry: PreparedUnit = {
      unit,
      shots: unitShots,
      previousShot,
      nextShotNumber: plan.units[unitIndex + 1]?.shotNumbers[0],
    };
    if (unitShots.length > 0) previousShot = unitShots[unitShots.length - 1];
    return entry;
  });

  // A re-take renders only the selected units; the rest report what they have.
  const selected = (index: number): boolean => !options.onlyUnits || options.onlyUnits.has(index);
  const total = prepared.filter((_, index) => selected(index)).length;
  const concurrency = Math.min(requested, Math.max(1, total));
  const parallel = concurrency > 1;
  if (parallel) {
    const chained = prepared.filter((p, index) => selected(index) && p.unit.startFrameStrategy === 'previous-last-frame').length;
    console.log(`Rendering up to ${concurrency} units at once`
      + `${chained > 0 ? ` (${chained} start from the previous clip's last frame and wait for it)` : ''}.\n`);
  }

  // One promise per unit: its saved paths, or null when it did not render
  // because another unit failed. Chained units read their start frame here.
  const resolvers: Array<(paths: string[] | null) => void> = [];
  const rendered = prepared.map((_, index) =>
    new Promise<string[] | null>(resolve => { resolvers[index] = resolve; }));

  let failure: { error: unknown } | undefined;
  let finished = 0;
  let started = 0;
  // Keyed by plan position: a suffixed insert ("13b") shares its base shot's unit id.
  const inProgress = new Map<number, string>();
  const unrenderedStaged: UnrenderedStagedShot[] = [];
  // Units that left a shot without a clip from its staging ref this run.
  const notFromPick = new Set<number>();
  const stagingRunFor = (index: number): StagingRun => ({
    episode: plan.episode,
    report: entry => { unrenderedStaged.push(entry); notFromPick.add(index); },
  });

  // A chained unit starts from the most recent clip saved before it; units that
  // rendered nothing (missing panel, rejected take) are skipped over. A unit
  // that left a staged shot without a clip from its pick stops the walk: the
  // chained unit waits for it rather than start from an older clip (billed,
  // and the wrong frame).
  const chainStart = async (index: number): Promise<{ path?: string; waitsOn?: number }> => {
    for (let i = index - 1; i >= 0; i--) {
      const paths = await rendered[i];
      if (notFromPick.has(i)) return { waitsOn: i };
      if (paths && paths.length > 0) return { path: paths[paths.length - 1] };
    }
    return {};
  };
  // A shot whose clip is missing, or a staged shot whose clip is not from its pick.
  const clipsToRender = ({ unit, shots: unitShots }: PreparedUnit): ShotScript[] => {
    const clips = unitClipPaths(sceneDir, unit, unitShots);
    return unitShots.filter((shot, i) => !existsSync(clips[i]) || stagedClipIsStale(clips[i], shot));
  };
  // Whether a unit has anything to render, by the same checks the units make before they skip.
  const needsRender = (prepared: PreparedUnit): boolean => clipsToRender(prepared).length > 0;
  const waitForPick = (index: number, waitsOn: string): string[] => {
    const run = stagingRunFor(index);
    for (const shot of prepared[index].shots) {
      run.report({
        shot: String(resolveDialogueShotId(shot)),
        reason: `it starts from the last frame of shot ${waitsOn}, which has no clip from its staging ref yet (or waits on one), so it is not rendered from an older clip; it renders after shot ${waitsOn} does`,
      });
    }
    console.warn(`  ⚠ ${prepared[index].unit.unitId}: waits for shot ${waitsOn}, which has no clip from its staging ref yet (or waits on one).`);
    return [];
  };

  // Feeds the shell's `/jobs` view, so a backgrounded episode render reports
  // which units are under way instead of only whatever the latest poll said.
  const reportUnits = (index: number, position: number): void => {
    reportProgress(parallel
      ? {
        phase: 'render',
        current: finished,
        total,
        detail: `${finished}/${total} units done · rendering ${[...inProgress.values()].join(', ')}`,
      }
      : {
        phase: 'render',
        current: position,
        total,
        detail: `unit ${position}/${total} · shot ${prepared[index].shots[0].shotNumber}`,
      });
  };

  const renderUnit = (index: number, previousRenderedShotPath: string | undefined): Promise<string[]> => {
    const { unit, shots: unitShots, previousShot: unitPreviousShot, nextShotNumber } = prepared[index];
    if (unit.unitType === 'single') {
      return renderSingleShotUnit(
        client,
        series,
        unitShots[0],
        unit,
        sceneDir,
        previousRenderedShotPath,
        nextShotNumber,
        unitPreviousShot,
        episodeAudioMix,
        stagingRunFor(index),
      );
    }
    if (unit.unitType === 'montage') {
      return renderMontageUnit(client, series, unitShots, unit, sceneDir, options.coverage);
    }
    return renderMultiShotUnitUntilSuccess(
      client,
      series,
      unitShots,
      unit,
      sceneDir,
      previousRenderedShotPath,
      nextShotNumber,
    );
  };

  // Workers take units in plan order, so a unit's predecessors have always
  // started before it waits on them; nothing can wait on a unit not yet taken.
  let next = 0;
  const worker = async (): Promise<void> => {
    while (next < prepared.length && !failure) {
      const index = next++;
      const { unit, shots: unitShots } = prepared[index];
      if (unitShots.length === 0) {
        resolvers[index]([]);
        continue;
      }
      if (!selected(index)) {
        let existing: string[] = [];
        try {
          existing = adoptExistingOutputs(unit, unitShots, sceneDir);
        } catch (error) {
          console.warn(`  ${unit.unitId}: could not read its clips (${(error as Error).message}); left as it is.`);
        }
        // A staged shot (stage-ref) this re-take leaves alone is not taken as
        // rendered when its clip is not from its pick: it is reported, and a
        // unit that starts from its last frame waits.
        const staged = clipsToRender(prepared[index]).filter(shot => shot.stagingRef);
        if (staged.length > 0) {
          const run = stagingRunFor(index);
          for (const shot of staged) {
            run.report({
              shot: String(resolveDialogueShotId(shot)),
              reason: `it has no clip from its staging ref, and this re-take leaves it as it is; render it too: ${generateVideosCommand(series, plan.episode)} --retake ${resolveDialogueShotId(shot)}`,
            });
          }
        }
        resolvers[index](existing);
        continue;
      }

      let previousRenderedShotPath: string | undefined;
      let waitsOn: string | undefined;
      if (unit.startFrameStrategy === 'previous-last-frame') {
        const start = await chainStart(index);
        previousRenderedShotPath = start.path;
        if (start.waitsOn !== undefined) {
          waitsOn = prepared[start.waitsOn].shots.map(shot => String(resolveDialogueShotId(shot))).join(', ');
        }
      }
      if (failure) {
        resolvers[index](null);
        break;
      }

      inProgress.set(index, unit.unitId);
      reportUnits(index, ++started);
      try {
        const paths = waitsOn && needsRender(prepared[index])
          ? waitForPick(index, waitsOn)
          : parallel
            ? await runWithLinePrefix(`[${unit.unitId}] `, () => renderUnit(index, previousRenderedShotPath))
            : await renderUnit(index, previousRenderedShotPath);
        resolvers[index](paths);
        if (!parallel) console.log('');
      } catch (error) {
        failure ??= { error };
        resolvers[index](null);
      } finally {
        inProgress.delete(index);
        finished += 1;
      }
    }
  };
  await Promise.all(Array.from({ length: concurrency }, worker));

  if (failure) {
    for (const resolve of resolvers) resolve(null);
    throw failure.error;
  }
  const outcomes = await Promise.all(rendered);
  return { videoPaths: outcomes.flatMap(paths => paths ?? []), plan, unrenderedStaged };
}
