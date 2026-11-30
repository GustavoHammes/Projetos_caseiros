const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const { setTimeout: delay } = require('node:timers/promises');
const { createApp } = require('../app');
const { getConfig } = require('../lib/config');
const { DownloadError, buildArgs, run } = require('../lib/downloader');
const dependencies = { ytdlp: { available: true }, ffmpeg: { available: true }, ffprobe: { available: true } };
const payload = { url: 'https://www.youtube.com/watch?v=BaW_jenozKc', tipo: 'audio' };
async function fixture(t, { override = {}, download, convert, deps = dependencies } = {}) {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'baixador-test-'));
  const config = { ...getConfig(), password: 'test-&-senha', shareUploadToken: 'a'.repeat(64), downloadRoot: directory, rateLimit: 100, ...override };
  const app = createApp({ config, dependencies: deps, download: download || (async (input, { directory: folder }) => {
    const file = path.join(folder, input.tipo === 'video' ? 'Teste de vídeo.mp4' : 'Teste de áudio.mp3');
    await fs.writeFile(file, Buffer.from('fixture-media-content')); return file;
  }), convert: convert || (async ({ inputFile, outputFile }) => {
    await fs.access(inputFile); await fs.writeFile(outputFile, 'fixture-local-mp3'); return outputFile;
  }) });
  const server = app.listen(0, '127.0.0.1');
  await new Promise(resolve => server.once('listening', resolve));
  t.after(async () => {
    await app.locals.shutdown();
    await new Promise(resolve => server.close(resolve));
    await fs.rm(directory, { recursive: true, force: true });
  });
  const base = `http://127.0.0.1:${server.address().port}`;
  const post = (body = payload, token = config.password) => fetch(`${base}/api/download`, { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` }, body: JSON.stringify(body) });
  const jobRequest = (suffix = '', { method = 'GET', body, token = config.password } = {}) => fetch(`${base}/api/jobs${suffix}`, {
    method, headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` }, ...(body ? { body: JSON.stringify(body) } : {}),
  });
  const localRequest = (file = Buffer.from('local-video'), name = 'Vídeo de teste.mp4', token = config.password) => fetch(`${base}/api/local-mp3`, {
    method: 'POST', headers: { 'Content-Type': 'video/mp4', 'X-File-Name': encodeURIComponent(name), Authorization: `Bearer ${token}` }, body: file,
  });
  const shareRequest = (file = Buffer.from('shared-video'), name = 'Vídeo compartilhado.mp4', token = config.shareUploadToken) => fetch(`${base}/api/share-mp3`, {
    method: 'POST', headers: { 'Content-Type': 'video/mp4', 'X-File-Name': encodeURIComponent(name), 'X-Share-Token': token }, body: file,
  });
  return { base, post, directory, app, jobRequest, localRequest, shareRequest };
}

async function finishedJob(f, id) {
  for (let count = 0; count < 100; count++) {
    const state = await (await f.jobRequest(`/${id}`)).json();
    if (state.status !== 'processing') return state;
    await delay(10);
  }
  assert.fail('Tarefa não terminou');
}
test('site, assets e saúde respondem sem expor a senha', async t => {
  const f = await fixture(t);
  const response = await fetch(f.base);
  assert.equal(response.status, 200); assert.match(await response.text(), /Sua mídia/);
  assert.match(response.headers.get('Content-Security-Policy'), /script-src 'self'/);
  const health = await (await fetch(`${f.base}/api/health`)).json(); assert.equal(health.ready, true); assert.equal(JSON.stringify(health).includes('test-&-senha'), false);
  for (const asset of ['/styles.css', '/app.js', '/favicon.svg']) assert.equal((await fetch(f.base + asset)).status, 200);
});
test('autenticação obrigatória e senha com caracteres especiais', async t => {
  const f = await fixture(t);
  assert.equal((await f.post(payload, 'incorreta')).status, 401);
  assert.equal((await fetch(`${f.base}/api/download`)).status, 401);
  assert.equal((await f.post()).status, 200);
});
test('MP3 e MP4 retornam anexos com nomes e conteúdo corretos', async t => {
  const f = await fixture(t);
  for (const tipo of ['audio', 'video']) {
    const response = await f.post({ ...payload, tipo, qualidade: '720' });
    assert.equal(response.status, 200); assert.match(response.headers.get('Content-Disposition'), /attachment/);
    assert.match(response.headers.get('Content-Type'), tipo === 'audio' ? /audio\/mpeg/ : /video\/mp4/);
    assert.equal(await response.text(), 'fixture-media-content');
  }
});
test('converte vídeo enviado pelo próprio PC em MP3 e remove os temporários', async t => {
  const f = await fixture(t);
  assert.equal((await f.localRequest(Buffer.from('x'), 'Minha gravação.MKV', 'errada')).status, 401);
  const response = await f.localRequest(Buffer.from('video-local'), 'Minha gravação.MKV');
  assert.equal(response.status, 200);
  assert.match(response.headers.get('Content-Disposition'), /Minha gravação\.mp3/);
  assert.match(response.headers.get('Content-Type'), /audio\/mpeg/);
  assert.equal(await response.text(), 'fixture-local-mp3');
  for (let count = 0; count < 30 && (await fs.readdir(f.directory)).length; count++) await delay(20);
  assert.deepEqual(await fs.readdir(f.directory), []);
});
test('rejeita envio local maior que o limite e conteúdo que não é vídeo', async t => {
  const f = await fixture(t, { override: { localMaxBytes: 3 } });
  assert.equal((await f.localRequest(Buffer.from('1234'))).status, 413);
  const response = await fetch(`${f.base}/api/local-mp3`, {
    method: 'POST', headers: { 'Content-Type': 'text/plain', Authorization: 'Bearer test-&-senha' }, body: 'x',
  });
  assert.equal(response.status, 415);
});
test('a conversão de arquivo não aceita a URL pública do túnel', async t => {
  const f = await fixture(t);
  const port = new URL(f.base).port;
  const response = await new Promise((resolve, reject) => {
    const request = http.request({ hostname: '127.0.0.1', port, path: '/api/local-mp3', method: 'POST', headers: {
      Host: 'exemplo.trycloudflare.com', Authorization: 'Bearer test-&-senha', 'Content-Type': 'video/mp4', 'Content-Length': '1',
    } }, result => {
      let body = ''; result.on('data', chunk => { body += chunk; }); result.once('end', () => resolve({ status: result.statusCode, body }));
    });
    request.once('error', reject); request.end('x');
  });
  assert.equal(response.status, 403); assert.match(response.body, /localhost/);
});
test('link privado permite converter sem informar a senha principal', async t => {
  const f = await fixture(t);
  assert.equal((await f.shareRequest(Buffer.from('x'), 'vídeo.mp4', 'token-errado')).status, 401);
  const response = await f.shareRequest(Buffer.from('video-remoto'), 'Vídeo de outra pessoa.mov');
  assert.equal(response.status, 200); assert.match(response.headers.get('Content-Disposition'), /Vídeo de outra pessoa\.mp3/);
  assert.equal(await response.text(), 'fixture-local-mp3');
  for (let count = 0; count < 30 && (await fs.readdir(f.directory)).length; count++) await delay(20);
  assert.deepEqual(await fs.readdir(f.directory), []);
});
test('rejeita URLs internas, protocolos, domínios falsos e parâmetros injetados', async t => {
  const f = await fixture(t);
  for (const url of ['file:///etc/passwd', 'http://localhost/a', 'https://127.0.0.1/a', 'https://169.254.169.254/', 'https://youtube.com.evil.test/a', 'https://user:pass@youtube.com/a', 'https://youtube.com:3000/a', 'https://www.youtube.com/playlist?list=test']) assert.equal((await f.post({ url })).status, 400, url);
  assert.equal((await f.post({ ...payload, qualidade: '1080; echo hacked' })).status, 400);
  assert.equal((await f.post({ ...payload, tipo: 'exe' })).status, 400);
  assert.equal((await f.post({ ...payload, thumbnail: 'anything' })).status, 400);
  assert.equal((await f.post({})).status, 400);
});
test('limite de tentativas inclui autenticações inválidas', async t => {
  const f = await fixture(t, { override: { rateLimit: 2 } });
  await f.post(payload, 'bad'); await f.post(payload, 'bad');
  const response = await f.post(); assert.equal(response.status, 429); assert.ok(response.headers.get('Retry-After'));
});
test('dependências ausentes deixam a API indisponível', async t => {
  const f = await fixture(t, { deps: {} });
  assert.equal((await (await fetch(`${f.base}/api/health`)).json()).ready, false);
  assert.equal((await f.post()).status, 503);
  assert.equal((await f.jobRequest('', { method: 'POST', body: payload })).status, 503);
});
test('limpa temporários após sucesso e erro', async t => {
  for (const fail of [false, true]) {
    const f = await fixture(t, { download: async (input, { directory }) => {
      const file = path.join(directory, 'arquivo.mp3'); await fs.writeFile(file, 'fixture');
      if (fail) throw new DownloadError('Conteúdo indisponível.', 422, 'MEDIA_UNAVAILABLE'); return file;
    } });
    const response = await f.post(); await response.text();
    assert.equal(response.status, fail ? 422 : 200);
    for (let count = 0; count < 30 && (await fs.readdir(f.directory)).length; count++) await delay(20);
    assert.deepEqual(await fs.readdir(f.directory), []);
  }
});
test('limite de concorrência e cancelamento liberam a vaga', async t => {
  let release, started;
  const began = new Promise(resolve => { started = resolve; });
  const f = await fixture(t, { override: { maxConcurrent: 1 }, download: async (input, { signal }) => {
    started(); await new Promise(resolve => { release = resolve; signal.addEventListener('abort', resolve, { once: true }); });
    throw new DownloadError('Cancelado.', 499);
  } });
  const first = f.post(); await began;
  const response = await f.post(); assert.equal(response.status, 429); assert.ok(response.headers.get('Retry-After'));
  release(); await first;
});
test('CORS permite somente origem explicitamente configurada', async t => {
  const f = await fixture(t, { override: { origins: ['https://baixador-mp3.vercel.app'] } });
  const allowed = await fetch(`${f.base}/api/health`, { headers: { Origin: 'https://baixador-mp3.vercel.app' } });
  assert.equal(allowed.headers.get('Access-Control-Allow-Origin'), 'https://baixador-mp3.vercel.app');
  const blocked = await fetch(`${f.base}/api/health`, { headers: { Origin: 'https://evil.test' } }); assert.equal(blocked.headers.get('Access-Control-Allow-Origin'), null);
  const preflight = await fetch(`${f.base}/api/jobs/test`, { method: 'OPTIONS', headers: { Origin: 'https://baixador-mp3.vercel.app', 'Access-Control-Request-Method': 'DELETE', 'Access-Control-Request-Headers': 'authorization' } });
  assert.match(preflight.headers.get('Access-Control-Allow-Methods'), /DELETE/);
  const sharedPreflight = await fetch(`${f.base}/api/share-mp3`, { method: 'OPTIONS', headers: { Origin: 'https://baixador-mp3.vercel.app', 'Access-Control-Request-Method': 'POST', 'Access-Control-Request-Headers': 'content-type,x-share-token,x-file-name' } });
  assert.match(sharedPreflight.headers.get('Access-Control-Allow-Headers'), /X-Share-Token/i);
});
test('compatibilidade GET usa os mesmos controles', async t => {
  const f = await fixture(t);
  const query = new URLSearchParams({ ...payload, password: 'test-&-senha', thumbnail: 'false' });
  const response = await fetch(`${f.base}/api/download?${query}`); assert.equal(response.status, 200); await response.text();
});
test('capa é aplicada e o link é um argumento isolado, sem shell', () => {
  const args = buildArgs({ ...payload, thumbnail: true, qualidade: '720' }, path.resolve('test'), getConfig());
  assert.ok(args.includes('--embed-thumbnail')); assert.ok(args.includes('--embed-metadata')); assert.equal(args.at(-2), '--'); assert.equal(args.at(-1), payload.url);
});
test('timeout encerra processos e retorna erro identificável', async () => {
  await assert.rejects(run(process.execPath, ['-e', 'setInterval(()=>{},1000)'], { timeoutMs: 150 }), error => error.code === 'TIMEOUT');
});

test('tarefas respondem antes da conversão e compartilham limite com o download antigo', async t => {
  let release;
  const f = await fixture(t, { override: { maxConcurrent: 1, rateLimit: 2 }, download: async (input, { directory, signal }) => {
    await new Promise(resolve => { release = resolve; signal.addEventListener('abort', resolve, { once: true }); });
    const file = path.join(directory, 'demorado.mp3'); await fs.writeFile(file, 'audio'); return file;
  } });
  const created = await f.jobRequest('', { method: 'POST', body: payload });
  assert.equal(created.status, 202);
  const { id } = await created.json();
  for (let index = 0; index < 5; index++) assert.equal((await f.jobRequest(`/${id}`)).status, 200);
  assert.equal((await f.jobRequest(`/${id}/file`)).status, 409);
  assert.equal((await f.post()).status, 429);
  while (!release) await delay(5);
  release();
  assert.equal((await finishedJob(f, id)).status, 'ready');
  const file = await f.jobRequest(`/${id}/file`);
  assert.equal(file.status, 200); assert.equal(await file.text(), 'audio');
  for (let count = 0; count < 50 && (await fs.readdir(f.directory)).length; count++) await delay(10);
  assert.deepEqual(await fs.readdir(f.directory), []);
  assert.equal((await f.jobRequest(`/${id}`)).status, 404);
});

test('tarefas exigem senha em criação, consulta, retirada e cancelamento', async t => {
  const f = await fixture(t);
  assert.equal((await f.jobRequest('', { method: 'POST', body: payload, token: 'errada' })).status, 401);
  assert.equal((await f.jobRequest('', { method: 'POST', body: { url: 'https://127.0.0.1' } })).status, 400);
  const { id } = await (await f.jobRequest('', { method: 'POST', body: payload })).json();
  await finishedJob(f, id);
  for (const [suffix, method] of [[`/${id}`, 'GET'], [`/${id}/file`, 'GET'], [`/${id}`, 'DELETE']]) {
    assert.equal((await f.jobRequest(suffix, { method, token: 'errada' })).status, 401);
  }
  assert.equal((await f.jobRequest(`/${id}`, { method: 'DELETE' })).status, 204);
  assert.deepEqual(await fs.readdir(f.directory), []);
});

test('cancelar uma tarefa interrompe o processo e libera a vaga', async t => {
  let aborted = 0, started = 0;
  const f = await fixture(t, { override: { maxConcurrent: 1 }, download: async (input, { signal, directory }) => {
    await fs.writeFile(path.join(directory, 'parcial.part'), 'partial');
    started++;
    await new Promise(resolve => {
      if (signal.aborted) resolve(); else signal.addEventListener('abort', resolve, { once: true });
    });
    aborted++;
    throw new DownloadError('Cancelado.', 499, 'CANCELLED');
  } });
  for (let index = 0; index < 2; index++) {
    const created = await f.jobRequest('', { method: 'POST', body: payload });
    assert.equal(created.status, 202);
    const { id } = await created.json();
    while (started <= index) await delay(5);
    assert.equal((await f.jobRequest(`/${id}`, { method: 'DELETE' })).status, 204);
    assert.deepEqual(await fs.readdir(f.directory), []);
  }
  assert.equal(aborted, 2);
});

test('arquivos abandonados expiram e a quantidade de tarefas armazenadas é limitada', async t => {
  const f = await fixture(t, { override: { maxConcurrent: 1, jobRetentionMs: 500 } });
  for (let index = 0; index < 3; index++) {
    const { id } = await (await f.jobRequest('', { method: 'POST', body: payload })).json();
    await finishedJob(f, id);
  }
  assert.equal((await f.jobRequest('', { method: 'POST', body: payload })).status, 429);
  for (let count = 0; count < 150 && (await fs.readdir(f.directory)).length; count++) await delay(10);
  assert.deepEqual(await fs.readdir(f.directory), []);
  assert.equal((await f.jobRequest('', { method: 'POST', body: payload })).status, 202);
});

test('falhas das tarefas retornam mensagem pública e limpam os arquivos parciais', async t => {
  const f = await fixture(t, { download: async (input, { directory }) => {
    await fs.writeFile(path.join(directory, 'partial.part'), 'partial');
    throw new DownloadError('A plataforma exige autenticação.', 422, 'PLATFORM_AUTH_REQUIRED');
  } });
  const { id } = await (await f.jobRequest('', { method: 'POST', body: payload })).json();
  const state = await finishedJob(f, id);
  assert.equal(state.status, 'failed'); assert.equal(state.httpStatus, 422);
  assert.equal(state.code, 'PLATFORM_AUTH_REQUIRED');
  assert.deepEqual(await fs.readdir(f.directory), []);
});
