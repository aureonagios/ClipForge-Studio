import assert from 'node:assert/strict';
import { test } from 'node:test';
import http from 'node:http';
import type { AddressInfo } from 'node:net';

/**
 * The n8n payload has to carry the fields the shipped workflows branch on.
 *
 * `integrations/n8n/workflows/clipforge-publish.json` routes on
 * `clip.kind` (short → Postiz, long → the team channel) and reads the
 * provider from `clip.target.provider`. If the adapter stops sending those,
 * every clip silently takes the wrong branch.
 *
 * The config is read from the environment when the module is imported, so
 * the environment has to be set up before the import happens.
 */

interface Captured {
  url: string;
  body: Record<string, unknown>;
}

async function withServer(
  run: (url: string, captured: Captured[]) => Promise<void>,
): Promise<void> {
  const captured: Captured[] = [];
  const server = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => (raw += c));
    req.on('end', () => {
      captured.push({ url: req.url ?? '', body: JSON.parse(raw || '{}') });
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ executionId: 'exec_test' }));
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const { port } = server.address() as AddressInfo;
  try {
    await run(`http://127.0.0.1:${port}`, captured);
  } finally {
    await new Promise<void>((r) => server.close(() => r()));
  }
}

test('the n8n webhook payload carries the fields the workflows branch on', async () => {
  await withServer(async (base, captured) => {
    process.env.N8N_URL = base;
    process.env.N8N_API_KEY = 'test-key';
    process.env.N8N_WEBHOOK_URL = `${base}/webhook/clipforge-clip-ready`;

    const { N8nIntegration } = await import('../src/integrations/n8n.ts');
    const n8n = new N8nIntegration();

    const result = await n8n.publish({
      clipId: 'clip_1',
      fileUrl: 'http://localhost:4318/media/clip_1.mp4',
      title: 'A title',
      caption: 'A caption',
      hashtags: ['#shorts'],
      target: { provider: 'tiktok', integrationId: 'ig_1' },
      kind: 'short',
    });

    assert.equal(result.ok, true, result.error);
    assert.equal(result.remoteId, 'exec_test');
    assert.equal(captured.length, 1);

    const body = captured[0].body as {
      event: string;
      clip: Record<string, unknown>;
      target: Record<string, unknown>;
    };
    assert.equal(body.event, 'clipforge.clip.ready');
    assert.equal(body.clip.kind, 'short');
    assert.equal(body.clip.title, 'A title');
    assert.equal(body.clip.fileUrl, 'http://localhost:4318/media/clip_1.mp4');
    // Both spellings of the target are sent, so either expression resolves.
    assert.equal((body.clip.target as Record<string, unknown>).provider, 'tiktok');
    assert.equal(body.target.provider, 'tiktok');

    // A clip without a kind still gets a payload — `kind` is simply null,
    // so the workflow's condition is false and the long-cut branch runs.
    const withoutKind = await n8n.publish({
      clipId: 'clip_2',
      fileUrl: 'http://localhost:4318/media/clip_2.mp4',
      title: 't',
      caption: 'c',
      hashtags: [],
      target: { provider: 'youtube', integrationId: 'yt_1' },
    });
    assert.equal(withoutKind.ok, true, withoutKind.error);
    assert.equal(captured.length, 2);
    const second = captured[1].body as { clip: Record<string, unknown> };
    assert.equal(second.clip.kind, null);
  });
});
