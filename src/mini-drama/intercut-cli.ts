// ---------------------------------------------------------------------------
// `venice-video intercut` (rule 68): coverage takes rendered outside the
// pipeline, intercut the way generate-videos intercuts its own.
//
// A production that renders its takes with its own scripts (one shot list, a
// take per camera position) hands them here: take 1 is the scripted
// take, the others film the same shots from other positions. Shot boundaries
// are the cuts named with --cuts, or the cuts detected in take 1; each other
// take is cut at the same boundaries, scaled to its length and snapped to its
// own cuts. Out comes the edit, its cut list, one clip per shot, the whole
// intercut, and a timeline with every piece on it for Resolve, FCP X or
// Premiere.
// ---------------------------------------------------------------------------

import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';
import type { Command } from 'commander';
import { DEFAULT_INTELLIGENCE_MODEL, resolveIntelligence } from 'venice-video-harness/core/venice/text-models.js';
import { DEFAULT_COVERAGE_CUT_SEC, MAX_COVERAGE_TAKES } from 'venice-video-harness/core/series/types.js';
import { getVeniceApiKey } from '../config.js';
import { VeniceClient } from '../venice/client.js';
import {
  coverageAngleOf,
  coverageCutCount,
  coverageCutList,
  coverageTakeJoins,
  coverageTimelineEntries,
  planCoverageEdit,
  probeMaster,
  renderCoverageClips,
  reviewCoverageEdit,
  writeCoverageEdit,
  type CoverageTake,
} from './coverage.js';
import { detectSceneCuts, snapBoundaries } from './montage.js';
import { exportTimeline, type TimelineExportFormat } from './timeline-export/index.js';
import type { TimelineAudioClip, TimelineSegment } from './timeline-export/types.js';

const TIMELINE_EXTENSIONS: Record<TimelineExportFormat, string> = {
  fcpxml: '.fcpxml',
  premiere: '.premiere.xml',
  davinci: '.resolve.fcpxml',
};

/** A comma list of numbers ("4.2,9.1"); null when any item is not one. */
function numberList(value: string | undefined): number[] | null {
  if (!value?.trim()) return [];
  const items = value.split(',').map(item => Number(item.trim()));
  return items.every(Number.isFinite) ? items : null;
}

/** Each take's shot windows in frames: take 1 at the planned (or detected) cuts, the others at the same cuts scaled and snapped. */
export function takeWindows(
  probes: Array<{ fps: number; frames: number }>,
  cuts: number[][],
  planned: number[],
): Array<Array<[number, number]>> {
  const [first] = probes;
  const firstSec = first.frames / first.fps;
  const scripted = snapBoundaries(planned, cuts[0], 0.8, 0.3, firstSec).map(b => b.at);
  return probes.map((probe, i) => {
    const seconds = probe.frames / probe.fps;
    const boundaries = i === 0
      ? scripted
      : snapBoundaries(scripted.map(at => (at * seconds) / firstSec), cuts[i], 0.8, 0.3, seconds).map(b => b.at);
    const edges = [0, ...boundaries.map(at => Math.round(at * probe.fps)), probe.frames];
    for (let j = 1; j < edges.length; j++) edges[j] = Math.min(probe.frames, Math.max(edges[j], edges[j - 1] + 1));
    return edges.slice(1).map((end, j) => [edges[j], end] as [number, number]);
  });
}

export function registerIntercutCommand(program: Command): void {
  program
    .command('intercut')
    .description('Intercut coverage takes rendered outside the pipeline: take 1 as scripted, the others the same shots from other angles (rule 68)')
    .requiredOption('-t, --take <file>', 'A take, in order: the scripted take first, then up to two coverage takes (repeat the flag)', (value: string, all: string[] = []) => [...all, value])
    .option('--cuts <seconds>', 'The shot boundaries in take 1, in seconds ("4.2,9.1"); default: the cuts detected in take 1')
    .option('--speech <shots>', 'Shots (1-based) where someone speaks on camera: each stays whole on one take, with its sound ("2,4")')
    .option('--hook', 'The opening: cut at three quarters of --cut-sec', false)
    .option('--cut-sec <seconds>', 'About how long a piece holds before the next angle', String(DEFAULT_COVERAGE_CUT_SEC))
    .option('--qa-model <model>', `Check every join between takes with this vision model (default: ${resolveIntelligence(DEFAULT_INTELLIGENCE_MODEL).visionModel}, when a Venice key is set)`)
    .option('--no-qa', 'Do not check the joins')
    .option('--format <format>', 'Timeline format: davinci, fcpxml or premiere', 'davinci')
    .option('-o, --out <dir>', 'Output folder (default: <take 1 folder>/<take 1 name>-intercut)')
    .action(async (opts: {
      take: string[]; cuts?: string; speech?: string; hook: boolean; cutSec: string;
      qaModel?: string; qa: boolean; format: string; out?: string;
    }) => {
      const files = opts.take.map(file => resolve(file));
      if (files.length < 2 || files.length > MAX_COVERAGE_TAKES) {
        console.error(`Give ${MAX_COVERAGE_TAKES === 3 ? 'two or three' : `2 to ${MAX_COVERAGE_TAKES}`} takes (--take, the scripted take first); got ${files.length}.`);
        process.exit(1);
      }
      const missing = files.filter(file => !existsSync(file));
      if (missing.length) {
        console.error(`Not on disk: ${missing.join(', ')}`);
        process.exit(1);
      }
      const format = opts.format as TimelineExportFormat;
      if (!(format in TIMELINE_EXTENSIONS)) {
        console.error(`--format must be davinci, fcpxml or premiere (got ${opts.format}).`);
        process.exit(1);
      }
      const cutSec = Number(opts.cutSec);
      if (!Number.isFinite(cutSec) || cutSec < 1) {
        console.error(`--cut-sec must be a number of seconds, at least 1 (got ${opts.cutSec}).`);
        process.exit(1);
      }
      const plannedCuts = numberList(opts.cuts);
      const speech = numberList(opts.speech);
      if (plannedCuts === null || speech === null) {
        console.error('--cuts and --speech take comma lists of numbers.');
        process.exit(1);
      }

      const probes = files.map(file => probeMaster(file));
      const broken = probes.findIndex(probe => !probe);
      if (broken >= 0) {
        console.error(`${files[broken]} has no video stream.`);
        process.exit(1);
      }
      const detected = files.map(file => detectSceneCuts(file));
      const firstSec = probes[0]!.frames / probes[0]!.fps;
      const planned = (opts.cuts ? plannedCuts : detected[0]).filter(at => at > 0.3 && at < firstSec - 0.3).sort((a, b) => a - b);
      const windows = takeWindows(probes.map(probe => probe!), detected, planned);
      const out = resolve(opts.out ?? join(dirname(files[0]), `${basename(files[0]).replace(/\.[^.]+$/, '')}-intercut`));
      mkdirSync(out, { recursive: true });

      const takes: CoverageTake[] = files.map((file, i) => ({
        take: i + 1,
        angle: coverageAngleOf(i + 1),
        master: file,
        ...probes[i]!,
        shots: windows[i],
      }));
      const shotCount = windows[0].length;
      console.log(`Intercut: ${files.length} takes, ${shotCount} shot(s) (${opts.cuts ? 'cuts as given' : `${planned.length} cut(s) detected in take 1`}).`);
      let edit = planCoverageEdit({
        unitId: basename(out),
        hook: opts.hook,
        shots: Array.from({ length: shotCount }, (_, i) => ({
          id: String(i + 1),
          file: `shot-${String(i + 1).padStart(3, '0')}.mp4`,
          speech: speech.includes(i + 1),
        })),
        takes,
        cutSec,
      });

      const qaModel = opts.qa === false ? undefined : opts.qaModel ?? (process.env.VENICE_API_KEY ? resolveIntelligence(DEFAULT_INTELLIGENCE_MODEL).visionModel : undefined);
      if (qaModel) {
        console.log(`Checking ${coverageTakeJoins(edit)} join(s) between takes with ${qaModel}...`);
        const client = new VeniceClient(await getVeniceApiKey());
        const framesDir = mkdtempSync(join(tmpdir(), 'intercut-frames-'));
        try {
          edit = await reviewCoverageEdit(edit, { client, model: qaModel, baseDir: out, framesDir });
        } finally {
          rmSync(framesDir, { recursive: true, force: true });
        }
        const repaired = edit.qa!.checks.filter(check => check.fix && !check.fix.startsWith('kept')).length;
        console.log(`  ${edit.qa!.checks.length} check(s), ${repaired} join(s) repaired${edit.qa!.note ? `; ${edit.qa!.note}` : ''}.`);
      } else {
        edit.qa = { ran: false, checks: [], note: opts.qa === false ? 'the joins are unchecked (--no-qa)' : 'the joins are unchecked: no Venice key (set VENICE_API_KEY, or pass --qa-model)' };
        console.log(`Review: ${edit.qa.note}.`);
      }

      writeCoverageEdit(join(out, 'coverage.json'), edit);
      writeFileSync(join(out, 'coverage.cuts.json'), `${JSON.stringify(coverageCutList(edit), null, 2)}\n`);
      const clips = renderCoverageClips(edit, { baseDir: out, outputDir: join(out, 'clips'), archiveExisting: () => undefined });

      const list = join(out, 'clips', 'concat.txt');
      writeFileSync(list, clips.map(clip => `file '${clip.replace(/'/g, "'\\''")}'`).join('\n') + '\n');
      const whole = join(out, 'intercut.mp4');
      const concat = spawnSync('ffmpeg', ['-y', '-v', 'error', '-f', 'concat', '-safe', '0', '-i', list, '-c', 'copy', whole], { encoding: 'utf-8' });
      if (concat.status !== 0) {
        console.error(`ffmpeg could not join the shots: ${concat.stderr?.slice(-400)}`);
        process.exit(1);
      }

      const segments: TimelineSegment[] = [];
      const audio: TimelineAudioClip[] = [];
      let at = 0;
      edit.shots.forEach((shot, i) => {
        const laid = coverageTimelineEntries(edit, shot, out, at, `shot-${String(i + 1).padStart(3, '0')}`);
        segments.push(...laid.segments);
        audio.push(...laid.audio);
        at += shot.frames / edit.fps;
      });
      const first = takes[0];
      const timeline = await exportTimeline(format, {
        outputPath: join(out, `intercut${TIMELINE_EXTENSIONS[format]}`),
        segments,
        audio,
        totalDurationSec: at,
        fps: Math.round(edit.fps),
        width: first.width || 1920,
        height: first.height || 1080,
        eventName: basename(out),
      });

      console.log(`  ${coverageCutCount(edit) + 1} piece(s) across ${shotCount} shot(s): ${whole}`);
      console.log(`  Timeline (${format}): ${timeline}`);
      console.log(`  Edit: ${join(out, 'coverage.json')}; cut list for qa-videos --cut-list: ${join(out, 'coverage.cuts.json')}`);
    });
}
