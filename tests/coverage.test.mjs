// Coverage takes (rule 68): a long montage unit and the hook render two or
// three takes, the extra ones the same shots from other camera positions, and
// the edit intercuts them.
//
//   - Planning: which units get takes, and how many; the approval covers them.
//   - Prompts: a coverage take keeps the shots, windows, references and sound,
//     and moves only the camera.
//   - The edit: each shot opens on the scripted take and cuts to another angle
//     on a rhythm; a shot where someone speaks on camera stays whole.
//   - The review: a join that fails takes another take, or loses its cut; an
//     unreadable reply is unchecked, never a pass.
//   - Rendering, the timeline, the pipeline end to end, a re-run that keeps
//     finished takes, the draft-upgrade rebase, and `venice-video intercut`.
//
// Scripted clients, no network calls. Needs ffmpeg.

import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, mkdirSync, readFileSync, readdirSync, unlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

process.env.VENICE_VIDEO_CONFIG_DIR = mkdtempSync(join(tmpdir(), 'coverage-config-'));

import { buildGenerationPlan } from '../dist/mini-drama/generation-planner.js';
import { buildMontagePrompt } from '../dist/mini-drama/prompt-builder.js';
import { archiveRetakeUnits, generateEpisodeVideos } from '../dist/mini-drama/video-generator.js';
import { planQueueOutputs } from '../dist/mini-drama/in-flight.js';
import { describePackagingChanges, hashPackagingInputs, packagingInputs } from '../dist/mini-drama/generation-plan-approval.js';
import {
  coverageCameraFor, coverageCutCount, coverageJoinVerdict, coverageMasterFile, coverageTakeJoins, coverageTimelineEntries,
  planCoverageEdit, rebaseCoverageEdit, renderCoverageClips, reviewCoverageEdit,
} from '../dist/mini-drama/coverage.js';
import { exportDavinciFcpxml } from '../dist/mini-drama/timeline-export/davinci-fcpxml.js';

const cli = join(new URL('..', import.meta.url).pathname, 'dist', 'mini-drama', 'cli.js');
const ffmpeg = (...args) => execFileSync('ffmpeg', ['-v', 'error', '-y', ...args]);

function shot(n, fields = {}) {
  return { shotNumber: n, type: 'action', duration: '5s', videoModel: 'action', description: `beat ${n}`, characters: [], dialogue: null, sfx: null, cameraMovement: 'static', transition: 'CUT', ...fields };
}

const series = (dir, videoDefaults = {}) => ({
  name: 'C', slug: 'c', concept: 'c', genre: 'drama', setting: 's',
  aesthetic: { style: 'Cinematic', palette: 'warm', lighting: 'natural', lensCharacteristics: 'shallow', filmStock: 'digital' },
  storyboardAspectRatio: '16:9',
  characters: [], locations: [], episodes: [],
  videoDefaults: {
    actionModel: 'seedance-2-0-image-to-video',
    atmosphereModel: 'seedance-2-0-image-to-video',
    imageDefaults: { generationModel: 'nano-banana-2', editModel: 'nano-banana-2-edit' },
    montageMode: true,
    ...videoDefaults,
  },
  outputDir: dir, createdAt: '', updatedAt: '',
});

async function quietly(fn) {
  const real = globalThis.setTimeout;
  const { log, warn } = console;
  const lines = [];
  globalThis.setTimeout = (cb, _ms, ...args) => real(cb, 0, ...args);
  console.log = (...args) => { lines.push(args.join(' ')); };
  console.warn = (...args) => { lines.push(args.join(' ')); };
  try {
    return { result: await fn(), lines };
  } finally {
    globalThis.setTimeout = real;
    console.log = log;
    console.warn = warn;
  }
}

/** A master of solid colours, `seconds` each, at 24 fps, with a tone under it. */
function master(path, colours, seconds = 4) {
  ffmpeg(
    ...colours.flatMap(c => ['-f', 'lavfi', '-i', `color=c=${c}:s=64x36:r=24:d=${seconds}`]),
    '-f', 'lavfi', '-i', `sine=frequency=440:duration=${colours.length * seconds}`,
    '-filter_complex', `${colours.map((_, i) => `[${i}:v]`).join('')}concat=n=${colours.length}:v=1:a=0,format=yuv420p[v]`,
    '-map', '[v]', '-map', `${colours.length}:a`, '-c:v', 'libx264', '-c:a', 'aac', path,
  );
  return path;
}

const PALETTE = { red: [255, 0, 0], lime: [0, 255, 0], blue: [0, 0, 255], white: [255, 255, 255], yellow: [255, 255, 0], magenta: [255, 0, 255] };

/** The palette colour nearest to a clip's frame at `at` seconds. */
function colourAt(path, at) {
  const [r, g, b] = spawnSync('ffmpeg', ['-v', 'error', '-ss', String(at), '-i', path, '-frames:v', '1', '-vf', 'scale=1:1', '-pix_fmt', 'rgb24', '-f', 'rawvideo', '-'], { maxBuffer: 1 << 20 }).stdout;
  const distance = ([x, y, z]) => (x - r) ** 2 + (y - g) ** 2 + (z - b) ** 2;
  return Object.entries(PALETTE).sort(([, p], [, q]) => distance(p) - distance(q))[0][0];
}

function probe(path) {
  const r = spawnSync('ffprobe', ['-v', 'error', '-show_entries', 'stream=codec_type,nb_frames:format=duration', '-of', 'json', path], { encoding: 'utf-8' });
  const parsed = JSON.parse(r.stdout);
  const video = parsed.streams.find(s => s.codec_type === 'video');
  return { frames: Number(video?.nb_frames), seconds: Number(parsed.format.duration), audio: parsed.streams.some(s => s.codec_type === 'audio') };
}

const take = (n, windows, master = `m${n}.mp4`) => ({
  take: n, angle: ['scripted', 'closer', 'wider'][n - 1], master, fps: 24, frames: windows[windows.length - 1][1], width: 64, height: 36, hasAudio: true, shots: windows,
});

// ---- Planning ------------------------------------------------------------------

test('a long montage unit gets two takes and the hook three at any length; short units, SEQUENCE and simple-prompt models get none', () => {
  const dir = mkdtempSync(join(tmpdir(), 'coverage-plan-'));
  const shots = [
    shot(1, { location: 'a', duration: '6s' }),
    shot(2, { location: 'b', duration: '6s' }), shot(3, { location: 'b', duration: '6s' }),
    shot(4, { location: 'c', duration: '4s' }), shot(5, { location: 'c', duration: '4s' }),
  ];
  const takesOf = (videoDefaults) => buildGenerationPlan({ episode: 1, shots }, series(dir, videoDefaults)).units
    .map(unit => [unit.shotNumbers.join(','), unit.coverageTakes ?? 1, Boolean(unit.coverageHook)]);

  assert.deepEqual(takesOf({}), [['1', 3, true], ['2,3', 2, false], ['4,5', 1, false]]);
  const plan = buildGenerationPlan({ episode: 1, shots }, series(dir));
  assert.ok(plan.units[0].decisionReasons.some(r => r === 'coverage: 3 takes (as scripted, closer, wider), intercut after the render; the hook, cut faster (rule 68)'), plan.units[0].decisionReasons.join('\n'));
  assert.ok(plan.units[1].decisionReasons.some(r => /^coverage: 2 takes \(as scripted, closer\)/.test(r)));

  assert.deepEqual(takesOf({ coverageMinSec: 8 }), [['1', 3, true], ['2,3', 2, false], ['4,5', 2, false]]);
  assert.deepEqual(takesOf({ coverageTakes: 3, coverageHookTakes: 1 }), [['1', 1, false], ['2,3', 3, false], ['4,5', 1, false]]);
  assert.deepEqual(takesOf({ coverageTakes: 7 }), [['1', 3, true], ['2,3', 3, false], ['4,5', 1, false]], 'at most three takes');
  assert.deepEqual(takesOf({ coverageTakes: 1, coverageHookTakes: 1 }).map(u => u[1]), [1, 1, 1]);
  assert.deepEqual(takesOf({ montageGrammar: 'sequence' }).map(u => u[1]), [1, 1, 1]);
  assert.deepEqual(takesOf({ montageModel: 'minimax-h3-max-reference-to-video' }).map(u => u[1]), [1, 1, 1]);
});

test('an approved plan covers the takes: a change of coverage, or a plan made before it, no longer applies', () => {
  const dir = mkdtempSync(join(tmpdir(), 'coverage-approval-'));
  const script = { episode: 1, shots: [shot(1, { location: 'a', duration: '12s' })] };
  const inputs = packagingInputs(script, series(dir));
  assert.deepEqual(inputs.settings.coverage, { takes: 2, hookTakes: 3, minSec: 10 });

  const off = packagingInputs(script, series(dir, { coverageTakes: 1, coverageHookTakes: 1 }));
  assert.equal(off.settings.coverage, undefined, 'coverage off leaves no trace');
  assert.notEqual(hashPackagingInputs(inputs), hashPackagingInputs(off));
  assert.ok(describePackagingChanges(inputs, off).some(c => c.startsWith('coverage takes: 2 takes for units of 10 s or more, 3 for the hook → one take a unit')), describePackagingChanges(inputs, off).join('\n'));

  // A plan approved before coverage existed: stale by default, and applies again under --no-coverage.
  const before = structuredClone(inputs);
  delete before.settings.coverage;
  assert.ok(describePackagingChanges(before, inputs).some(c => c.startsWith('coverage takes: one take a unit → 2 takes')));
  assert.equal(hashPackagingInputs(before), hashPackagingInputs(off));

  assert.equal(packagingInputs(script, series(dir, { montageGrammar: 'sequence' })).settings.coverage, undefined);
  assert.equal(packagingInputs(script, series(dir, { montageModel: 'minimax-h3-max-reference-to-video' })).settings.coverage, undefined);
});

// ---- Prompts ---------------------------------------------------------------------

test('a coverage take keeps the shots, windows and sound, drops the scripted camera and angle line, and takes a shot\'s own angle', () => {
  const dir = mkdtempSync(join(tmpdir(), 'coverage-prompt-'));
  const shots = [
    shot(1, { location: 'a', duration: '6s', plateView: 'north', sfx: 'gravel underfoot' }),
    shot(2, { location: 'a', duration: '6s', plateView: 'east', type: 'reaction', coverageAngles: ['low on her trainers as she lands.', 'from the roof of the kiosk'] }),
  ];
  const s = series(dir);
  const unit = buildGenerationPlan({ episode: 1, shots }, s).units[0];
  assert.equal(unit.coverageTakes, 3);
  const scripted = buildMontagePrompt(shots, unit, s).prompt;
  assert.equal(buildMontagePrompt(shots, unit, s, { coverageTake: 1 }).prompt, scripted, 'take 1 is the scripted prompt');
  assert.match(scripted, /locked-off static shot/);

  const closer = buildMontagePrompt(shots, unit, s, { coverageTake: 2 }).prompt;
  const wider = buildMontagePrompt(shots, unit, s, { coverageTake: 3 }).prompt;
  for (const prompt of [closer, wider]) {
    assert.ok(prompt.includes('Shot 1 | 0-6s |') && prompt.includes('Cut to Shot 2 | 6-12s |'), 'the same windows');
    assert.ok(prompt.includes('beat 1') && prompt.includes('beat 2') && prompt.includes('Sound: gravel underfoot.'), 'the same action and sound');
    assert.doesNotMatch(prompt, /New angle:/);
    assert.doesNotMatch(prompt, /locked-off static shot/);
  }
  assert.match(closer, /Coverage take 2 of 3, for an editor who cuts between the takes/);
  assert.match(closer, /Shot 1 \| 0-6s \| a: Closer coverage: a low close-up on the hands, feet or object that drive the action/);
  assert.match(closer, /Cut to Shot 2 \| 6-12s \| a: low on her trainers as she lands\. beat 2/);
  assert.match(wider, /Coverage take 3 of 3/);
  assert.match(wider, /Shot 1 \| 0-6s \| a: Wider coverage: a wide from the side/);
  assert.match(wider, /Cut to Shot 2 \| 6-12s \| a: from the roof of the kiosk\. beat 2/);

  assert.equal(coverageCameraFor(shot(9, { type: 'dialogue' }), 2), 'Closer coverage: a close-up on whoever speaks, at eye level, just off the lens');
  assert.equal(coverageCameraFor(shot(9), 1), '');
});

// ---- The edit --------------------------------------------------------------------

test('the edit opens each shot on the scripted take, cuts to another angle about every two seconds, and keeps a speaking shot whole', () => {
  const windows = [[0, 144], [144, 240]];
  const input = {
    unitId: 'u',
    shots: [{ id: '1', file: 'shot-001.mp4', speech: false }, { id: '2', file: 'shot-002.mp4', speech: true }],
    takes: [take(1, windows), take(2, [[0, 150], [150, 246]]), take(3, windows)],
    cutSec: 2,
  };
  const edit = planCoverageEdit(input);
  assert.deepEqual(edit.shots[0].pieces.map(p => [p.take, p.at, p.frames]), [[1, 0, 48], [2, 48, 48], [3, 96, 48]]);
  assert.equal(edit.shots[0].pieces[1].from, 50, 'take 2 is a little longer: the same moment sits at the same share of its window');
  assert.deepEqual(edit.shots[0].audio, { take: 1, from: 0 }, 'a cut shot plays the scripted take\'s sound');
  assert.deepEqual(edit.shots[1].pieces.map(p => p.take), [1], 'someone speaks on camera: one take, whole');
  assert.deepEqual(edit.shots[1].audio, { take: 1, from: 144 });
  assert.equal(coverageCutCount(edit), 3);
  assert.equal(coverageTakeJoins(edit), 3);

  const hook = planCoverageEdit({ ...input, hook: true });
  assert.deepEqual(hook.shots[0].pieces.map(p => p.take), [1, 2, 3, 2], 'the hook cuts every 1.5 s');
  for (const shotEdit of hook.shots) {
    shotEdit.pieces.slice(1).forEach((p, i) => assert.notEqual(p.take, shotEdit.pieces[i].take, 'every cut changes the take'));
    assert.equal(shotEdit.pieces.reduce((sum, p) => sum + p.frames, 0), shotEdit.frames, 'the pieces fill the shot');
  }

  const short = planCoverageEdit({ ...input, shots: [{ id: '1', file: 'a.mp4', speech: false }], takes: [take(1, [[0, 36]]), take(2, [[0, 36]])] });
  assert.equal(short.shots[0].pieces.length, 1, 'never a piece under a second: a 1.5 s shot stays whole');

  const shortTake = planCoverageEdit({ ...input, shots: [{ id: '1', file: 'a.mp4', speech: false }], takes: [take(1, [[0, 144]]), take(2, [[0, 20]]), take(3, [[0, 144]])] });
  assert.deepEqual(shortTake.shots[0].pieces.map(p => p.take), [1, 3, 1], 'a take too short to fill a piece is passed over');
});

test('the join verdict: someone missing or a different person is critical, a reversed direction or a jump moderate, light low', () => {
  const answers = (overrides = {}) => ({
    people: { answer: 'same', note: '' }, missing: { answer: 'none', note: '' }, props: { answer: 'n/a', note: '' },
    facing: { answer: 'same', note: '' }, action: { answer: 'continues', note: '' }, light: { answer: 'same', note: '' }, ...overrides,
  });
  assert.equal(coverageJoinVerdict(answers()).verdict, 'PASS');
  assert.deepEqual(coverageJoinVerdict(answers({ missing: { answer: 'missing', note: 'the robot is gone' } })), { verdict: 'FLAG-CRITICAL', issues: ['missing: the robot is gone'] });
  assert.equal(coverageJoinVerdict(answers({ facing: { answer: 'reversed', note: '' } })).verdict, 'FLAG-MODERATE');
  assert.equal(coverageJoinVerdict(answers({ action: { answer: 'breaks', note: '' } })).verdict, 'FLAG-MODERATE');
  assert.equal(coverageJoinVerdict(answers({ light: { answer: 'different', note: '' } })).verdict, 'FLAG-LOW');
  const unread = coverageJoinVerdict({ people: { answer: 'same' } });
  assert.equal(unread.errored, true);
  assert.equal(unread.verdict, 'FLAG-LOW');
});

test('the review repairs a failed join with another take, or removes the cut, checks the repair, and keeps an unread join as unchecked', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'coverage-review-'));
  for (const [n, colour] of [[1, 'red'], [2, 'lime'], [3, 'blue']]) master(join(dir, `m${n}.mp4`), [colour], 10);
  const one = [[0, 240]];
  const input = { unitId: 'u', shots: [{ id: '1', file: 'shot-001.mp4', speech: false }], cutSec: 2 };
  const pass = {
    people: { answer: 'same', note: '' }, missing: { answer: 'none', note: '' }, props: { answer: 'n/a', note: '' },
    facing: { answer: 'same', note: '' }, action: { answer: 'continues', note: '' }, light: { answer: 'same', note: '' },
  };
  const stub = (failInto) => {
    const calls = [];
    return {
      calls,
      async chatJson(options) {
        calls.push(options.userPrompt);
        assert.equal(options.images.length, 4, 'two frames either side of the cut');
        return options.userPrompt.includes(`to ${failInto} hold`) ? { ...pass, missing: { answer: 'missing', note: 'the robot' } } : pass;
      },
    };
  };

  // Three takes: the piece into take 3 at 4 s fails; take 1 fits there and passes.
  const three = planCoverageEdit({ ...input, takes: [take(1, one), take(2, one), take(3, one)] });
  assert.deepEqual(three.shots[0].pieces.map(p => p.take), [1, 2, 3, 2, 3]);
  const client = stub('shot 1 take 3 at 4.00s');
  const reviewed = await reviewCoverageEdit(three, { client, model: 'vision', baseDir: dir, framesDir: join(dir, 'frames') });
  assert.deepEqual(reviewed.shots[0].pieces.map(p => p.take), [1, 2, 1, 2, 3]);
  const failed = reviewed.qa.checks.find(c => c.verdict === 'FLAG-CRITICAL');
  assert.equal(failed.fix, 'take 3 → take 1');
  assert.ok(client.calls.some(prompt => prompt.includes('to shot 1 take 1 at 4.00s hold')), 'the repaired join is checked');
  assert.equal(reviewed.qa.ran, true);

  // Two takes: no other take fits, so the piece before holds on through it.
  const two = planCoverageEdit({ ...input, takes: [take(1, one), take(2, one)] });
  assert.deepEqual(two.shots[0].pieces.map(p => p.take), [1, 2, 1, 2, 1]);
  const merged = await reviewCoverageEdit(two, { client: stub('shot 1 take 2 at 2.00s'), model: 'vision', baseDir: dir, framesDir: join(dir, 'frames') });
  assert.deepEqual(merged.shots[0].pieces.map(p => [p.take, p.at, p.frames]), [[1, 0, 144], [2, 144, 48], [1, 192, 48]]);
  assert.equal(merged.qa.checks.find(c => c.verdict === 'FLAG-CRITICAL').fix, 'cut removed: the piece before holds on');

  assert.deepEqual(two.shots[0].pieces.map(p => p.take), [1, 2, 1, 2, 1], 'the review works on a copy');

  // A join that is also the script's cut to the next shot is judged as one.
  const twoShots = planCoverageEdit({
    unitId: 'u', cutSec: 4,
    shots: [{ id: '1', file: 'shot-001.mp4', speech: false }, { id: '2', file: 'shot-002.mp4', speech: false }],
    takes: [take(1, [[0, 96], [96, 240]]), take(2, [[0, 96], [96, 240]])],
  });
  assert.deepEqual(twoShots.shots.map(s => s.pieces.map(p => p.take)), [[1], [1, 2]]);
  const seen = stub('nothing');
  await reviewCoverageEdit({ ...twoShots, shots: [{ ...twoShots.shots[0], pieces: [{ ...twoShots.shots[0].pieces[0], take: 2, from: 0 }] }, twoShots.shots[1]] },
    { client: seen, model: 'vision', baseDir: dir, framesDir: join(dir, 'frames') });
  assert.ok(seen.calls.some(prompt => prompt.startsWith('This cut is also a change of shot') && prompt.endsWith('hold together as the next shot?')), seen.calls.join('\n'));
  assert.ok(seen.calls.some(prompt => !prompt.includes('change of shot') && prompt.endsWith('as two cameras on one moment?')));

  // A reply that does not answer is unchecked: the cut stays, and the edit says so.
  const unread = await reviewCoverageEdit(two, { client: { async chatJson() { return { people: 'yes' }; } }, model: 'vision', baseDir: dir, framesDir: join(dir, 'frames') });
  assert.deepEqual(unread.shots[0].pieces.map(p => p.take), [1, 2, 1, 2, 1]);
  assert.ok(unread.qa.checks.every(c => c.errored));
  assert.match(unread.qa.note, /4 join\(s\) could not be checked: unchecked, not passed/);
});

// ---- Rendering and the timeline -----------------------------------------------------

test('an intercut shot plays its pieces from each take under the scripted take\'s sound; the timeline lays the pieces out', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'coverage-render-'));
  for (const [n, colours] of [[1, ['red', 'white']], [2, ['lime', 'yellow']], [3, ['blue', 'magenta']]]) master(join(dir, `m${n}.mp4`), colours, 6);
  const windows = [[0, 144], [144, 288]];
  const edit = planCoverageEdit({
    unitId: 'u',
    shots: [{ id: '1', file: 'shot-001.mp4', speech: false }, { id: '2', file: 'shot-002.mp4', speech: true }],
    takes: [take(1, windows), take(2, windows), take(3, windows)],
    cutSec: 2,
  });
  const clips = renderCoverageClips(edit, { baseDir: dir, outputDir: join(dir, 'out'), archiveExisting: () => undefined });
  const cut = probe(clips[0]);
  assert.equal(cut.frames, 144);
  assert.ok(cut.audio && Math.abs(cut.seconds - 6) < 0.1, `six seconds with sound (${cut.seconds})`);
  assert.deepEqual([1, 3, 5].map(t => colourAt(clips[0], t)), ['red', 'lime', 'blue']);
  assert.deepEqual([1, 5].map(t => colourAt(clips[1], t)), ['white', 'white'], 'the speaking shot is whole on take 1');

  const cutShot = coverageTimelineEntries(edit, edit.shots[0], dir, 10, 'shot-001');
  assert.deepEqual(cutShot.segments.map(s => [s.path.split('/').pop(), s.startSec, s.sourceInSec, s.durSec, s.muted]), [
    ['m1.mp4', 10, 0, 2, true], ['m2.mp4', 12, 2, 2, true], ['m3.mp4', 14, 4, 2, true],
  ]);
  assert.deepEqual(cutShot.audio.map(a => [a.path.split('/').pop(), a.startSec, a.sourceInSec, a.audioDur, a.lane]), [['m1.mp4', 10, 0, 6, -4]]);
  const whole = coverageTimelineEntries(edit, edit.shots[1], dir, 16, 'shot-002');
  assert.deepEqual(whole.segments.map(s => [s.sourceInSec, s.durSec, s.muted]), [[6, 6, undefined]]);
  assert.deepEqual(whole.audio, [], 'a whole shot carries its own sound');

  const xml = readFileSync(await exportDavinciFcpxml({
    outputPath: join(dir, 'u.resolve.fcpxml'),
    segments: [...cutShot.segments, ...whole.segments].map((s, i) => ({ ...s, startSec: i * 2 })),
    audio: cutShot.audio.map(a => ({ ...a, startSec: 0 })),
  }), 'utf-8');
  assert.match(xml, /<asset-clip name="shot-001 take 2" ref="r\d+" offset="48\/24s" duration="48\/24s" start="48\/24s"/);
  assert.match(xml, /<adjust-volume amount="-96dB"\/>/);
  assert.match(xml, /lane="-4"/);
  assert.match(xml, /<asset id="r\d+" name="shot-001 take 1" start="0s" duration="288\/24s"/, 'each master is registered at its full length');
});

test('the draft-upgrade rebase keeps each piece\'s take and share of the shot when a take is cut again', () => {
  const edit = planCoverageEdit({
    unitId: 'u',
    shots: [{ id: '1', file: 'shot-001.mp4', speech: false }],
    takes: [take(1, [[0, 144]]), take(2, [[0, 144]])],
    cutSec: 2,
  });
  edit.takes[0].shots = [[0, 147]];
  edit.takes[1].shots = [[10, 154]];
  rebaseCoverageEdit(edit);
  assert.equal(edit.shots[0].frames, 147);
  assert.deepEqual(edit.shots[0].pieces.map(p => [p.take, p.at, p.frames, p.from]), [[1, 0, 49, 0], [2, 49, 49, 58], [1, 98, 49, 98]]);
});

// ---- The pipeline ------------------------------------------------------------------

/** Queues instantly; delivers each take's own master. */
function coverageClient(masters) {
  const queued = [];
  const takeOf = new Map();
  return {
    queued,
    async post(path, body) {
      if (path === '/api/v1/video/complete') return {};
      assert.equal(path, '/api/v1/video/queue', `unexpected POST ${path}`);
      const n = Number(/Coverage take (\d) of/.exec(body.prompt)?.[1] ?? 1);
      queued.push(n);
      takeOf.set(`q-${n}-${queued.length}`, n);
      return { queue_id: `q-${n}-${queued.length}`, model: body.model };
    },
    async postBinaryOrJson(_path, body) {
      return { contentType: 'video/mp4', value: masters[takeOf.get(body.queue_id)] };
    },
  };
}

test('generate-videos renders the hook\'s three takes together, cuts each into its folder and writes the intercut; a re-run keeps finished takes', async () => {
  const media = mkdtempSync(join(tmpdir(), 'coverage-media-'));
  const masters = Object.fromEntries([[1, ['red', 'white']], [2, ['lime', 'yellow']], [3, ['blue', 'magenta']]]
    .map(([n, colours]) => [n, readFileSync(master(join(media, `t${n}.mp4`), colours, 4))]));
  const dir = mkdtempSync(join(tmpdir(), 'coverage-run-'));
  const episodeDir = join(dir, 'episodes', 'episode-001');
  const sceneDir = join(episodeDir, 'scene-001');
  mkdirSync(sceneDir, { recursive: true });
  const shots = [shot(1, { location: 'market', duration: '4s' }), shot(2, { location: 'market', duration: '4s', continuity: { from: 'continuous' } })];
  const plan = () => buildGenerationPlan({ episode: 1, shots }, series(dir));
  const first = plan();
  assert.deepEqual(first.units.map(u => [u.unitType, u.coverageTakes]), [['montage', 3]]);
  const unit = first.units[0];

  const client = coverageClient(masters);
  const { result } = await quietly(() => generateEpisodeVideos(client, series(dir), shots, sceneDir, first));
  assert.deepEqual([...client.queued].sort(), [1, 2, 3], 'three takes, one queue each');
  for (const n of [1, 2, 3]) {
    assert.ok(existsSync(join(sceneDir, coverageMasterFile(unit.outputFile, n))), `take ${n}'s master`);
    assert.ok(['shot-001.mp4', 'shot-002.mp4', 'manifest.json'].every(f => existsSync(join(episodeDir, 'media-library', 'scene-01', `take-${n}`, f))), `take ${n} cut into its folder`);
  }
  const edit = JSON.parse(readFileSync(join(sceneDir, unit.outputFile.replace('.mp4', '.coverage.json')), 'utf-8'));
  assert.equal(edit.hook, true);
  assert.equal(edit.qa.ran, false, 'no vision model for this run');
  assert.ok(existsSync(join(sceneDir, unit.outputFile.replace('.mp4', '.coverage.cuts.json'))));
  // The hook cuts every 1.5 s: three pieces in each 4 s shot, one from each take.
  assert.deepEqual(edit.shots.map(s => s.pieces.map(p => p.take)), [[1, 2, 3], [1, 2, 3]]);
  assert.deepEqual([0.5, 2, 3.5].map(t => colourAt(join(sceneDir, 'shot-001.mp4'), t)), ['red', 'lime', 'blue']);
  assert.deepEqual([0.5, 2, 3.5].map(t => colourAt(join(sceneDir, 'shot-002.mp4'), t)), ['white', 'yellow', 'magenta']);
  assert.ok(existsSync(join(episodeDir, 'media-library', 'scene-01', 'shot-001.mp4')), 'the intercut is in the library too');
  assert.deepEqual(result.plan.units[0].segments.map(s => s.outputFile), ['shot-001.mp4', 'shot-002.mp4']);
  const sidecar = JSON.parse(readFileSync(join(sceneDir, 'shot-001.video.json'), 'utf-8'));
  assert.deepEqual(sidecar.metadata.coverage.takes, [1, 2, 3]);

  // Every take is this plan's to collect, and a re-take archives every take.
  const outputs = planQueueOutputs(sceneDir, first, shots);
  for (const n of [1, 2, 3]) assert.ok(outputs.has(join(sceneDir, coverageMasterFile(unit.outputFile, n))));

  // Nothing to do on the next run.
  const nothing = { async post(path) { throw new Error(`nothing may be queued (${path})`); } };
  const again = await quietly(() => generateEpisodeVideos(nothing, series(dir), shots, sceneDir, plan()));
  assert.ok(again.lines.some(line => /montage master and shot cuts exist, skipping/.test(line)), again.lines.join('\n'));

  // Interrupted after two takes: the clips and take 3 are gone. Only take 3 is queued again.
  for (const f of ['shot-001.mp4', 'shot-002.mp4', coverageMasterFile(unit.outputFile, 3)]) unlinkSync(join(sceneDir, f));
  const resume = coverageClient(masters);
  const resumed = await quietly(() => generateEpisodeVideos(resume, series(dir), shots, sceneDir, plan()));
  assert.deepEqual(resume.queued, [3], resumed.lines.join('\n'));
  assert.ok(resumed.lines.some(line => /Take 1: .* is on disk from this prompt; kept, nothing billed\./.test(line)));

  const archived = archiveRetakeUnits(sceneDir, shots, plan(), [0]).map(p => p.split('/').pop()).sort();
  assert.deepEqual(archived, [unit.outputFile, coverageMasterFile(unit.outputFile, 2), coverageMasterFile(unit.outputFile, 3), 'shot-001.mp4', 'shot-002.mp4'].sort());
});

test('venice-video intercut cuts takes rendered elsewhere at the detected cuts, and writes the edit, the shots, the whole cut and a timeline', () => {
  const dir = mkdtempSync(join(tmpdir(), 'coverage-cli-'));
  const a = master(join(dir, 'a.mp4'), ['red', 'white'], 4);
  const b = master(join(dir, 'b.mp4'), ['lime', 'yellow'], 4);
  const out = join(dir, 'out');
  const r = spawnSync(process.execPath, [cli, 'intercut', '--take', a, '--take', b, '--no-qa', '--speech', '2', '-o', out], {
    encoding: 'utf-8', env: { ...process.env, VENICE_API_KEY: '' },
  });
  assert.equal(r.status, 0, r.stderr + r.stdout);
  const edit = JSON.parse(readFileSync(join(out, 'coverage.json'), 'utf-8'));
  assert.deepEqual(edit.shots.map(s => s.pieces.map(p => p.take)), [[1, 2], [1]], 'two shots at the detected cut; the second speaks, so it stays whole');
  assert.deepEqual(edit.takes.map(t => t.shots), [[[0, 96], [96, 192]], [[0, 96], [96, 192]]]);
  assert.deepEqual(readdirSync(join(out, 'clips')).filter(f => f.endsWith('.mp4')).sort(), ['shot-001.mp4', 'shot-002.mp4']);
  assert.ok(Math.abs(probe(join(out, 'intercut.mp4')).seconds - 8) < 0.15);
  assert.deepEqual([1, 3, 6].map(t => colourAt(join(out, 'intercut.mp4'), t)), ['red', 'lime', 'white']);
  assert.match(readFileSync(join(out, 'intercut.resolve.fcpxml'), 'utf-8'), /shot-001 take 2/);
  assert.match(r.stdout, /Review: the joins are unchecked \(--no-qa\)\./);
});
