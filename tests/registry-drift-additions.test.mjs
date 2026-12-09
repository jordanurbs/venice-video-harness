// Lanes added from the 2026-10-06 drift triage (see the "Drift triage
// additions" block in packages/core/src/venice/models.ts). Pins the decisions
// a later bulk sync could undo: privacy modes, what tier variants did NOT
// inherit, and what was deliberately left out.

import test from 'node:test';
import assert from 'node:assert/strict';

import { getVideoModel, isFacesOffModel } from '../packages/core/dist/venice/models.js';
import {
  MODELS_LIP_SYNC_VIA_REFERENCE_AUDIO,
  MODELS_SUPPORTING_REFERENCE_IMAGES,
  MODELS_USING_IMAGE_TAGS,
} from '../packages/core/dist/series/types.js';

test('private-mode twins are registered as private', () => {
  for (const id of [
    'grok-imagine-text-to-video-private', 'grok-imagine-image-to-video-private',
    'grok-imagine-reference-to-video-private', 'grok-imagine-video-to-video-private',
    'grok-imagine-1-5-text-to-video-private', 'grok-imagine-1-5-image-to-video-private',
    'grok-imagine-1-5-reference-to-video-private',
    'seedance-2-5-us-text-to-video-private', 'seedance-2-5-us-image-to-video-private',
    'seedance-2-5-us-reference-to-video-private',
  ]) assert.equal(getVideoModel(id)?.privacy, 'private', id);
});

test('new -basic twins are faces-off and keep the face-capable base request shape', () => {
  for (const [id, base] of [
    ['seedance-2-5-reference-to-video-basic', 'seedance-2-5-reference-to-video'],
    ['seedance-2-0-fast-reference-to-video-basic', 'seedance-2-0-fast-reference-to-video'],
  ]) {
    const twin = getVideoModel(id), face = getVideoModel(base);
    assert.equal(twin?.facesOff, true, id);
    assert.equal(isFacesOffModel(id), true, id);
    for (const k of ['supportsReferenceImages', 'supportsElements', 'supportsEndImage', 'audioInput', 'supportsReferenceAudio']) {
      assert.equal(twin[k], face[k], `${id}.${k}`);
    }
    assert.ok(MODELS_USING_IMAGE_TAGS.has(id) === MODELS_USING_IMAGE_TAGS.has(base), `${id} pure-reference mode`);
  }
});

test('tier variants inherit the request shape but not lane-probed flags', () => {
  const pro = getVideoModel('wan-3-0-pro-reference-to-video');
  assert.equal(pro?.supportsReferenceImages, true);
  assert.ok(MODELS_SUPPORTING_REFERENCE_IMAGES.has('wan-3-0-pro-reference-to-video'));
  assert.notEqual(pro.lipSyncViaReferenceAudio, true, 'reference-audio lip-sync was probed on base R2V only');
  assert.ok(!MODELS_LIP_SYNC_VIA_REFERENCE_AUDIO.has('wan-3-0-pro-reference-to-video'));
  for (const id of ['wan-3-0-pro-text-to-video', 'wan-3-0-prime-pro-reference-to-video']) {
    assert.ok(!getVideoModel(id).durations.includes('2s'), `${id}: 2s held back like base Wan 3.0`);
  }
});

test('catalog sync 2026-12-09 registers the new families and the unlisted Seedance twins', () => {
  for (const id of [
    'happywan-reference-to-video', 'happywan-prime-text-to-video',
    'kling-v4-reference-to-video', 'kling-v4-flash-text-to-video',
    'flux-3-max-text-to-video', 'minimax-h3-hyper-reference-to-video',
    'minimax-h3-chili-text-to-video', 'seedance-2-5-flash-reference-to-video',
    'seedance-2-0-mini-reference-to-video', 'topaz-video-starlight',
    'gemini-omni-flash-1-1-reference-to-video', 'gemini-omni-flash-reference-to-video',
  ]) assert.ok(getVideoModel(id), id);

  assert.equal(getVideoModel('flux-3-max-text-to-video').privacy, 'private');
  assert.equal(getVideoModel('minimax-h3-max-recast').privacy, 'private');
  const flashBasic = getVideoModel('seedance-2-5-flash-reference-to-video-basic');
  const flashFace = getVideoModel('seedance-2-5-flash-reference-to-video');
  assert.equal(flashBasic.facesOff, true);
  assert.equal(isFacesOffModel(flashBasic.id), true);
  assert.notEqual(flashFace.facesOff, true);
  assert.equal(flashFace.supportsReferenceImages, true);
  assert.equal(flashFace.supportsReferenceAudio, true);
  assert.equal(flashFace.resolutions.includes('4k'), false, 'Flash tops out at 720p');
  assert.equal(getVideoModel('seedance-2-5-text-to-video').resolutions.includes('4k'), true);
  assert.equal(getVideoModel('seedance-2-5-enhanced-reference-to-video').resolutions.includes('4k'), true);
  assert.equal(getVideoModel('seedance-2-5-us-text-to-video-private').resolutions.includes('4k'), false, 'US quote rejects 4k');
  assert.notEqual(getVideoModel('kling-v4-reference-to-video').lipSyncViaReferenceAudio, true);
  assert.equal(getVideoModel('happywan-image-to-video').supportsEndImage, true);
  assert.equal(getVideoModel('kling-v4-reference-to-video').supportsEndImage, false, 'optional start frame, not a pure-reference lane');
  assert.equal(getVideoModel('seedance-2-5-edit-video').videoInput, false, 'edit quotes reference_video_total_duration, not video_url');
  assert.equal(getVideoModel('happywan-video-to-video').videoInput, true);
  assert.ok(getVideoModel('happywan-text-to-video').durations.includes('2s'));
  assert.ok(getVideoModel('happywan-text-to-video').durations.includes('45s'));
  assert.ok(MODELS_USING_IMAGE_TAGS.has('minimax-h3-hyper-reference-to-video'));
  assert.ok(MODELS_USING_IMAGE_TAGS.has('seedance-2-5-flash-reference-to-video'));
  assert.equal(MODELS_USING_IMAGE_TAGS.has('kling-v4-reference-to-video'), false);
});

test('Seedance 1.5 Pro is not in the live catalog, so it stays unregistered', () => {
  assert.equal(getVideoModel('seedance-1-5-pro-text-to-video-basic'), undefined);
  assert.equal(isFacesOffModel('seedance-1-5-pro-text-to-video-basic'), true);
});
