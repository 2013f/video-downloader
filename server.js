/**
 * Video downloader HTTP service.
 * User video data is streamed; the application does not store completed downloads.
 */
'use strict';

const path = require('node:path');
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const dns = require('node:dns');
const net = require('node:net');
const { randomUUID } = require('node:crypto');
const { promisify } = require('node:util');
const { spawn } = require('node:child_process');
const ipaddr = require('ipaddr.js');
const express = require('express');
const helmet = require('helmet');
const rateLimit = require('express-rate-limit');
const compression = require('compression');

const dnsLookup = promisify(dns.lookup);

function integerEnv(name, fallback, { min = 1, max = Number.MAX_SAFE_INTEGER } = {}) {
  const raw = process.env[name];
  if (raw === undefined || raw === '') return fallback;
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value < min || value > max) {
    throw new Error(`${name} must be an integer from ${min} to ${max}`);
  }
  return value;
}

const PORT = integerEnv('PORT', 3000, { max: 65535 });
const BASE_URL = process.env.BASE_URL || process.env.RENDER_EXTERNAL_URL || `http://localhost:${PORT}`;
const RATE_LIMIT_WINDOW_MS = integerEnv('RATE_LIMIT_WINDOW_MS', 60_000);
const RATE_LIMIT_MAX = integerEnv('RATE_LIMIT_MAX', 30);
const DOWNLOAD_RATE_LIMIT_MAX = integerEnv('DOWNLOAD_RATE_LIMIT_MAX', 10);
const MAX_DOWNLOAD_DURATION = integerEnv('MAX_DOWNLOAD_DURATION', 3600);
const MAX_CONCURRENT_DOWNLOADS = integerEnv('MAX_CONCURRENT_DOWNLOADS', 2, { max: 100 });
const MAX_CONCURRENT_INFO = integerEnv('MAX_CONCURRENT_INFO', 4, { max: 100 });
const TRUST_PROXY_HOPS = integerEnv('TRUST_PROXY_HOPS', 0, { min: 0, max: 5 });
const TEMP_FILE_TTL_MS = integerEnv('TEMP_FILE_TTL_MS', 86_400_000);
const CLEANUP_INTERVAL_MS = integerEnv('CLEANUP_INTERVAL_MS', 3_600_000);
const SHUTDOWN_GRACE_MS = integerEnv('SHUTDOWN_GRACE_MS', 15_000);
const DOWNLOAD_DIR = path.resolve(process.env.DOWNLOAD_DIR || path.join(__dirname, 'downloads'));
const TEMP_DIR = path.resolve(process.env.TMPDIR || DOWNLOAD_DIR);
const ALLOWED_DOMAINS = (process.env.ALLOWED_DOMAINS || '')
  .split(',').map((domain) => domain.trim().toLowerCase()).filter(Boolean);
const activeChildren = new Set();
let activeDownloads = 0;
let activeInfo = 0;
let shuttingDown = false;

for (const directory of new Set([DOWNLOAD_DIR, TEMP_DIR])) {
  fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
}

function isPublicIp(address) {
  if (!net.isIP(address)) return false;
  try {
    return ipaddr.process(address).range() === 'unicast';
  } catch {
    return false;
  }
}

async function validateUrl(urlString) {
  if (typeof urlString !== 'string' || urlString.length > 4096) {
    return { ok: false, reason: 'Invalid URL' };
  }
  let parsed;
  try { parsed = new URL(urlString); } catch { return { ok: false, reason: 'Invalid URL' }; }

  if (!['http:', 'https:'].includes(parsed.protocol) || parsed.username || parsed.password) {
    return { ok: false, reason: 'Only public HTTP or HTTPS URLs without credentials are allowed' };
  }
  const host = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, '').replace(/\.$/, '');
  if (!host || host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.local')) {
    return { ok: false, reason: 'Host is not publicly reachable' };
  }
  if (ALLOWED_DOMAINS.length && !ALLOWED_DOMAINS.some((domain) => host === domain || host.endsWith(`.${domain}`))) {
    return { ok: false, reason: 'Domain not in allowlist' };
  }

  try {
    const addresses = net.isIP(host) ? [{ address: host }] : await dnsLookup(host, { all: true, verbatim: true });
    if (!addresses.length || addresses.some(({ address }) => !isPublicIp(address))) {
      return { ok: false, reason: 'Host resolves to a private or reserved address' };
    }
  } catch {
    return { ok: false, reason: 'Unable to resolve host' };
  }
  return { ok: true, host };
}

function spawnTracked(command, args) {
  const child = spawn(command, args, {
    detached: process.platform !== 'win32',
    stdio: ['pipe', 'pipe', 'pipe'],
    windowsHide: true,
  });
  activeChildren.add(child);
  child.once('close', () => activeChildren.delete(child));
  child.once('error', () => activeChildren.delete(child));
  return child;
}

function terminateProcessTree(child, signal = 'SIGTERM') {
  if (!child || child.exitCode !== null || child.killed) return;
  try {
    if (process.platform !== 'win32' && child.pid) process.kill(-child.pid, signal);
    else child.kill(signal);
  } catch (error) {
    if (error.code !== 'ESRCH') child.kill(signal);
  }
}

function fetchVideoInfo(url, signal) {
  return new Promise((resolve, reject) => {
    const child = spawnTracked('yt-dlp', [
      '--ignore-config', '--no-cache-dir', '--no-warnings', '--js-runtimes', 'node', '--dump-single-json',
      '--no-playlist', '--socket-timeout', '20', url,
    ]);
    let stdout = '';
    let stderr = '';
    let outputBytes = 0;
    let settled = false;
    const finish = (error, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timeout);
      signal?.removeEventListener('abort', abort);
      if (error) reject(error); else resolve(value);
    };
    const abort = () => {
      terminateProcessTree(child);
      finish(new Error('Request cancelled'));
    };
    const timeout = setTimeout(() => {
      terminateProcessTree(child);
      finish(new Error('Metadata lookup timed out'));
    }, 120_000);
    timeout.unref?.();
    signal?.addEventListener('abort', abort, { once: true });
    if (signal?.aborted) abort();

    child.stdout.on('data', (chunk) => {
      outputBytes += chunk.length;
      if (outputBytes > 10 * 1024 * 1024) {
        terminateProcessTree(child);
        finish(new Error('Metadata output exceeded limit'));
        return;
      }
      stdout += chunk.toString('utf8');
    });
    child.stderr.on('data', (chunk) => {
      if (stderr.length < 8192) stderr += chunk.toString('utf8').slice(0, 8192 - stderr.length);
    });
    child.once('error', () => finish(new Error('Download tool unavailable')));
    child.once('close', (code) => {
      if (code !== 0) return finish(new Error('Video lookup failed'));
      try { finish(null, JSON.parse(stdout)); }
      catch { finish(new Error('Invalid metadata response')); }
    });
  });
}

function streamDownload(res, url, formatId, fileExt) {
  const safeFormat = formatId || 'best';
  const mp3 = safeFormat === 'audio-mp3';
  const merged = !mp3 && safeFormat.includes('+');
  const ext = mp3 ? 'mp3' : (merged ? 'mp4' : fileExt);
  const args = ['--ignore-config', '--no-cache-dir', '--no-warnings', '--no-part', '--no-playlist', '--js-runtimes', 'node', '--socket-timeout', '20', '-o', '-'];
  if (mp3) args.push('-x', '--audio-format', 'mp3', '--audio-quality', '5', '-f', 'bestaudio');
  else args.push('-f', safeFormat);
  args.push(url);

  const downloader = spawnTracked('yt-dlp', args);
  const remuxer = merged ? spawnTracked('ffmpeg', [
    '-hide_banner', '-loglevel', 'error', '-i', 'pipe:0', '-c', 'copy',
    '-bsf:a', 'aac_adtstoasc', '-f', 'mp4', '-movflags', 'frag_keyframe+empty_moov', 'pipe:1',
  ]) : null;
  const output = remuxer || downloader;
  let started = false;
  if (remuxer) {
    downloader.stdout.pipe(remuxer.stdin);
    remuxer.stdin.on('error', () => {});
  }

  output.stdout.on('data', (chunk) => {
    if (!started) {
      started = true;
      const mime = { mp3: 'audio/mpeg', mp4: 'video/mp4', webm: 'video/webm', m4a: 'audio/mp4', opus: 'audio/ogg', ogg: 'audio/ogg' };
      res.setHeader('Content-Disposition', `attachment; filename="video-download.${ext}"`);
      res.setHeader('Content-Type', mime[ext] || 'application/octet-stream');
      res.setHeader('Cache-Control', 'no-store');
      res.setHeader('X-Content-Type-Options', 'nosniff');
    }
    if (!res.write(chunk)) output.stdout.pause();
  });
  res.on('drain', () => output.stdout.resume());

  downloader.stderr.on('data', (chunk) => {
    // Keep tool diagnostics out of responses and logs; cap work by discarding them.
    void chunk;
  });
  const fail = () => {
    if (!res.headersSent) res.status(502).json({ error: 'Unable to start or complete download' });
    else res.destroy();
  };
  downloader.once('error', fail);
  if (remuxer) remuxer.once('error', fail);
  output.once('close', (code) => {
    if (code !== 0) return fail();
    if (!res.writableEnded) res.end();
  });

  let stopped = false;
  const stop = () => {
    if (stopped) return;
    stopped = true;
    terminateProcessTree(downloader);
    if (remuxer) terminateProcessTree(remuxer);
  };
  res.once('close', stop);
  return stop;
}

async function cleanupTemporaryFiles(now = Date.now(), configuredRoots = [DOWNLOAD_DIR, TEMP_DIR]) {
  const roots = new Set(configuredRoots.map((root) => path.resolve(root)));
  for (const root of roots) {
    let entries;
    try { entries = await fsp.readdir(root, { withFileTypes: true }); } catch { continue; }
    for (const entry of entries) {
      if (entry.isDirectory()) continue;
      const filename = path.join(root, entry.name);
      try {
        const stat = await fsp.lstat(filename);
        if (now - stat.mtimeMs > TEMP_FILE_TTL_MS) await fsp.unlink(filename);
      } catch (error) {
        if (error.code !== 'ENOENT') console.error(JSON.stringify({ level: 'warn', event: 'temp_cleanup_failed', code: error.code }));
      }
    }
  }
}

const app = express();
app.disable('x-powered-by');
app.set('trust proxy', TRUST_PROXY_HOPS);
app.use(helmet({
  contentSecurityPolicy: { directives: {
    defaultSrc: ["'self'"], baseUri: ["'self'"], blockAllMixedContent: [], connectSrc: ["'self'"],
    fontSrc: ["'self'", 'data:'], frameAncestors: ["'self'"], imgSrc: ["'self'", 'data:', 'https:'],
    objectSrc: ["'none'"], scriptSrc: ["'self'"], scriptSrcAttr: ["'none'"], styleSrc: ["'self'"], upgradeInsecureRequests: [],
  } },
  crossOriginEmbedderPolicy: false,
  referrerPolicy: { policy: 'no-referrer' },
}));
app.use(compression());
app.use(express.json({ limit: '32kb' }));
app.use(express.urlencoded({ extended: false, limit: '32kb' }));
app.use((req, res, next) => {
  const requestId = randomUUID();
  const started = Date.now();
  res.setHeader('X-Request-Id', requestId);
  res.once('finish', () => {
    if (req.path === '/api/health') return;
    console.log(JSON.stringify({ level: 'info', event: 'http_request', requestId, method: req.method, path: req.path, status: res.statusCode, durationMs: Date.now() - started }));
  });
  next();
});
app.use(express.static(path.join(__dirname, 'public'), { maxAge: '1d', index: false }));

const apiLimiter = rateLimit({ windowMs: RATE_LIMIT_WINDOW_MS, limit: RATE_LIMIT_MAX, message: { error: 'Too many requests. Please try again later.' }, standardHeaders: 'draft-8', legacyHeaders: false });
const downloadLimiter = rateLimit({ windowMs: RATE_LIMIT_WINDOW_MS, limit: DOWNLOAD_RATE_LIMIT_MAX, message: { error: 'Too many download requests. Please try again later.' }, standardHeaders: 'draft-8', legacyHeaders: false });

app.get('/api/health', (_req, res) => res.json({ status: 'ok', service: 'video-download-site' }));
app.get('/api/info', apiLimiter, async (req, res) => {
  if (shuttingDown) return res.status(503).json({ error: 'Service is shutting down' });
  const { url } = req.query;
  if (typeof url !== 'string') return res.status(400).json({ error: 'URL is required' });
  if (activeInfo >= MAX_CONCURRENT_INFO) return res.status(503).json({ error: 'Metadata service is busy. Please retry shortly.' });
  const validation = await validateUrl(url);
  if (!validation.ok) return res.status(400).json({ error: validation.reason });

  activeInfo += 1;
  const controller = new AbortController();
  let released = false;
  const release = () => { if (!released) { released = true; activeInfo -= 1; } };
  res.once('close', () => { if (!res.writableEnded) controller.abort(); release(); });
  try {
    const info = await fetchVideoInfo(url, controller.signal);
    if (res.destroyed) return;
    const formats = (Array.isArray(info.formats) ? info.formats : [])
      .filter((format) => format && format.ext && format.format_id)
      .map((format) => ({
        format_id: String(format.format_id), ext: String(format.ext).toLowerCase(),
        resolution: format.resolution || (format.height ? `${format.height}p` : 'audio'),
        fps: Number.isFinite(format.fps) ? format.fps : null,
        vcodec: format.vcodec || 'none', acodec: format.acodec || 'none',
        filesize: format.filesize || format.filesize_approx || null, tbr: format.tbr || null,
      }));
    return res.json({ title: info.title || 'Unknown title', thumbnail: info.thumbnail || null, duration: info.duration || null, uploader: info.uploader || null, formats });
  } catch (error) {
    if (!res.destroyed) {
      const timedOut = error.message.includes('timed out');
      return res.status(timedOut ? 504 : 502).json({ error: timedOut ? 'Video lookup timed out. Please try again.' : 'Unable to fetch video information. The URL may be unsupported or unavailable.' });
    }
  } finally { release(); }
});

app.get('/api/download', downloadLimiter, async (req, res) => {
  if (shuttingDown) return res.status(503).json({ error: 'Service is shutting down' });
  const { url, format, ext } = req.query;
  if (typeof url !== 'string') return res.status(400).json({ error: 'URL is required' });
  if (format !== undefined && (typeof format !== 'string' || (format !== 'audio-mp3' && !/^[a-zA-Z0-9_.-]+(?:\+[a-zA-Z0-9_.-]+)?$/.test(format)))) {
    return res.status(400).json({ error: 'Invalid format id' });
  }
  if (ext !== undefined && (typeof ext !== 'string' || !/^(mp4|webm|m4a|mp3|opus|ogg|flv|3gp|mkv)$/i.test(ext))) {
    return res.status(400).json({ error: 'Invalid file type' });
  }
  const validation = await validateUrl(url);
  if (!validation.ok) return res.status(400).json({ error: validation.reason });
  if (activeDownloads >= MAX_CONCURRENT_DOWNLOADS) return res.status(503).json({ error: 'Download capacity is full. Please retry shortly.' });

  activeDownloads += 1;
  let released = false;
  const release = () => { if (!released) { released = true; activeDownloads -= 1; } };
  let stop;
  const timer = setTimeout(() => {
    stop?.();
    if (!res.headersSent) res.status(504).json({ error: 'Download timed out' });
    else res.destroy();
    release();
  }, MAX_DOWNLOAD_DURATION * 1000);
  timer.unref?.();
  res.once('close', () => { clearTimeout(timer); stop?.(); release(); });
  try { stop = streamDownload(res, url, format || 'best', (ext || 'mp4').toLowerCase()); }
  catch { clearTimeout(timer); release(); return res.status(502).json({ error: 'Unable to start download' }); }
});

app.get('/', (_req, res) => res.sendFile(path.join(__dirname, 'public', 'index.html')));
app.use((error, req, res, _next) => {
  console.error(JSON.stringify({ level: 'error', event: 'request_error', requestId: res.getHeader('X-Request-Id'), code: error.code || 'UNEXPECTED_ERROR' }));
  if (!res.headersSent) res.status(500).json({ error: 'Internal server error' });
});
app.use((_req, res) => res.status(404).json({ error: 'Not found' }));

async function startServer() {
  await cleanupTemporaryFiles();
  const cleanupTimer = setInterval(() => { cleanupTemporaryFiles().catch(() => {}); }, CLEANUP_INTERVAL_MS);
  cleanupTimer.unref?.();
  const server = app.listen(PORT, '0.0.0.0', () => {
    console.log(JSON.stringify({ level: 'info', event: 'server_started', host: '0.0.0.0', port: PORT, baseUrl: BASE_URL }));
  });
  server.headersTimeout = 65_000;
  server.requestTimeout = 120_000;
  server.keepAliveTimeout = 5_000;
  server.maxRequestsPerSocket = 1000;
  let shutdownStarted = false;
  const shutdown = (signal) => {
    if (shutdownStarted) return;
    shutdownStarted = true;
    shuttingDown = true;
    console.log(JSON.stringify({ level: 'info', event: 'shutdown_started', signal, activeChildren: activeChildren.size }));
    clearInterval(cleanupTimer);
    const forceTimer = setTimeout(() => {
      for (const child of activeChildren) terminateProcessTree(child, 'SIGKILL');
      server.closeAllConnections?.();
    }, SHUTDOWN_GRACE_MS);
    forceTimer.unref?.();
    server.close(() => {
      clearTimeout(forceTimer);
      for (const child of activeChildren) terminateProcessTree(child);
      console.log(JSON.stringify({ level: 'info', event: 'shutdown_complete' }));
    });
  };
  process.once('SIGTERM', () => shutdown('SIGTERM'));
  process.once('SIGINT', () => shutdown('SIGINT'));
  return server;
}

if (require.main === module) {
  startServer().catch((error) => {
    console.error(JSON.stringify({ level: 'fatal', event: 'startup_failed', code: error.code || error.message }));
    process.exitCode = 1;
  });
}

module.exports = { app, validateUrl, isPublicIp, cleanupTemporaryFiles, startServer };
