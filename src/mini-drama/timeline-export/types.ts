// ---------------------------------------------------------------------------
// Format-neutral types shared by every timeline exporter.
//
// The three supported formats (FCPXML 1.10, Resolve-tuned FCPXML, Final
// Cut Pro 7 xmeml v5 for Premiere) all consume the same input shape — an
// ordered list of video segments and a flat list of audio clips, each
// tagged with a lane and a role. The exporter functions translate this
// neutral form into format-specific XML.
//
// Back-compat: `Fcpxml*` type aliases below mirror the previous names that
// lived in `src/mini-drama/fcpxml-export.ts`.
// ---------------------------------------------------------------------------

/** One video clip placed on the primary storyline. */
export interface TimelineSegment {
  /** Path to the video file (mp4). */
  path: string;
  /** Display label. */
  label: string;
  /** Duration in seconds. */
  durSec: number;
  /** Timeline start in seconds. */
  startSec: number;
  /** Where the clip starts in its file, in seconds (default 0): a coverage piece starts inside its take's master. */
  sourceInSec?: number;
  /** The whole file's length, when the clip uses only part of it (default `durSec`). */
  mediaDurSec?: number;
  /** Silence the clip's own sound: its shot's sound plays as a connected clip (a cut coverage shot). */
  muted?: boolean;
}

/** One connected audio clip on a non-primary lane. */
export interface TimelineAudioClip {
  /** Path to the audio file (mp3/wav/m4a), or a video whose sound is used. */
  path: string;
  /** Display label. */
  label: string;
  /** Timeline start in seconds. */
  startSec: number;
  /** Duration in seconds. */
  audioDur: number;
  /** Where the clip starts in its file, in seconds (default 0). */
  sourceInSec?: number;
  /** The whole file's length, when the clip uses only part of it (default `audioDur`). */
  mediaDurSec?: number;
  /** Lane number — always negative (connected below primary in FCPXML). -4 carries a cut coverage shot's own sound. */
  lane: -1 | -2 | -3 | -4;
  /** FCP X role. Premiere/Resolve exporters map this to their track-name conventions. */
  role: 'dialogue.dialogue' | 'effects.effects' | 'music.music';
}

/**
 * Format-neutral export options. Every exporter accepts the same shape
 * so the CLI command can dispatch via a `--format` flag without inventing
 * per-format option types.
 */
export interface TimelineExportOptions {
  outputPath: string;
  /** Video segments in spine order. Caller is responsible for ordering. */
  segments: TimelineSegment[];
  /** Connected audio clips. Order within a lane doesn't matter. */
  audio: TimelineAudioClip[];
  /** Total sequence duration. Defaults to the cumulative segment duration. */
  totalDurationSec?: number;
  /** Frames per second. Defaults to 24. */
  fps?: number;
  /** Sequence width in pixels. Defaults to 1920. */
  width?: number;
  /** Sequence height in pixels. Defaults to 1080. */
  height?: number;
  /** Library / event name. Defaults to "Episode". */
  eventName?: string;
  /** Project / sequence name. Defaults to `<eventName> — fine-tune`. */
  projectName?: string;
  /**
   * Emit media `src` paths RELATIVE to the output document's directory
   * (portable — the timeline resolves media on any machine as long as the
   * XML travels with its media in the same relative layout). When false/unset,
   * absolute `file://` paths are written (break on a machine move). Default
   * is set by the CLI to relative.
   */
  relativePaths?: boolean;
}

// ---- Back-compat aliases (FCPXML-specific names) --------------------------
// Old callers imported these names from src/mini-drama/fcpxml-export.ts.
// Keep the aliases here so the re-export module is a literal two-line file.

/** @deprecated Use TimelineSegment. */
export type FcpxmlSegment = TimelineSegment;
/** @deprecated Use TimelineAudioClip. */
export type FcpxmlAudioClip = TimelineAudioClip;
/** @deprecated Use TimelineExportOptions. */
export type FcpxmlExportOptions = TimelineExportOptions;
