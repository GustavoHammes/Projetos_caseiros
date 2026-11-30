const express = require('express');
const cors = require('cors');
const { timingSafeEqual, randomUUID } = require('node:crypto');
const fs = require('node:fs/promises');
const { createWriteStream } = require('node:fs');
const path = require('node:path');
const { Transform } = require('node:stream');
const { pipeline } = require('node:stream/promises');
const { DownloadError, downloadMedia, convertLocalMedia } = require('./lib/downloader');
const { createJobs } = require('./lib/jobs');
const platforms = ['youtube.com', 'youtu.be', 'instagram.com', 'tiktok.com', 'vimeo.com', 'archive.org', 'commons.wikimedia.org'];
function validateInput(body) {
  if (!body || typeof body.url !== 'string' || body.url.length > 2048) throw new DownloadError('Informe um link válido.', 400, 'INVALID_URL');
  let url;
  try { url = new URL(body.url.trim()); } catch { throw new DownloadError('Cole o link completo, começando com https://.', 400, 'INVALID_URL'); }
  const host = url.hostname.toLowerCase();
  if (url.protocol !== 'https:' || url.username || url.password || (url.port && url.port !== '443') || !platforms.some(domain => host === domain || host.endsWith(`.${domain}`))) throw new DownloadError('Use um link HTTPS do YouTube, Instagram, TikTok, Vimeo, Internet Archive ou Wikimedia Commons.', 400, 'UNSUPPORTED_URL');
  if ((host === 'youtube.com' || host.endsWith('.youtube.com')) && url.pathname === '/playlist') throw new DownloadError('Cole o link de um vídeo individual.', 400, 'PLAYLIST_NOT_SUPPORTED');
  const tipo = body.tipo ?? 'audio', qualidade = String(body.qualidade ?? '1080');
  if (!['audio', 'video'].includes(tipo)) throw new DownloadError('Escolha áudio ou vídeo.', 400, 'INVALID_FORMAT');
  if (!['360', '480', '720', '1080'].includes(qualidade)) throw new DownloadError('Qualidade inválida.', 400, 'INVALID_QUALITY');
  if (body.thumbnail !== undefined && ![true, false, 'true', 'false'].includes(body.thumbnail)) throw new DownloadError('Opção de capa inválida.', 400, 'INVALID_THUMBNAIL');
  return { url: url.href, tipo, qualidade, thumbnail: body.thumbnail === true || body.thumbnail === 'true' };
}
function safeUploadName(value) {
  let decoded = '';
  try { decoded = decodeURIComponent(String(value || '')); } catch { decoded = String(value || ''); }
  const original = path.basename(decoded).replace(/[\u0000-\u001f<>:"/\\|?*]+/g, ' ').trim();
  const rawExtension = path.extname(original);
  const extension = rawExtension.toLowerCase();
  const safeExtension = /^\.[a-z0-9]{1,10}$/.test(extension) ? extension : '.bin';
  const stem = original.slice(0, Math.max(0, original.length - rawExtension.length)).replace(/[^\p{L}\p{N} ._-]+/gu, ' ').trim().slice(0, 120) || 'audio';
  return { source: `video${safeExtension}`, output: `${stem}.mp3` };
}
async function saveUpload(req, directory, { maxBytes, label }) {
  const declaredSize = Number(req.get('content-length'));
  if (Number.isFinite(declaredSize) && (declaredSize < 1 || declaredSize > maxBytes)) throw new DownloadError(`O vídeo excede o limite de tamanho ${label}.`, 413, 'FILE_TOO_LARGE');
  const names = safeUploadName(req.get('x-file-name'));
  const inputFile = path.join(directory, names.source);
  let received = 0;
  const limiter = new Transform({
    transform(chunk, encoding, callback) {
      received += chunk.length;
      if (received > maxBytes) callback(new DownloadError(`O vídeo excede o limite de tamanho ${label}.`, 413, 'FILE_TOO_LARGE'));
      else callback(null, chunk);
    },
  });
  await pipeline(req, limiter, createWriteStream(inputFile, { flags: 'wx' }));
  if (!received) throw new DownloadError('Escolha um arquivo de vídeo antes de converter.', 400, 'EMPTY_UPLOAD');
  return { inputFile, outputName: names.output };
}
function isLocalSiteRequest(req) {
  const host = (req.get('host') || '').toLowerCase();
  return /^(localhost|127\.0\.0\.1)(?::\d+)?$/.test(host) || /^\[::1\](?::\d+)?$/.test(host);
}
function tokenMatches(supplied, expected) {
  const actual = Buffer.from(typeof supplied === 'string' ? supplied : ''), wanted = Buffer.from(expected || '');
  return wanted.length > 0 && actual.length === wanted.length && timingSafeEqual(actual, wanted);
}
function createApp({ config, dependencies = {}, download = downloadMedia, convert = convertLocalMedia }) {
  const app = express(), buckets = new Map(), shareBuckets = new Map();
  const jobs = createJobs({ config, download });
  let stopping = false, uploadInProgress = false;
  app.disable('x-powered-by');
  if (config.behindProxy) app.set('trust proxy', config.trustProxy);
  app.use((req, res, next) => {
    res.set({ 'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'no-referrer', 'X-Frame-Options': 'DENY',
      'Permissions-Policy': 'camera=(), microphone=(), geolocation=()',
      'Content-Security-Policy': "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'" });
    next();
  });
  app.use(cors({ origin: config.origins.length ? config.origins : false, exposedHeaders: ['Content-Disposition', 'Content-Length'], allowedHeaders: ['Content-Type', 'Authorization', 'X-Share-Token', 'X-File-Name'], methods: ['GET', 'POST', 'DELETE', 'OPTIONS'] }));
  app.use(express.json({ limit: '8kb' }));
  const ready = Object.values(dependencies).length === 3 && Object.values(dependencies).every(item => item.available);
  app.get('/api/health', (req, res) => res.status(stopping ? 503 : 200).set('Cache-Control', 'no-store').json({
    status: stopping ? 'stopping' : ready ? 'ok' : 'degraded', ready: ready && !stopping,
    dependencies: Object.fromEntries(Object.entries(dependencies).map(([name, value]) => [name, value.available])),
    limits: { maxFileSizeMB: config.maxBytes / 1048576, maxDurationSeconds: config.maxDuration, timeoutSeconds: config.timeoutMs / 1000,
      localFileSizeMB: config.localMaxBytes / 1048576, localTimeoutSeconds: config.localTimeoutMs / 1000, shareFileSizeMB: config.shareMaxBytes / 1048576 },
  }));
  app.use(['/api/download', '/api/jobs', '/api/local-mp3'], (req, res, next) => {
    res.set('Cache-Control', 'no-store');
    const bearer = req.get('authorization') || '';
    // Compatibilidade com o aplicativo antigo; a interface nova usa Authorization.
    const supplied = bearer.startsWith('Bearer ') ? bearer.slice(7) : (req.baseUrl === '/api/download' && req.method === 'GET' ? req.query.password : '');
    const expected = Buffer.from(config.password), actual = Buffer.from(typeof supplied === 'string' ? supplied : '');
    const authenticated = expected.length && actual.length === expected.length && timingSafeEqual(actual, expected);
    // Consultas autenticadas não gastam a franquia de novas solicitações.
    if (!authenticated || req.baseUrl === '/api/download' || req.method === 'POST') {
      const now = Date.now(), key = req.ip;
      let bucket = buckets.get(key);
      if (!bucket || bucket.reset <= now) {
        if (buckets.size >= 10000) buckets.delete(buckets.keys().next().value);
        bucket = { count: 0, reset: now + config.rateWindowMs }; buckets.set(key, bucket);
      }
      if (++bucket.count > config.rateLimit) return res.set('Retry-After', String(Math.ceil((bucket.reset - now) / 1000))).status(429).json({ error: 'Muitas tentativas. Aguarde alguns minutos.', code: 'RATE_LIMITED' });
    }
    if (!authenticated) return res.status(401).json({ error: 'Senha de acesso incorreta.', code: 'UNAUTHORIZED' });
    next();
  });
  function startJob(input, res) {
    if (stopping || !ready) throw new DownloadError('Servidor indisponível. Verifique as ferramentas de mídia.', 503, 'NOT_READY');
    try { return jobs.start(input); }
    catch (error) { if (error.status === 429) res.set('Retry-After', '10'); throw error; }
  }
  async function handleDownload(req, res, next) {
    let job;
    const abort = () => { if (job && !res.writableFinished) void jobs.remove(job); };
    res.once('close', abort);
    try {
      const input = validateInput(req.method === 'GET' ? req.query : req.body);
      job = startJob(input, res);
      await job.done;
      if (job.error) throw job.error;
      if (job.controller.signal.aborted) throw new DownloadError('Download cancelado.', 499, 'CANCELLED');
      job.status = 'sending';
      await new Promise((resolve, reject) => res.download(job.file, path.basename(job.file), error => error ? reject(error) : resolve()));
    } catch (error) {
      if (!res.destroyed && !res.headersSent) next(error);
    } finally {
      res.off('close', abort);
      if (job) await jobs.remove(job);
    }
  }
  app.post('/api/download', handleDownload); app.get('/api/download', handleDownload);
  app.post('/api/jobs', (req, res) => {
    const job = startJob(validateInput(req.body), res);
    res.once('close', () => { if (!res.writableFinished) void jobs.remove(job); });
    res.status(202).json({ id: job.id, status: job.status });
  });
  app.get('/api/jobs/:id', (req, res) => {
    const job = jobs.get(req.params.id);
    res.json({ id: job.id, status: job.status, expiresAt: job.expiresAt,
      ...(job.error ? { error: job.error.message, code: job.error.code, httpStatus: job.error.status } : {}) });
  });
  app.get('/api/jobs/:id/file', async (req, res, next) => {
    const job = jobs.get(req.params.id);
    if (job.status !== 'ready') throw new DownloadError('O arquivo ainda não está disponível.', 409, 'JOB_NOT_READY');
    job.status = 'sending';
    try {
      await new Promise((resolve, reject) => res.download(job.file, path.basename(job.file), error => error ? reject(error) : resolve()));
    } catch (error) { if (!res.destroyed && !res.headersSent) next(error); }
    finally { await jobs.remove(job); }
  });
  app.delete('/api/jobs/:id', async (req, res) => {
    const job = jobs.get(req.params.id);
    if (job.status === 'sending') throw new DownloadError('O arquivo já está sendo enviado.', 409, 'JOB_SENDING');
    await jobs.remove(job);
    res.status(204).end();
  });
  function reserveSharedUpload(req, res) {
    const now = Date.now(), key = req.ip;
    let bucket = shareBuckets.get(key);
    if (!bucket || bucket.reset <= now) {
      if (shareBuckets.size >= 10000) shareBuckets.delete(shareBuckets.keys().next().value);
      bucket = { count: 0, reset: now + config.rateWindowMs }; shareBuckets.set(key, bucket);
    }
    if (++bucket.count > config.shareRateLimit) {
      res.set('Retry-After', String(Math.ceil((bucket.reset - now) / 1000)));
      throw new DownloadError('Muitos envios deste endereço. Aguarde alguns minutos.', 429, 'RATE_LIMITED');
    }
  }
  async function convertUploadedVideo(req, res, next, { maxBytes, label, directoryPrefix }) {
    if (stopping || !dependencies.ffmpeg?.available) throw new DownloadError('O conversor de áudio não está disponível.', 503, 'NOT_READY');
    if (uploadInProgress) throw new DownloadError('Já existe uma conversão em andamento. Tente novamente em alguns instantes.', 429, 'SERVER_BUSY');
    if (!/^application\/octet-stream(?:;|$)|^video\//i.test(req.get('content-type') || '')) throw new DownloadError('Envie um arquivo de vídeo válido.', 415, 'UNSUPPORTED_UPLOAD');
    uploadInProgress = true;
    const controller = new AbortController();
    let directory;
    let reportError;
    const abort = () => controller.abort();
    req.once('aborted', abort); res.once('close', abort);
    try {
      await fs.mkdir(config.downloadRoot, { recursive: true });
      directory = await fs.mkdtemp(path.join(config.downloadRoot, `${directoryPrefix}-${randomUUID()}-`));
      const { inputFile, outputName } = await saveUpload(req, directory, { maxBytes, label });
      const outputFile = path.join(directory, outputName);
      await convert({ inputFile, outputFile, config, signal: controller.signal, maxBytes });
      if (controller.signal.aborted) throw new DownloadError('Conversão cancelada.', 499, 'CANCELLED');
      await new Promise((resolve, reject) => res.download(outputFile, outputName, error => error ? reject(error) : resolve()));
    } catch (error) {
      if (!res.destroyed && !res.headersSent) reportError = error;
    } finally {
      req.off('aborted', abort); res.off('close', abort);
      if (directory) await fs.rm(directory, { recursive: true, force: true }).catch(() => {});
      uploadInProgress = false;
    }
    if (reportError) next(reportError);
  }
  app.post('/api/local-mp3', (req, res, next) => {
    if (!isLocalSiteRequest(req)) return next(new DownloadError('A conversão de arquivos do PC só está disponível ao abrir http://localhost:3000 neste computador.', 403, 'LOCAL_ONLY'));
    return convertUploadedVideo(req, res, next, { maxBytes: config.localMaxBytes, label: 'local', directoryPrefix: 'local' });
  });
  app.post('/api/share-mp3', (req, res, next) => {
    if (!tokenMatches(req.get('x-share-token'), config.shareUploadToken)) return next(new DownloadError('Este link de compartilhamento não é válido.', 401, 'SHARE_LINK_INVALID'));
    try { reserveSharedUpload(req, res); }
    catch (error) { return next(error); }
    return convertUploadedVideo(req, res, next, { maxBytes: config.shareMaxBytes, label: 'do compartilhamento', directoryPrefix: 'share' });
  });
  app.use('/api', (req, res) => res.status(404).json({ error: 'Rota não encontrada.', code: 'NOT_FOUND' }));
  app.use(express.static(path.join(__dirname, 'public'), { maxAge: 0 }));
  app.use((error, req, res, next) => {
    if (res.headersSent) return next(error);
    const status = error instanceof DownloadError ? error.status : error.type === 'entity.too.large' ? 413 : error instanceof SyntaxError ? 400 : 500;
    res.status(status).json({ error: error instanceof DownloadError ? error.message : status === 400 ? 'JSON inválido.' : status === 413 ? 'Requisição muito grande.' : 'Erro interno ao processar o download.', code: error instanceof DownloadError ? error.code : 'REQUEST_ERROR' });
  });
  app.locals.shutdown = () => { stopping = true; return jobs.close(); };
  return app;
}
module.exports = { createApp, validateInput };
