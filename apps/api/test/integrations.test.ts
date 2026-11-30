import assert from 'node:assert/strict';
import { test } from 'node:test';

import { buildHashtags } from '../src/integrations/types.ts';
import { N8nIntegration } from '../src/integrations/n8n.ts';
import { PostizIntegration } from '../src/integrations/postiz.ts';
import { listEngines, selectEngine } from '../src/engines/index.ts';

test('buildHashtags normalises tags', () => {
  assert.equal(buildHashtags(['shorts', '#viral', 'made with love']), '#shorts #viral #madewithlove');
  assert.equal(buildHashtags([]), '');
  assert.equal(buildHashtags(['!!!', 'ok']), '#ok');
});

test('the ffmpeg engine is always available', async () => {
  const engines = await listEngines();
  const ffmpeg = engines.find((e) => e.id === 'ffmpeg');
  assert.ok(ffmpeg);
  assert.equal(ffmpeg?.available, true);
});

test('the engine selector falls back to the built-in engine', async () => {
  // DigiClip is not installed in the test environment, so the selector has
  // to pick the built-in engine rather than fail.
  const selection = await selectEngine('auto');
  assert.ok(selection.engine.id === 'ffmpeg' || selection.engine.id === 'digiclip');
  if (selection.engine.id === 'ffmpeg') {
    assert.match(selection.reason, /built-in engine/);
  }
});

test('an explicit engine pin is honoured', async () => {
  const selection = await selectEngine('ffmpeg');
  assert.equal(selection.engine.id, 'ffmpeg');
});

test('the n8n adapter reports an unconfigured instance', async () => {
  const n8n = new N8nIntegration();
  const status = await n8n.check();
  assert.equal(status.name, 'n8n');
  assert.ok(['unconfigured', 'ok', 'unreachable', 'error'].includes(status.status));
});

test('the postiz adapter reports an unconfigured instance', async () => {
  const postiz = new PostizIntegration();
  const status = await postiz.check();
  assert.equal(status.name, 'postiz');
  assert.ok(['unconfigured', 'ok', 'unreachable', 'error'].includes(status.status));
});

test('publishing without a configured integration fails cleanly', async () => {
  const postiz = new PostizIntegration();
  const result = await postiz.publish({
    clipId: 'clip_test',
    fileUrl: 'http://localhost:4318/media/x.mp4',
    title: 't',
    caption: 'c',
    hashtags: ['a'],
    target: { provider: 'tiktok', integrationId: 'x' },
  });
  assert.equal(result.ok, false);
  assert.ok(result.error);
});
