import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { test } from 'node:test';
import { createImpersonating, findProfiles, pickProfile } from '../server/impersonate.js';

const profiles = {
	firefox: [[133, '/bin/curl_firefox133'], [135, '/bin/curl_firefox135'], [160, '/bin/curl_firefox160']],
	chrome: [[131, '/bin/curl_chrome131'], [150, '/bin/curl_chrome150']],
};
const FF = (v) => `Mozilla/5.0 (X11; Linux x86_64; rv:${v}.0) Gecko/20100101 Firefox/${v}.0`;
const CH = (v) => `Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${v}.0.0.0 Safari/537.36`;

test('the profile follows the browser that sent the request', () => {
	assert.equal(pickProfile(profiles, FF(161)), '/bin/curl_firefox160'); // newest not newer than the browser
	assert.equal(pickProfile(profiles, FF(136)), '/bin/curl_firefox135');
	assert.equal(pickProfile(profiles, FF(100)), '/bin/curl_firefox133'); // older than all: the oldest
	assert.equal(pickProfile(profiles, CH(150)), '/bin/curl_chrome150');
	assert.equal(pickProfile(profiles, `${CH(140)} Edg/140.0.0.0`), '/bin/curl_chrome131'); // Edge is Chrome
	for (const ua of ['curl/8.0', '', undefined, 'Mozilla/5.0 (Macintosh) AppleWebKit/605.1.15 Version/18.0 Safari/605.1.15'])
		assert.equal(pickProfile(profiles, ua), null, String(ua)); // nothing to match: the caller falls back
	assert.equal(pickProfile({ firefox: [], chrome: [] }, FF(160)), null);
});

const real = findProfiles();
const bin = real.firefox.at(-1)?.[1] ?? real.chrome.at(-1)?.[1];
const skip = bin ? false : 'no curl-impersonate profiles in PATH';

async function withServer(handler, run) {
	const server = createServer(handler);
	await new Promise((r) => server.listen(0, '127.0.0.1', r));
	const url = new URL(`http://127.0.0.1:${server.address().port}/path?x=1`);
	const imp = createImpersonating({ lookup: (h, o, cb) => cb(null, '127.0.0.1', 4), timeout: 5000 });
	try {
		await run(url, imp);
	} finally {
		server.closeAllConnections();
		server.close();
	}
}

const fetchVia = (imp, url, method, headers = {}, body) =>
	new Promise((resolve, reject) => {
		const up = imp.request(bin, url, method, headers);
		up.on('error', reject);
		up.on('response', (r) => {
			const chunks = [];
			r.on('data', (c) => chunks.push(c));
			r.on('end', () => resolve({ r, body: Buffer.concat(chunks) }));
			r.on('error', reject);
		});
		up.end(body);
	});

// the order Firefox 161 writes them in, measured; curl appending what its
// profile does not name put Cookie, Origin and Content-Type after everything
test('headers leave in the browser’s order, and none it did not send', { skip: real.firefox.length ? false : 'no Firefox profile' }, async () => {
	let names;
	await withServer(
		(req, res) => {
			names = req.rawHeaders.filter((_, i) => i % 2 === 0).map((n) => n.toLowerCase());
			res.end();
		},
		async (url, imp) => {
			// as a fetch() POST reaches the relay: in no particular order
			const headers = { 'sec-fetch-site': 'same-origin', cookie: 'k=v', 'content-type': 'text/plain', origin: 'https://a.test', 'cf-chl': 'x', accept: '*/*', 'sec-fetch-mode': 'cors', referer: 'https://a.test/', 'sec-fetch-dest': 'empty', 'accept-encoding': 'gzip', 'user-agent': FF(161), 'accept-language': 'en' };
			const up = imp.request(real.firefox.at(-1)[1], url, 'POST', headers);
			await new Promise((resolve, reject) => {
				up.on('error', reject);
				up.on('response', (r) => r.resume().on('end', resolve));
				up.end(Buffer.from('abc'));
			});
		},
	);
	// (over plain http curl adds its own upgrade headers; https has none)
	assert.deepEqual(
		names.filter((n) => !['host', 'connection', 'upgrade', 'http2-settings'].includes(n)),
		['user-agent', 'accept', 'accept-language', 'accept-encoding', 'cf-chl', 'content-type', 'content-length', 'origin', 'referer', 'cookie', 'sec-fetch-dest', 'sec-fetch-mode', 'sec-fetch-site', 'te'],
	);
});

test('headers and a binary body arrive as sent; the status and headers come back', { skip }, async () => {
	let seen;
	await withServer(
		(req, res) => {
			const chunks = [];
			req.on('data', (c) => chunks.push(c));
			req.on('end', () => {
				seen = { method: req.method, url: req.url, headers: req.headers, body: Buffer.concat(chunks) };
				res.writeHead(201, { 'x-reply': 'yes', 'set-cookie': ['a=1', 'b=2'] });
				res.end('made');
			});
		},
		async (url, imp) => {
			const payload = Buffer.from([0, 255, 13, 10, 13, 10, 1]);
			const { r, body } = await fetchVia(imp, url, 'PUT', { 'x-custom': 'v', 'content-type': 'application/octet-stream', cookie: 'k=v' }, payload);
			assert.equal(seen.method, 'PUT');
			assert.equal(seen.url, '/path?x=1');
			assert.equal(seen.headers['x-custom'], 'v');
			assert.equal(seen.headers.cookie, 'k=v');
			assert.equal(seen.headers['content-type'], 'application/octet-stream');
			assert.deepEqual(seen.body, payload);
			assert.equal(r.statusCode, 201);
			assert.equal(r.headers['x-reply'], 'yes');
			// both cookies, as two headers
			assert.deepEqual(r.headers['set-cookie'], ['a=1', 'b=2']);
			assert.equal(body.toString(), 'made');
		},
	);
});

test('a POST without a content-type is sent without one', { skip }, async () => {
	let type = 'unset';
	await withServer(
		(req, res) => {
			type = req.headers['content-type'];
			req.resume();
			req.on('end', () => res.end());
		},
		async (url, imp) => {
			await fetchVia(imp, url, 'POST', {}, Buffer.from('raw'));
			assert.equal(type, undefined);
		},
	);
});

test('redirects are handed back, not followed', { skip }, async () => {
	let hits = 0;
	await withServer(
		(req, res) => {
			hits++;
			res.writeHead(302, { location: '/elsewhere' });
			res.end();
		},
		async (url, imp) => {
			const { r } = await fetchVia(imp, url, 'GET');
			assert.equal(r.statusCode, 302);
			assert.equal(r.headers.location, '/elsewhere');
			assert.equal(hits, 1);
		},
	);
});

test('a HEAD has headers and no body', { skip }, async () => {
	await withServer(
		(req, res) => {
			res.writeHead(200, { 'content-length': '5' });
			res.end(req.method === 'HEAD' ? undefined : 'hello');
		},
		async (url, imp) => {
			const { r, body } = await fetchVia(imp, url, 'HEAD');
			assert.equal(r.statusCode, 200);
			assert.equal(r.headers['content-length'], '5');
			assert.equal(body.length, 0);
		},
	);
});

test('a body streams as the server sends it', { skip }, async () => {
	await withServer(
		(req, res) => {
			res.writeHead(200, { 'content-type': 'text/event-stream' });
			res.write('one\n');
			setTimeout(() => res.end('two\n'), 700);
		},
		async (url, imp) => {
			const t0 = Date.now();
			const first = await new Promise((resolve, reject) => {
				const up = imp.request(bin, url, 'GET', {});
				up.on('error', reject);
				up.on('response', (r) => r.once('data', (c) => resolve({ at: Date.now() - t0, c: c.toString() })));
				up.end();
			});
			assert.equal(first.c, 'one\n');
			assert.ok(first.at < 600, `first chunk after ${first.at}ms, the server was still holding the response open`);
		},
	);
});

test('destroy stops the curl process', { skip }, async () => {
	let closed;
	const gone = new Promise((r) => (closed = r));
	await withServer(
		(req, res) => {
			res.writeHead(200);
			res.write('x');
			res.on('close', closed);
		},
		async (url, imp) => {
			const up = imp.request(bin, url, 'GET', {});
			await new Promise((resolve, reject) => {
				up.on('error', reject);
				up.on('response', resolve);
				up.end();
			});
			up.destroy();
			await Promise.race([gone, new Promise((_, rej) => setTimeout(() => rej(new Error('server connection stayed open')), 3000))]);
		},
	);
});

test('a name the relay refuses is not fetched', { skip }, async () => {
	const imp = createImpersonating({
		lookup: (h, o, cb) => cb(Object.assign(new Error('refusing private address'), { code: 'EDYPRIVATE' })),
		timeout: 3000,
	});
	await assert.rejects(fetchVia(imp, new URL('http://internal.test/'), 'GET'), { code: 'EDYPRIVATE' });
});

test('more requests than slots all finish, one batch after another', { skip }, async () => {
	await withServer(
		(req, res) => setTimeout(() => res.end('ok'), 50),
		async (url, imp) => {
			const small = createImpersonating({ lookup: (h, o, cb) => cb(null, '127.0.0.1', 4), timeout: 5000, concurrency: 2 });
			const all = await Promise.all(Array.from({ length: 7 }, () => fetchVia(small, url, 'GET')));
			assert.deepEqual(all.map((x) => x.body.toString()), Array(7).fill('ok'));
		},
	);
});
