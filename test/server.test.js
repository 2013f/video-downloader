'use strict';

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');

process.env.RATE_LIMIT_MAX = '2';
process.env.RATE_LIMIT_WINDOW_MS = '60000';
const { app, validateUrl, isPublicIp, cleanupTemporaryFiles } = require('../server');
let server;
let origin;

before(async () => {
  server = app.listen(0, '127.0.0.1');
  await new Promise((resolve) => server.once('listening', resolve));
  origin = `http://127.0.0.1:${server.address().port}`;
});

after(async () => {
  await new Promise((resolve) => server.close(resolve));
});

test('health endpoint reports service status', async () => {
  const response = await fetch(`${origin}/api/health`);
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { status: 'ok', service: 'video-download-site' });
});

test('public address classification rejects private and reserved IPs', () => {
  assert.equal(isPublicIp('127.0.0.1'), false);
  assert.equal(isPublicIp('10.0.0.1'), false);
  assert.equal(isPublicIp('169.254.169.254'), false);
  assert.equal(isPublicIp('::1'), false);
  assert.equal(isPublicIp('8.8.8.8'), true);
  assert.equal(isPublicIp('2606:4700:4700::1111'), true);
});

test('URL validation rejects local hosts, credentials, and unsupported schemes', async () => {
  assert.equal((await validateUrl('http://127.0.0.1/')).ok, false);
  assert.equal((await validateUrl('http://localhost/')).ok, false);
  assert.equal((await validateUrl('https://user:pass@example.com/video')).ok, false);
  assert.equal((await validateUrl('file:///etc/passwd')).ok, false);
  assert.equal((await validateUrl('not a url')).ok, false);
});

test('temporary cleanup removes expired scratch files only', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'video-downloader-test-'));
  const expired = path.join(root, 'expired.tmp');
  const fresh = path.join(root, 'fresh.tmp');
  try {
    await fs.writeFile(expired, 'old');
    await fs.writeFile(fresh, 'new');
    const oldTime = new Date(Date.now() - 2 * 86_400_000);
    await fs.utimes(expired, oldTime, oldTime);
    await cleanupTemporaryFiles(Date.now(), [root]);
    await assert.rejects(fs.access(expired));
    assert.equal(await fs.readFile(fresh, 'utf8'), 'new');
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test('metadata endpoint applies a per-client rate limit', async () => {
  const first = await fetch(`${origin}/api/info`);
  const second = await fetch(`${origin}/api/info`);
  const third = await fetch(`${origin}/api/info`);
  assert.equal(first.status, 400);
  assert.equal(second.status, 400);
  assert.equal(third.status, 429);
});
