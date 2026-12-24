import assert from 'node:assert/strict';
import { createServer, get as httpGet } from 'node:http';
import { test } from 'node:test';
import { gzipSync } from 'node:zlib';
import { dynamo } from '../server/index.js';
import { createTransport } from '../src/sw/transport.js';

const listen = (server) => new Promise((r) => server.listen(0, '127.0.0.1', () => r(server.address().port)));

test('relay over http and over the mux', async () => {
	const big = 'x'.repeat(300000);
	const upstream = createServer((req, res) => {
		if (req.url === '/gz') {
			res.writeHead(200, { 'content-type': 'text/plain', 'content-encoding': 'gzip', 'set-cookie': 'a=1' });
			return res.end(gzipSync(Buffer.from(`hello ${req.headers.cookie ?? ''}`)));
		}
		if (req.url === '/redirect') {
			res.writeHead(302, { location: '/gz' });
			return res.end();
		}
		if (req.url === '/big') return res.end(big);
		if (req.method === 'POST') {
			let b = '';
			req.on('data', (c) => (b += c));
			return req.on('end', () => res.end(`got ${b}`));
		}
		res.end('ok');
	});
	const up = await listen(upstream);
	const dy = dynamo({ allowPrivate: true });
	const proxy = createServer((req, res) => dy.handle(req, res) || res.writeHead(404).end());
	proxy.on('upgrade', (req, socket, head) => dy.upgrade(req, socket, head) || socket.destroy());
	const port = await listen(proxy);
	const base = `127.0.0.1:${port}/dynamo/`;
	const target = (p) => `http://127.0.0.1:${up}${p}`;

	for (const mode of ['http', 'mux']) {
		const t = createTransport({ relay: `http://${base}r`, mux: `ws://${base}m`, mode });
		const get = (p, extra = {}) => t.request(target(p), { method: 'GET', keyed: [['cookie', 'c=2']], loose: [], cache: 'no-store', ...extra });
		const r = await get('/gz');
		assert.equal(r.status, 200, mode);
		assert.equal(new TextDecoder().decode(await r.arrayBuffer()), 'hello c=2', mode);
		assert.ok(r.headers.some(([k, v]) => k.toLowerCase() === 'set-cookie' && v === 'a=1'), `${mode} set-cookie`);
		const red = await get('/redirect');
		assert.equal(red.status, 302, `${mode} redirects come back as they are`);
		const b = await get('/big');
		assert.equal((await b.arrayBuffer()).byteLength, big.length, `${mode} big body`);
		const post = await t.request(target('/post'), { method: 'POST', keyed: [], loose: [], body: new TextEncoder().encode('abc').buffer, cache: 'no-store' });
		assert.equal(new TextDecoder().decode(await post.arrayBuffer()), 'got abc', `${mode} post`);
		// many at once
		const all = await Promise.all(Array.from({ length: 40 }, () => get('/')));
		for (const x of all) assert.equal(new TextDecoder().decode(await x.arrayBuffer()), 'ok');
		t.close();
	}
	dy.close();
	proxy.closeAllConnections();
	proxy.close();
	upstream.close();
});

test('upstream response headers over 16 KB get through', async (t) => {
	const csp = `default-src ${'a'.repeat(40000)}`;
	const upstream = createServer((req, res) => res.writeHead(200, { 'content-security-policy': csp }).end('ok'));
	const up = await listen(upstream);
	const dy = dynamo({ allowPrivate: true });
	const proxy = createServer((req, res) => dy.handle(req, res) || res.writeHead(404).end());
	const port = await listen(proxy);
	t.after(() => {
		dy.close();
		proxy.close();
		upstream.close();
	});
	const url = `http://127.0.0.1:${port}/dynamo/r?u=${encodeURIComponent(`http://127.0.0.1:${up}/`)}`;
	// (the relay repeats them in x-dy-h, so this client needs the room too)
	const r = await new Promise((resolve, reject) => httpGet(url, { maxHeaderSize: 1 << 20 }, resolve).on('error', reject));
	assert.equal(r.statusCode, 200);
	assert.ok(decodeURIComponent(r.headers['x-dy-h']).includes(csp));
	r.resume();
});

test('private addresses are refused by default', async () => {
	const dy = dynamo();
	const proxy = createServer((req, res) => dy.handle(req, res) || res.writeHead(404).end());
	const port = await listen(proxy);
	const r = await fetch(`http://127.0.0.1:${port}/dynamo/r?u=${encodeURIComponent('http://127.0.0.1:1/')}`);
	assert.equal(r.status, 403);
	dy.close();
	proxy.close();
});

// <object> and <embed> never reach a service worker: answering them with the
// page that registers one and reloads looped for ever
test('a document for object or embed is served inert, not the register-and-reload page', async (t) => {
	const upstream = createServer((req, res) => {
		res.writeHead(200, { 'content-type': 'text/html' });
		res.end('<!doctype html><a href="http://other.example/x">x</a><img src="/i.png"><p>inside</p>');
	});
	const up = await listen(upstream);
	const dy = dynamo({ allowPrivate: true });
	const proxy = createServer((req, res) => dy.handle(req, res) || res.writeHead(404).end());
	const port = await listen(proxy);
	t.after(() => {
		dy.close();
		for (const s of [proxy, upstream]) {
			s.closeAllConnections();
			s.close();
		}
	});
	// (fetch() writes Sec-Fetch-Mode itself)
	const get = (dest) =>
		new Promise((resolve, reject) => {
			httpGet(`http://127.0.0.1:${port}/dynamo/~/http:127.0.0.1:${up}/`, { headers: { 'sec-fetch-mode': 'navigate', 'sec-fetch-dest': dest } }, (res) => {
				let text = '';
				res.setEncoding('utf8').on('data', (d) => (text += d)).on('end', () => resolve({ headers: res.headers, text }));
			}).on('error', reject);
		});
	assert.match((await get('document')).text, /serviceWorker\.register/);
	for (const dest of ['object', 'embed']) {
		const r = await get(dest);
		const html = r.text;
		assert.match(html, /<p>inside<\/p>/, dest);
		assert.doesNotMatch(html, /serviceWorker|href="http:\/\/other|dynamo\.invalid/, dest);
		assert.match(html, /href="\/dynamo\/~\/http:other\.example\/x"/, dest);
		assert.match(r.headers['content-security-policy'], /script-src 'none'/, dest);
	}
});
