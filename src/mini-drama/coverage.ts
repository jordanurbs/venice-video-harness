// ---------------------------------------------------------------------------
// Coverage takes (rule 68)
//
// One long generation keeps a scene consistent (rule 50), but it comes back
// with few cuts and few angles, and the hook most of all. Editors fix that with
// coverage: the same action filmed again from other positions, cut together.
//
// A long shot-list montage unit, and the episode's hook, renders two or three
// takes: take 1 as scripted, take 2 closer, take 3 wider or from the side.
// Every take keeps the shots, their time windows, the references and the
// sound, so the takes run in step like cameras on one performance. The edit
// intercuts them: each shot opens on its scripted framing, then cuts to
// another take about every two seconds (faster in the hook), always to another
// angle, under the scripted take's sound. A shot where someone speaks on
// camera stays whole on one take, with that take's own sound, so the mouth
// matches the line. Every join between two takes is checked with the
// project's vision model (the same moment from another camera: the same
// people, nobody missing, the same screen direction, the action carrying on),
// and a join that fails takes another take, or loses the cut.
//
// What a unit writes:
//   scene-001/<unit>.mp4, <unit>.take2.mp4, <unit>.take3.mp4   the takes' masters
//   scene-001/<unit>.coverage.json                             the edit: pieces in master frames
//   scene-001/<unit>.coverage.cuts.json                        the edit as a cut list (qa-videos --cut-list)
//   scene-001/shot-NNN.mp4                                     the intercut shots, which assembly, QA and subtitles read
//   media-library/scene-NN/take-K/                             each take cut into its shots, for hand editing
// ---------------------------------------------------------------------------

import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { basename, dirname, isAbsolute, join } from 'node:path';
import { spawnSync } from 'node:child_process';
import type { GenerationUnitSegment, ShotScript } from 'venice-video-harness/core/series/types.js';
import type { VeniceClient } from '../venice/client.js';
import type { TimelineAudioClip, TimelineSegment } from './timeline-export/types.js';
import { extractFrameAtOrBefore, visionDataUri, type VideoQaVerdict } from './video-qa.js';

// ---- The camera in each take -------------------------------------------------

export type CoverageAngle = 'scripted' | 'closer' | 'wider';

/** Take 1 as scripted, take 2 closer, take 3 wider or from the side. */
export const COVERAGE_TAKE_ANGLES: readonly CoverageAngle[] = ['scripted', 'closer', 'wider'];

export function coverageAngleOf(take: number): CoverageAngle {
  return COVERAGE_TAKE_ANGLES[Math.min(Math.max(Math.round(take), 1), COVERAGE_TAKE_ANGLES.length) - 1];
}

const LADDER: Record<Exclude<CoverageAngle, 'scripted'>, Record<ShotScript['type'], string>> = {
  closer: {
    establishing: 'Closer coverage: a low medium shot on the first person or the key detail of the place, the place behind them',
    action: 'Closer coverage: a low close-up on the hands, feet or object that drive the action, the camera moving with them',
    dialogue: 'Closer coverage: a close-up on whoever speaks, at eye level, just off the lens',
    reaction: 'Closer coverage: a tight close-up on the face, eyes and mouth, the camera still',
    'close-up': 'Closer coverage: an extreme close-up on the detail that matters, the eyes, the hands or the object',
    insert: 'Closer coverage: a macro detail of the object, shallow focus',
  },
  wider: {
    establishing: 'Wider coverage: a high wide from above, the whole place and everyone in it in frame',
    action: 'Wider coverage: a wide from the side, the camera tracking alongside at a distance, whole bodies and the place in frame',
    dialogue: 'Wider coverage: a medium two-shot in profile from the side, everyone in the exchange in frame',
    reaction: 'Wider coverage: a medium shot from a three-quarter angle, the person and what they react to in frame',
    'close-up': 'Wider coverage: a medium shot from a three-quarter angle, the subject and their surroundings in frame',
    insert: 'Wider coverage: a medium shot that shows who holds the object and where they are',
  },
};

/**
 * The camera for a shot in coverage take 2 or 3: the shot's own
 * `coverageAngles` line when it has one, else the ladder by shot type. Empty
 * for take 1, which keeps the scripted camera.
 */
export function coverageCameraFor(shot: Pick<ShotScript, 'type' | 'coverageAngles'>, take: number): string {
  if (take <= 1) return '';
  const own = shot.coverageAngles?.[take - 2]?.replace(/\s+/g, ' ').trim().replace(/\.+$/, '');
  if (own) return own;
  const angle = coverageAngleOf(take);
  if (angle === 'scripted') return '';
  return LADDER[angle][shot.type] ?? LADDER[angle].action;
}

/** The line a coverage take's prompt carries after its first line. */
export function coverageTakeLine(take: number, of: number): string {
  return `Coverage take ${take} of ${of}, for an editor who cuts between the takes: the same scene, with the action, positions, timing, dialogue and sound exactly as written, filmed from other camera positions. Only the camera changes. Every shot keeps its time window, and screen direction holds: anyone moving toward screen right still moves toward screen right.`;
}

// ---- Where things are ------------------------------------------------------------

/** A take's master: take 1 is the unit's own file, take K is `<unit>.takeK.mp4` beside it. */
export function coverageMasterFile(outputFile: string, take: number): string {
  return take <= 1 ? outputFile : outputFile.replace(/\.mp4$/i, `.take${take}.mp4`);
}

/** The unit's edit, beside its masters. */
export function coverageEditFile(outputFile: string): string {
  return outputFile.replace(/\.mp4$/i, '.coverage.json');
}

/** The unit's edit as a cut list for `qa-videos --cut-list`. */
export function coverageCutListFile(outputFile: string): string {
  return outputFile.replace(/\.mp4$/i, '.coverage.cuts.json');
}

/** Each take cut into its shots, for hand editing. */
export function coverageTakeDir(episodeDir: string, sceneNumber: number, take: number): string {
  return join(episodeDir, 'media-library', `scene-${String(sceneNumber).padStart(2, '0')}`, `take-${take}`);
}

// ---- The edit ---------------------------------------------------------------------

export interface CoverageTake {
  take: number;
  angle: CoverageAngle;
  /** The take's master: a file name in the folder the edit lives in, or an absolute path. */
  master: string;
  fps: number;
  frames: number;
  width: number;
  height: number;
  hasAudio: boolean;
  /** Each shot's window in the master, in shot order: its first frame and the frame after its last. */
  shots: Array<[number, number]>;
}

export interface CoveragePiece {
  take: number;
  /** Where the piece starts in its shot, in timeline frames. */
  at: number;
  /** Its length in timeline frames. */
  frames: number;
  /** Its first frame in its take's master. */
  from: number;
}

export interface CoverageShot {
  /** Shot id ("13b"). */
  id: string;
  /** The intercut clip, a file name in the edit's folder ("shot-013b.mp4"). */
  file: string;
  /** Someone speaks on camera: the shot stays whole on one take, with that take's sound. */
  speech: boolean;
  /** The shot's length in timeline frames: the scripted take's window. */
  frames: number;
  /** Where the shot's sound comes from: a take, and its first frame in that master. */
  audio: { take: number; from: number };
  pieces: CoveragePiece[];
}

export interface CoverageJoinCheck {
  /** The shot the incoming piece belongs to. */
  shot: string;
  from: string;
  to: string;
  verdict: VideoQaVerdict;
  issues: string[];
  /** The check could not run: the join is unchecked, not passed. */
  errored?: boolean;
  /** What the edit did about a failed join. */
  fix?: string;
}

export interface CoverageEdit {
  version: 1;
  unitId: string;
  sceneNumber?: number;
  hook: boolean;
  /** The timeline's frame rate: the scripted take's. */
  fps: number;
  cutSec: number;
  takes: CoverageTake[];
  shots: CoverageShot[];
  qa?: { ran: boolean; model?: string; checks: CoverageJoinCheck[]; note?: string };
}

/** No piece holds for less than this, in seconds. */
export const MIN_COVERAGE_PIECE_SEC = 1;

/** The hook cuts at this share of the usual piece length. */
const HOOK_CUT_SCALE = 0.75;

function takeOf(edit: Pick<CoverageEdit, 'takes'>, take: number): CoverageTake | undefined {
  return edit.takes.find(item => item.take === take);
}

/** A take's frames for `frames` timeline frames. */
function takeFrames(edit: Pick<CoverageEdit, 'fps'>, take: CoverageTake, frames: number): number {
  return Math.max(1, Math.round((frames * take.fps) / edit.fps));
}

/**
 * The first frame in a take's master of the moment `at` frames into shot
 * `index`, for a piece `frames` long; null when the take cannot fill it. The
 * takes ran from one shot list, so a moment sits at the same share of each
 * take's window for the shot.
 */
export function pieceSource(
  edit: Pick<CoverageEdit, 'takes' | 'fps'>,
  take: number,
  index: number,
  at: number,
  frames: number,
  shotFrames: number,
): number | null {
  const source = takeOf(edit, take);
  const window = source?.shots[index];
  if (!source || !window) return null;
  const [start, end] = window;
  const length = end - start;
  const need = takeFrames(edit, source, frames);
  if (length < need) return null;
  const into = Math.round((at / Math.max(1, shotFrames)) * length);
  return start + Math.min(Math.max(0, into), length - need);
}

export interface CoveragePlanInput {
  unitId: string;
  sceneNumber?: number;
  hook?: boolean;
  shots: Array<{ id: string; file: string; speech: boolean }>;
  /** Take 1, the scripted take, first. */
  takes: CoverageTake[];
  cutSec: number;
  minPieceSec?: number;
}

/**
 * Lay the takes out on the timeline. The scripted take's windows set each
 * shot's length and its sound. A shot is cut into pieces of about `cutSec`
 * (three quarters of it in the hook), never under a second: the first on the
 * scripted take, then the other takes in turn, never the same take twice in a
 * row. A shot where someone speaks on camera stays whole, on the scripted take.
 */
export function planCoverageEdit(input: CoveragePlanInput): CoverageEdit {
  if (input.takes.length === 0) throw new Error(`Coverage for ${input.unitId}: no take to cut.`);
  const backbone = backboneOf(input);
  const fps = backbone.fps;
  const edit: CoverageEdit = {
    version: 1,
    unitId: input.unitId,
    ...(input.sceneNumber !== undefined ? { sceneNumber: input.sceneNumber } : {}),
    hook: Boolean(input.hook),
    fps,
    cutSec: input.cutSec,
    takes: input.takes,
    shots: [],
  };
  const targetFrames = input.cutSec * (input.hook ? HOOK_CUT_SCALE : 1) * fps;
  const minFrames = Math.max(1, Math.round((input.minPieceSec ?? MIN_COVERAGE_PIECE_SEC) * fps));
  const others = input.takes.map(take => take.take).filter(take => take !== backbone.take);
  let turn = 0;

  input.shots.forEach((shot, index) => {
    const window = backbone.shots[index];
    if (!window) throw new Error(`Coverage for ${input.unitId}: the scripted take has no window for shot ${shot.id}.`);
    const frames = window[1] - window[0];
    const count = shot.speech || others.length === 0
      ? 1
      : Math.max(1, Math.min(Math.round(frames / targetFrames), Math.floor(frames / minFrames)));
    const bounds = Array.from({ length: count + 1 }, (_, j) => Math.round((j * frames) / count));
    const pieces: CoveragePiece[] = [];
    for (let j = 0; j < count; j++) {
      const at = bounds[j];
      const length = bounds[j + 1] - at;
      const previous = pieces[pieces.length - 1];
      const order = j === 0
        ? [backbone.take]
        : [...others.slice(turn % others.length), ...others.slice(0, turn % others.length), backbone.take];
      const take = order.find(candidate => candidate !== previous?.take
        && pieceSource(edit, candidate, index, at, length, frames) !== null);
      if (take === undefined) {
        // Nothing else can fill it: the piece before holds on.
        if (previous) previous.frames += length;
        else pieces.push({ take: backbone.take, at, frames: length, from: window[0] + at });
        continue;
      }
      if (take !== backbone.take) turn = others.indexOf(take) + 1;
      pieces.push({ take, at, frames: length, from: pieceSource(edit, take, index, at, length, frames)! });
    }
    edit.shots.push({
      id: shot.id,
      file: shot.file,
      speech: shot.speech,
      frames,
      audio: { take: backbone.take, from: window[0] },
      pieces: refreshSources(edit, index, frames, mergeRuns(pieces)),
    });
  });
  return edit;
}

/** The scripted take: take 1, or the first take listed. */
function backboneOf(edit: Pick<CoverageEdit, 'takes'>): CoverageTake {
  return edit.takes.find(take => take.take === 1) ?? edit.takes[0];
}

/** Recompute each piece's source after a change of take or length; a piece no take can fill goes to the scripted take. */
function refreshSources(edit: Pick<CoverageEdit, 'takes' | 'fps'>, index: number, shotFrames: number, pieces: CoveragePiece[]): CoveragePiece[] {
  const backbone = backboneOf(edit);
  return pieces.map(piece => {
    const from = pieceSource(edit, piece.take, index, piece.at, piece.frames, shotFrames);
    if (from !== null) return { ...piece, from };
    return { ...piece, take: backbone.take, from: backbone.shots[index][0] + piece.at };
  });
}

/** Every piece of the edit in timeline order, with its shot. */
function piecesInOrder(edit: CoverageEdit): Array<{ index: number; piece: number }> {
  return edit.shots.flatMap((shot, index) => shot.pieces.map((_, piece) => ({ index, piece })));
}

/** The number of cuts the edit makes, counting the joins between shots. */
export function coverageCutCount(edit: CoverageEdit): number {
  return Math.max(0, piecesInOrder(edit).length - 1);
}

/** How many joins put one take after another (the joins the review checks). */
export function coverageTakeJoins(edit: CoverageEdit): number {
  const order = piecesInOrder(edit);
  return order.slice(1).filter((item, i) => {
    const before = order[i];
    return edit.shots[before.index].pieces[before.piece].take !== edit.shots[item.index].pieces[item.piece].take;
  }).length;
}

// ---- Reading the takes ----------------------------------------------------------

export interface MasterProbe {
  fps: number;
  frames: number;
  width: number;
  height: number;
  hasAudio: boolean;
}

function rate(value: unknown): number {
  const [num, den] = String(value ?? '').split('/').map(Number);
  const fps = den ? num / den : num;
  return Number.isFinite(fps) && fps > 0 ? fps : 0;
}

/** A master's frame rate, frame count, size and whether it has sound. Null when it has no video. */
export function probeMaster(path: string): MasterProbe | null {
  const r = spawnSync('ffprobe', [
    '-v', 'error', '-show_entries', 'stream=codec_type,width,height,avg_frame_rate,r_frame_rate,nb_frames,duration:format=duration',
    '-of', 'json', path,
  ], { encoding: 'utf-8' });
  let parsed: { streams?: Array<Record<string, unknown>>; format?: { duration?: string } } = {};
  try {
    parsed = JSON.parse(r.stdout || '{}');
  } catch {
    return null;
  }
  const streams = parsed.streams ?? [];
  const video = streams.find(stream => stream.codec_type === 'video');
  if (!video) return null;
  const fps = rate(video.avg_frame_rate) || rate(video.r_frame_rate) || 24;
  const counted = Number(video.nb_frames);
  const seconds = Number(video.duration) || Number(parsed.format?.duration) || 0;
  return {
    fps,
    frames: Number.isInteger(counted) && counted > 0 ? counted : Math.round(seconds * fps),
    width: Number(video.width) || 0,
    height: Number(video.height) || 0,
    hasAudio: streams.some(stream => stream.codec_type === 'audio'),
  };
}

/** A take from its master and the windows the montage cutter cut it at. */
export function coverageTakeFromCut(take: number, master: string, masterPath: string, segments: GenerationUnitSegment[]): CoverageTake {
  const probe = probeMaster(masterPath);
  if (!probe) throw new Error(`Coverage take ${take}: ${masterPath} has no video.`);
  return {
    take,
    angle: coverageAngleOf(take),
    master,
    ...probe,
    shots: segments.map(segment => {
      const start = Math.round(segment.startOffsetSec * probe.fps);
      return [start, Math.min(probe.frames, start + Math.max(1, Math.round(segment.durationSec * probe.fps)))] as [number, number];
    }),
  };
}

// ---- Checking the joins -------------------------------------------------------------

const JOIN_SYSTEM_PROMPT = `You are a film-continuity supervisor checking ONE cut in an edit that cuts between takes of one scene, filmed from different camera positions. Usually shot B is the SAME moment as the end of shot A, seen by another camera. When the request says the cut is also a change of shot, B starts the script's next shot straight after A, and may frame another part of the place or other people. Images 1 and 2 are the end of A (its middle, then its last frame). Images 3 and 4 are the start of B (its first frame, then its middle). Any further images are references for people and objects, named in the request.
Answer each question by looking hard at the frames. Describe before you judge.
- people: for each person who appears in BOTH shots, the same face, hair and clothes? same, different, or n/a when no person appears in both.
- missing: B's camera sees the same moment from elsewhere. Is anyone or anything that A shows, and that B's framing is wide enough and pointed the right way to include, absent from B? "missing" or "none". A close-up that leaves people out of frame is "none".
- props: the object in use in A and in B. The same object, a different one, or n/a?
- facing: screen direction. Does each person and vehicle move or look the same way across the screen in B as in A (left to right stays left to right)? same, reversed, or n/a.
- action: does B show the moment A ends on, or one just after it (no jump back, no big jump ahead)? continues or breaks.
- light: the same time of day and light, or different?
Respond with JSON only, every key present: {"people": {"answer": "same" | "different" | "n/a", "note": string}, "missing": {"answer": "missing" | "none", "note": string}, "props": {"answer": "same" | "different" | "n/a", "note": string}, "facing": {"answer": "same" | "reversed" | "n/a", "note": string}, "action": {"answer": "continues" | "breaks", "note": string}, "light": {"answer": "same" | "different", "note": string}}`;

const JOIN_KEYS = ['people', 'missing', 'props', 'facing', 'action', 'light'] as const;
type JoinKey = typeof JOIN_KEYS[number];

const JOIN_ANSWERS: Record<JoinKey, readonly string[]> = {
  people: ['same', 'different', 'n/a'],
  missing: ['missing', 'none'],
  props: ['same', 'different', 'n/a'],
  facing: ['same', 'reversed', 'n/a'],
  action: ['continues', 'breaks'],
  light: ['same', 'different'],
};

const JOIN_FAULT: Record<JoinKey, string> = {
  people: 'different', missing: 'missing', props: 'different', facing: 'reversed', action: 'breaks', light: 'different',
};

const JOIN_SEVERITY: Record<JoinKey, 'critical' | 'moderate' | 'low'> = {
  people: 'critical', missing: 'critical', props: 'moderate', facing: 'moderate', action: 'moderate', light: 'low',
};

/**
 * The verdict follows from the answers: a different person or someone missing
 * is critical; a different prop, reversed screen direction or a jump in the
 * action moderate; a change of light low. A reply that does not answer all six
 * questions with an allowed value is unchecked, never a pass (rule 46).
 */
export function coverageJoinVerdict(reply: unknown): { verdict: VideoQaVerdict; issues: string[]; errored?: boolean } {
  const answers = new Map<JoinKey, { answer: string; note: string }>();
  const unanswered: JoinKey[] = [];
  for (const key of JOIN_KEYS) {
    const entry = reply && typeof reply === 'object' && !Array.isArray(reply) ? (reply as Record<string, unknown>)[key] : undefined;
    const fields = entry && typeof entry === 'object' ? entry as { answer?: unknown; note?: unknown } : {};
    const answer = typeof fields.answer === 'string' ? fields.answer.trim().toLowerCase() : '';
    if (!JOIN_ANSWERS[key].includes(answer)) { unanswered.push(key); continue; }
    answers.set(key, { answer, note: typeof fields.note === 'string' ? fields.note.trim() : '' });
  }
  if (unanswered.length) {
    return { verdict: 'FLAG-LOW', issues: [`the reply did not answer the checklist (${unanswered.join(', ')})`], errored: true };
  }
  const broken = JOIN_KEYS.filter(key => answers.get(key)!.answer === JOIN_FAULT[key]);
  const verdict: VideoQaVerdict = broken.some(key => JOIN_SEVERITY[key] === 'critical') ? 'FLAG-CRITICAL'
    : broken.some(key => JOIN_SEVERITY[key] === 'moderate') ? 'FLAG-MODERATE'
      : broken.length ? 'FLAG-LOW' : 'PASS';
  return { verdict, issues: broken.map(key => (answers.get(key)!.note ? `${key}: ${answers.get(key)!.note}` : key)) };
}

export interface CoverageJoinSide {
  file: string;
  inSec: number;
  outSec: number;
  label: string;
}

/** One vision call on one join: the end of A against the start of B. */
export async function checkCoverageJoin(
  client: Pick<VeniceClient, 'chatJson'>,
  model: string,
  a: CoverageJoinSide,
  b: CoverageJoinSide,
  options: { framesDir: string; text?: string; refs?: Array<{ name: string; file: string }>; nextShot?: boolean },
): Promise<{ verdict: VideoQaVerdict; issues: string[]; errored?: boolean }> {
  try {
    mkdirSync(options.framesDir, { recursive: true });
    const stamp = `${a.label}-${b.label}`.replace(/[^a-z0-9]+/gi, '-');
    const frames: Array<[CoverageJoinSide, number, string]> = [
      [a, a.inSec + (a.outSec - a.inSec) / 2, 'a-mid'],
      [a, a.outSec - 0.05, 'a-last'],
      [b, Math.min(b.inSec + 0.08, b.inSec + (b.outSec - b.inSec) / 2), 'b-first'],
      [b, b.inSec + (b.outSec - b.inSec) / 2, 'b-mid'],
    ];
    const images: string[] = [];
    for (const [side, at, name] of frames) {
      const out = join(options.framesDir, `${stamp}-${name}.png`);
      if (extractFrameAtOrBefore(side.file, at, out, { notBeforeSec: side.inSec }) === undefined) {
        return { verdict: 'FLAG-LOW', issues: [`could not read a frame from ${side.file} at ${at.toFixed(2)} s`], errored: true };
      }
      images.push(visionDataUri(out));
    }
    const refs = (options.refs ?? []).filter(ref => existsSync(ref.file)).slice(0, 3);
    for (const ref of refs) images.push(visionDataUri(ref.file));
    const text = [
      options.nextShot ? 'This cut is also a change of shot: B starts the next shot of the scene, straight after A.' : '',
      options.text ? `The shots should show: ${options.text}` : '',
      ...refs.map((ref, i) => `Image ${5 + i} is the reference for ${ref.name}.`),
    ].filter(Boolean).join('\n');
    const reply = await client.chatJson<unknown>({
      model,
      systemPrompt: JOIN_SYSTEM_PROMPT,
      userPrompt: `${text ? `${text}\n` : ''}Does the cut from ${a.label} to ${b.label} hold together ${options.nextShot ? 'as the next shot' : 'as two cameras on one moment'}?`,
      images,
      // Reasoning vision models spend most of the budget thinking (rule 47).
      maxTokens: 8000,
      temperature: 0.2,
      label: `coverage join ${a.label} → ${b.label}`,
    });
    return coverageJoinVerdict(reply);
  } catch (err) {
    return { verdict: 'FLAG-LOW', issues: [`the check failed: ${err instanceof Error ? err.message : String(err)}`], errored: true };
  }
}

export interface CoverageReview {
  client: Pick<VeniceClient, 'chatJson'>;
  model: string;
  /** The folder the edit's masters are named from. */
  baseDir: string;
  framesDir: string;
  /** What a shot should show (its description), by shot index. */
  text?: (index: number) => string | undefined;
  /** Reference sheets for a shot's cast, by shot index. */
  refs?: (index: number) => Array<{ name: string; file: string }>;
  /** Vision calls at once (default 4). */
  concurrency?: number;
  /** Rounds of check and repair (default 3). */
  rounds?: number;
}

/** A master's path from the edit's folder. */
export function coverageMasterPath(baseDir: string, master: string): string {
  return isAbsolute(master) ? master : join(baseDir, master);
}

function sideOf(edit: CoverageEdit, baseDir: string, index: number, piece: number): CoverageJoinSide {
  const item = edit.shots[index].pieces[piece];
  const take = takeOf(edit, item.take)!;
  const frames = takeFrames(edit, take, item.frames);
  return {
    file: coverageMasterPath(baseDir, take.master),
    inSec: item.from / take.fps,
    outSec: (item.from + frames) / take.fps,
    label: `shot ${edit.shots[index].id} take ${item.take} at ${(item.at / edit.fps).toFixed(2)}s`,
  };
}

async function pool<T, R>(items: T[], size: number, run: (item: T) => Promise<R>): Promise<R[]> {
  const results: R[] = new Array(items.length);
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const index = next++;
      results[index] = await run(items[index]);
    }
  };
  await Promise.all(Array.from({ length: Math.max(1, Math.min(size, items.length)) }, worker));
  return results;
}

/**
 * Check every join that puts one take after another and repair the ones that
 * fail (critical or moderate). The incoming piece takes another take that has
 * not failed there; failing that, the piece before holds on through it (inside
 * a shot) or the shot opens on the take the last one ended on (a take's own
 * cut between its shots). Repaired joins are checked again, up to `rounds`.
 * A join the check could not read is kept and reported as unchecked.
 */
export async function reviewCoverageEdit(planned: CoverageEdit, review: CoverageReview): Promise<CoverageEdit> {
  const edit = structuredClone(planned);
  const checks: CoverageJoinCheck[] = [];
  const seen = new Map<string, CoverageJoinCheck>();
  const failedAt = new Set<string>();
  const rounds = review.rounds ?? 3;
  for (let round = 0; round < rounds; round++) {
    const order = piecesInOrder(edit);
    const joins = order.slice(1).map((to, i) => ({ from: order[i], to })).filter(({ from, to }) =>
      edit.shots[from.index].pieces[from.piece].take !== edit.shots[to.index].pieces[to.piece].take);
    const key = (join: typeof joins[number]) => {
      const a = edit.shots[join.from.index].pieces[join.from.piece];
      const b = edit.shots[join.to.index].pieces[join.to.piece];
      return `${a.take}:${a.from}:${a.frames}>${b.take}:${b.from}:${b.frames}`;
    };
    const todo = joins.filter(join => !seen.has(key(join)));
    if (todo.length === 0) break;
    const results = await pool(todo, review.concurrency ?? 4, join => checkCoverageJoin(
      review.client,
      review.model,
      sideOf(edit, review.baseDir, join.from.index, join.from.piece),
      sideOf(edit, review.baseDir, join.to.index, join.to.piece),
      {
        framesDir: review.framesDir,
        nextShot: join.from.index !== join.to.index,
        text: review.text?.(join.to.index),
        refs: [...(review.refs?.(join.from.index) ?? []), ...(review.refs?.(join.to.index) ?? [])]
          .filter((ref, i, all) => all.findIndex(other => other.file === ref.file) === i),
      },
    ));
    let changed = false;
    todo.forEach((join, i) => {
      const result = results[i];
      const check: CoverageJoinCheck = {
        shot: edit.shots[join.to.index].id,
        from: sideOf(edit, review.baseDir, join.from.index, join.from.piece).label,
        to: sideOf(edit, review.baseDir, join.to.index, join.to.piece).label,
        verdict: result.verdict,
        issues: result.issues,
        ...(result.errored ? { errored: true } : {}),
      };
      seen.set(key(join), check);
      checks.push(check);
    });
    // Repair in timeline order. A repair can remove a piece, so each failed
    // join is found again by where its two pieces start; one a repair has
    // already changed is checked again next round instead.
    const failed = todo.flatMap((join, i) => {
      const result = results[i];
      if (result.errored || (result.verdict !== 'FLAG-CRITICAL' && result.verdict !== 'FLAG-MODERATE')) return [];
      const a = edit.shots[join.from.index].pieces[join.from.piece];
      const b = edit.shots[join.to.index].pieces[join.to.piece];
      return [{ check: checks[checks.length - todo.length + i], from: { index: join.from.index, at: a.at, take: a.take }, to: { index: join.to.index, at: b.at, take: b.take } }];
    });
    for (const item of failed) {
      const from = edit.shots[item.from.index].pieces.findIndex(piece => piece.at === item.from.at && piece.take === item.from.take);
      const to = edit.shots[item.to.index].pieces.findIndex(piece => piece.at === item.to.at && piece.take === item.to.take);
      failedAt.add(`${item.to.index}:${item.to.at}:${item.to.take}`);
      if (from < 0 || to < 0) {
        item.check.fix = 'changed by an earlier repair: checked again';
        continue;
      }
      const fix = repairJoin(edit, { index: item.from.index, piece: from }, { index: item.to.index, piece: to }, failedAt);
      item.check.fix = fix ?? 'kept: no other take fits there';
      if (fix) changed = true;
    }
    if (!changed) break;
  }
  return {
    ...edit,
    qa: {
      ran: true,
      model: review.model,
      checks,
      ...(checks.some(check => check.errored) ? { note: `${checks.filter(check => check.errored).length} join(s) could not be checked: unchecked, not passed` } : {}),
    },
  };
}

/** Repair one failed join in place; what was done, or null when nothing could change. */
function repairJoin(
  edit: CoverageEdit,
  from: { index: number; piece: number },
  to: { index: number; piece: number },
  failedAt: Set<string>,
): string | null {
  const shot = edit.shots[to.index];
  const piece = shot.pieces[to.piece];
  const before = edit.shots[from.index].pieces[from.piece];
  const next = shot.pieces[to.piece + 1];
  const candidates = edit.takes.map(take => take.take).filter(take =>
    take !== piece.take
    && take !== before.take
    && take !== next?.take
    && !failedAt.has(`${to.index}:${piece.at}:${take}`)
    && pieceSource(edit, take, to.index, piece.at, piece.frames, shot.frames) !== null);
  if (candidates.length > 0) {
    const take = candidates[0];
    const was = piece.take;
    piece.take = take;
    piece.from = pieceSource(edit, take, to.index, piece.at, piece.frames, shot.frames)!;
    if (shot.speech) shot.audio = { take, from: piece.from };
    return `take ${was} → take ${take}`;
  }
  if (from.index === to.index) {
    // Inside a shot: the piece before holds on through it.
    before.frames += piece.frames;
    shot.pieces.splice(to.piece, 1);
    shot.pieces = refreshSources(edit, to.index, shot.frames, mergeRuns(shot.pieces));
    return 'cut removed: the piece before holds on';
  }
  // Between shots: open the shot on the take the last one ended on, a cut that take made itself.
  if (before.take !== piece.take && pieceSource(edit, before.take, to.index, piece.at, piece.frames, shot.frames) !== null) {
    const was = piece.take;
    piece.take = before.take;
    shot.pieces = refreshSources(edit, to.index, shot.frames, mergeRuns(shot.pieces));
    if (shot.speech) shot.audio = { take: shot.pieces[0].take, from: shot.pieces[0].from };
    return `take ${was} → take ${before.take}, whose own cut joins the shots`;
  }
  return null;
}

/** Neighbouring pieces on one take become one. */
function mergeRuns(pieces: CoveragePiece[]): CoveragePiece[] {
  const out: CoveragePiece[] = [];
  for (const piece of pieces) {
    const last = out[out.length - 1];
    if (last && last.take === piece.take) last.frames += piece.frames;
    else out.push({ ...piece });
  }
  return out;
}

// ---- Rendering the intercut shots -------------------------------------------------

/** The size every piece is scaled to: the largest take's (an upgraded take beside a draft). */
function frameSize(edit: CoverageEdit): { width: number; height: number } {
  const width = Math.max(...edit.takes.map(take => take.width || 0));
  const height = Math.max(...edit.takes.map(take => take.height || 0));
  return { width: width + (width % 2), height: height + (height % 2) };
}

/**
 * Render one intercut shot: its pieces, each from its take's master, under
 * the shot's sound. Cuts fall on frames; the seek lands about a second ahead
 * and the trim counts frames from there, as the montage cutter does.
 */
export function renderCoverageShot(edit: CoverageEdit, index: number, baseDir: string, outputPath: string): void {
  const shot = edit.shots[index];
  const { width, height } = frameSize(edit);
  const args: string[] = ['-y', '-v', 'error'];
  const filters: string[] = [];
  const seekTo = (take: CoverageTake, frame: number) => {
    const lead = Math.max(0, frame - Math.round(take.fps));
    const seekSec = lead > 0 ? (lead - 0.5) / take.fps : 0;
    if (seekSec > 0) args.push('-ss', seekSec.toFixed(6));
    args.push('-i', coverageMasterPath(baseDir, take.master));
    return { lead, seekSec };
  };
  shot.pieces.forEach((piece, j) => {
    const take = takeOf(edit, piece.take);
    if (!take) throw new Error(`Coverage for ${edit.unitId}: shot ${shot.id} uses take ${piece.take}, which the edit does not list.`);
    const { lead } = seekTo(take, piece.from);
    const first = piece.from - lead;
    filters.push(`[${j}:v]trim=start_frame=${first}:end_frame=${first + takeFrames(edit, take, piece.frames)},setpts=PTS-STARTPTS,`
      + `fps=${edit.fps},scale=${width}:${height}:flags=lanczos,setsar=1,format=yuv420p,trim=end_frame=${piece.frames},setpts=PTS-STARTPTS[v${j}]`);
  });
  filters.push(`${shot.pieces.map((_, j) => `[v${j}]`).join('')}concat=n=${shot.pieces.length}:v=1:a=0[v]`);
  const sound = takeOf(edit, shot.audio.take);
  const withAudio = Boolean(sound?.hasAudio);
  if (sound && withAudio) {
    const { seekSec } = seekTo(sound, shot.audio.from);
    const start = shot.audio.from / sound.fps - seekSec;
    filters.push(`[${shot.pieces.length}:a]atrim=start=${start.toFixed(6)}:end=${(start + shot.frames / edit.fps).toFixed(6)},asetpts=PTS-STARTPTS[a]`);
  }
  args.push(
    '-filter_complex', filters.join(';'),
    '-map', '[v]', ...(withAudio ? ['-map', '[a]'] : []),
    '-c:v', 'libx264', '-preset', 'fast', '-crf', '18', '-pix_fmt', 'yuv420p', '-r', String(edit.fps),
    ...(withAudio ? ['-c:a', 'aac', '-ar', '44100', '-ac', '2', '-b:a', '192k'] : []),
    outputPath,
  );
  const r = spawnSync('ffmpeg', args, { encoding: 'utf-8' });
  if (r.status !== 0) throw new Error(`ffmpeg could not render the intercut ${outputPath}: ${(r.stderr ?? '').slice(-400)}`);
}

/**
 * Recompute every piece's source and every shot's sound from the takes'
 * current windows, after a take is cut again (an upgraded draft). The pieces
 * keep their takes and their share of the shot; a shot whose scripted window
 * moved by a frame stretches its pieces to fit.
 */
export function rebaseCoverageEdit(edit: CoverageEdit): CoverageEdit {
  const backbone = backboneOf(edit);
  edit.shots.forEach((shot, index) => {
    const window = backbone?.shots[index];
    const frames = window ? window[1] - window[0] : shot.frames;
    if (frames !== shot.frames && frames > 0) {
      const bounds = [...shot.pieces.map(piece => Math.round((piece.at * frames) / shot.frames)), frames];
      shot.pieces = shot.pieces.map((piece, j) => ({ ...piece, at: bounds[j], frames: Math.max(1, bounds[j + 1] - bounds[j]) }));
      shot.frames = frames;
    }
    shot.pieces = refreshSources(edit, index, shot.frames, shot.pieces);
    const sound = takeOf(edit, shot.audio.take);
    if (shot.speech && shot.pieces.length === 1) shot.audio = { take: shot.pieces[0].take, from: shot.pieces[0].from };
    else if (sound?.shots[index]) shot.audio = { take: sound.take, from: sound.shots[index][0] };
  });
  return edit;
}

/** Whether the edit uses a take, for a piece or for a shot's sound. */
export function coverageUsesTake(edit: CoverageEdit, take: number): boolean {
  return edit.shots.some(shot => shot.audio.take === take || shot.pieces.some(piece => piece.take === take));
}

/**
 * Render the intercut again from its edit after takes were cut again (an
 * upgraded draft): the takes are probed afresh, a re-cut take takes its new
 * windows, every source is rebased, and the clips are rendered and copied to
 * the scene's media library. Returns the clips.
 */
export function rebuildCoverage(
  editPath: string,
  recut: Map<number, GenerationUnitSegment[]>,
  archiveExisting: (path: string) => unknown,
): string[] {
  const edit = readCoverageEdit(editPath);
  if (!edit) return [];
  const baseDir = dirname(editPath);
  for (const take of edit.takes) {
    const master = coverageMasterPath(baseDir, take.master);
    const fresh = recut.get(take.take);
    if (fresh) Object.assign(take, coverageTakeFromCut(take.take, take.master, master, fresh));
    else {
      const probe = probeMaster(master);
      if (probe) Object.assign(take, { width: probe.width, height: probe.height, hasAudio: probe.hasAudio });
    }
  }
  rebaseCoverageEdit(edit);
  writeCoverageEdit(editPath, edit);
  writeFileSync(editPath.replace(/\.coverage\.json$/, '.coverage.cuts.json'), `${JSON.stringify(coverageCutList(edit), null, 2)}\n`);
  const clips = renderCoverageClips(edit, { baseDir, outputDir: baseDir, archiveExisting });
  if (edit.sceneNumber !== undefined) {
    const libraryDir = join(dirname(baseDir), 'media-library', `scene-${String(edit.sceneNumber).padStart(2, '0')}`);
    if (existsSync(libraryDir)) for (const clip of clips) copyFileSync(clip, join(libraryDir, basename(clip)));
  }
  return clips;
}

/** Render every intercut shot into `outputDir` (the canonical clips), archiving what was there. */
export function renderCoverageClips(
  edit: CoverageEdit,
  options: { baseDir: string; outputDir: string; archiveExisting: (path: string) => unknown },
): string[] {
  mkdirSync(options.outputDir, { recursive: true });
  return edit.shots.map((shot, index) => {
    const outputPath = join(options.outputDir, shot.file);
    options.archiveExisting(outputPath);
    renderCoverageShot(edit, index, options.baseDir, outputPath);
    return outputPath;
  });
}

// ---- On disk ------------------------------------------------------------------------

export function writeCoverageEdit(path: string, edit: CoverageEdit): void {
  writeFileSync(path, `${JSON.stringify(edit, null, 2)}\n`);
}

/** The edit at `path`, or null when there is none or it is not an edit. */
export function readCoverageEdit(path: string): CoverageEdit | null {
  if (!existsSync(path)) return null;
  try {
    const edit = JSON.parse(readFileSync(path, 'utf-8')) as CoverageEdit;
    return edit?.version === 1 && Array.isArray(edit.takes) && Array.isArray(edit.shots) ? edit : null;
  } catch {
    return null;
  }
}

/** The edit as a cut list `qa-videos --cut-list` reads: every piece, from its master. */
export function coverageCutList(edit: CoverageEdit): { clips: Array<Record<string, unknown>> } {
  return {
    clips: edit.shots.flatMap(shot => shot.pieces.map(piece => {
      const take = takeOf(edit, piece.take)!;
      return {
        id: `shot ${shot.id} take ${piece.take} at ${(piece.at / edit.fps).toFixed(2)}s`,
        file: take.master,
        in: Number((piece.from / take.fps).toFixed(3)),
        out: Number(((piece.from + takeFrames(edit, take, piece.frames)) / take.fps).toFixed(3)),
        shot: shot.id,
        generation: take.master,
        ...(shot.speech ? { speech: true } : {}),
      };
    })),
  };
}

/** Every coverage edit in a scene folder, by the intercut clip each shot writes. */
export function coverageShotsIn(sceneDir: string): Map<string, { edit: CoverageEdit; shot: CoverageShot }> {
  const found = new Map<string, { edit: CoverageEdit; shot: CoverageShot }>();
  if (!existsSync(sceneDir)) return found;
  for (const name of readdirSync(sceneDir).filter(file => file.endsWith('.coverage.json')).sort()) {
    const edit = readCoverageEdit(join(sceneDir, name));
    if (!edit) continue;
    for (const shot of edit.shots) found.set(shot.file, { edit, shot });
  }
  return found;
}

/**
 * A shot's place on an NLE timeline: each piece as its own clip from its
 * take's master (muted when the shot is cut, since its sound plays apart), and
 * the shot's sound as a connected clip when the shot is cut. A shot that stays
 * whole is one clip with its own sound. `startSec` is where the shot starts.
 */
export function coverageTimelineEntries(
  edit: CoverageEdit,
  shot: CoverageShot,
  baseDir: string,
  startSec: number,
  label: string,
): { segments: TimelineSegment[]; audio: TimelineAudioClip[] } {
  const segments: TimelineSegment[] = [];
  let at = startSec;
  const cut = shot.pieces.length > 1 || shot.pieces[0]?.take !== shot.audio.take;
  for (const piece of shot.pieces) {
    const take = takeOf(edit, piece.take)!;
    const durSec = piece.frames / edit.fps;
    segments.push({
      path: coverageMasterPath(baseDir, take.master),
      label: `${label} take ${piece.take}`,
      durSec,
      startSec: at,
      sourceInSec: piece.from / take.fps,
      mediaDurSec: take.frames / take.fps,
      ...(cut ? { muted: true } : {}),
    });
    at += durSec;
  }
  const sound = takeOf(edit, shot.audio.take);
  const audio: TimelineAudioClip[] = cut && sound?.hasAudio
    ? [{
      path: coverageMasterPath(baseDir, sound.master),
      label: `${label} sound (take ${sound.take})`,
      startSec,
      audioDur: shot.frames / edit.fps,
      sourceInSec: shot.audio.from / sound.fps,
      mediaDurSec: sound.frames / sound.fps,
      lane: -4,
      role: 'dialogue.dialogue',
    }]
    : [];
  return { segments, audio };
}

/** The intercut shot's metadata a clip sidecar carries: its takes and where they came from. */
export function coverageClipMetadata(edit: CoverageEdit, index: number): Record<string, unknown> {
  const shot = edit.shots[index];
  return {
    coverage: {
      unitId: edit.unitId,
      takes: [...new Set(shot.pieces.map(piece => piece.take))],
      pieces: shot.pieces.length,
      sound: `take ${shot.audio.take}`,
      masters: [...new Set(shot.pieces.map(piece => takeOf(edit, piece.take)!.master))].map(master => basename(master)),
    },
  };
}
