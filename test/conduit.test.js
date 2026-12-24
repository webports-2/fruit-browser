import assert from 'node:assert/strict';
import { createServer as createNetServer } from 'node:net';
import { createServer, request as httpRequest } from 'node:http';
import { randomBytes } from 'node:crypto';
import { test } from 'node:test';
import { Worker } from 'node:worker_threads';
import { dynamo } from '../server/index.js';
import { buildPacket, buildInfo, parsePacket } from '../server/wisp.js';

const listen = (s) => new Promise((r) => s.listen(0, '127.0.0.1', () => r(s.address().port)));

// A tiny WebSocket frame reader/writer for raw sockets.
// Server frames are unmasked; client frames must be masked.

function createFrameReader(socket, initialHead) {
	let buf = initialHead?.length ? Buffer.from(initialHead) : Buffer.alloc(0);
	const waiters = [];

	function tryParse() {
		while (waiters.length && buf.length >= 2) {
			let len = buf[1] & 0x7f;
			let off = 2;
			if (len === 126) {
				if (buf.length < 4) return;
				len = buf.readUInt16BE(2);
				off = 4;
			} else if (len === 127) {
				if (buf.length < 10) return;
				len = Number(buf.readBigUInt64BE(2));
				off = 10;
			}
			if (buf.length < off + len) return;
			const payload = Buffer.from(buf.subarray(off, off + len));
			buf = buf.subarray(off + len);
			waiters.shift()(payload);
		}
	}

	socket.on('data', (chunk) => {
		buf = Buffer.concat([buf, chunk]);
		tryParse();
	});

	return {
		read() {
			return new Promise((resolve) => {
				waiters.push(resolve);
				tryParse();
			});
		},
	};
}

function maskedFrame(data) {
	const len = data.length;
	const mask = randomBytes(4);
	let header;
	if (len < 126) {
		header = Buffer.alloc(6);
		header[0] = 0x82;
		header[1] = 0x80 | len;
		mask.copy(header, 2);
	} else if (len < 65536) {
		header = Buffer.alloc(8);
		header[0] = 0x82;
		header[1] = 0x80 | 126;
		header.writeUInt16BE(len, 2);
		mask.copy(header, 4);
	} else {
		header = Buffer.alloc(14);
		header[0] = 0x82;
		header[1] = 0x80 | 127;
		header.writeBigUInt64BE(BigInt(len), 2);
		mask.copy(header, 10);
	}
	const masked = Buffer.alloc(data.length);
	for (let i = 0; i < data.length; i++) masked[i] = data[i] ^ mask[i & 3];
	return Buffer.concat([header, masked]);
}

function wsUpgrade(port, path) {
	const key = randomBytes(16).toString('base64');
	return new Promise((resolve, reject) => {
		const req = httpRequest({
			host: '127.0.0.1',
			port,
			path,
			headers: {
				Upgrade: 'websocket',
				Connection: 'Upgrade',
				'Sec-WebSocket-Version': '13',
				'Sec-WebSocket-Key': key,
			},
		});
		req.on('upgrade', (res, socket, head) => resolve({ res, socket, head }));
		req.on('error', reject);
		req.end();
	});
}

test('end-to-end: Wisp v2 through dynamo server relays TCP', async () => {
	// echo server
	const echo = createNetServer((sock) => sock.pipe(sock));
	const echoPort = await listen(echo);

	// dynamo server
	const dy = dynamo({ allowPrivate: true });
	const server = createServer((req, res) => dy.handle(req, res) || res.writeHead(404).end());
	server.on('upgrade', (req, socket, head) => dy.upgrade(req, socket, head) || socket.destroy());
	const port = await listen(server);

	const { socket, head } = await wsUpgrade(port, `${dy.base}c`);
	const reader = createFrameReader(socket, head);

	// Read server INFO
	const info = parsePacket(await reader.read());
	assert.equal(info.type, 0x05, 'first packet is INFO');

	// Send client INFO
	socket.write(maskedFrame(buildInfo()));

	// Read CONTINUE on stream 0
	const cont = parsePacket(await reader.read());
	assert.equal(cont.type, 0x03, 'second packet is CONTINUE');
	assert.equal(cont.streamId, 0);

	// CONNECT to echo server
	const connectPayload = Buffer.alloc(3 + 9);
	connectPayload[0] = 0x01; // TCP
	connectPayload.writeUInt16LE(echoPort, 1);
	connectPayload.write('127.0.0.1', 3);
	socket.write(maskedFrame(buildPacket(0x01, 1, connectPayload)));

	// Read CONTINUE for stream 1
	const cont2 = parsePacket(await reader.read());
	assert.equal(cont2.type, 0x03, 'CONTINUE for stream 1');
	assert.equal(cont2.streamId, 1);

	// Send DATA
	socket.write(maskedFrame(buildPacket(0x02, 1, Buffer.from('hello conduit'))));

	// Read echoed DATA
	const data = parsePacket(await reader.read());
	assert.equal(data.type, 0x02, 'echoed DATA');
	assert.equal(data.streamId, 1);
	assert.deepEqual(data.payload, Buffer.from('hello conduit'));

	// send a WebSocket close frame before destroying, so the wisp server
	// cleans up its TCP connections to the echo server
	const closeFrame = Buffer.alloc(6);
	closeFrame[0] = 0x88; // FIN + close
	closeFrame[1] = 0x80; // masked, 0 payload
	const closeMask = randomBytes(4);
	closeMask.copy(closeFrame, 2);
	socket.write(closeFrame);
	await new Promise((r) => setTimeout(r, 50));
	socket.destroy();
	dy.close();
	await new Promise((r) => server.close(r));
	await new Promise((r) => echo.close(r));
});

// a request reaches its port once the port is linked
const tick = () => new Promise((r) => setImmediate(r));

test('conduit SW transport: createConduitTransport wraps port messages', async () => {
	const { createConduitTransport } = await import('../src/conduit/index.js');

	// mock MessagePort
	const port = {
		onmessage: null,
		posted: [],
		postMessage(msg, transfer) {
			this.posted.push({ msg, transfer });
		},
	};

	const t = createConduitTransport(async () => port);

	// fire a request
	const p = t.request('https://example.com', {
		method: 'GET',
		keyed: [['accept', '*/*']],
		loose: [],
		body: undefined,
		cache: 'default',
	});
	await tick();

	assert.equal(port.posted.length, 1);
	const sent = port.posted[0].msg;
	assert.equal(sent.type, 'fetch');
	assert.equal(sent.url, 'https://example.com');
	assert.equal(sent.method, 'GET');

	// simulate the SharedWorker: the head, then the body in pieces
	const chunk = (s) => new TextEncoder().encode(s).buffer;
	port.onmessage({ data: { type: 'fetch-res', id: sent.id, status: 200, statusText: 'OK', headers: [['content-type', 'text/plain']] } });

	const res = await p;
	assert.equal(res.status, 200);
	assert.equal(res.statusText, 'OK');
	assert.deepEqual(res.headers, [['content-type', 'text/plain']]);
	assert.ok(res.body instanceof ReadableStream, 'body is a ReadableStream');

	// a piece is readable while the response is still open
	const reader = res.body.getReader();
	port.onmessage({ data: { type: 'fetch-chunk', id: sent.id, chunk: chunk('hel') } });
	const first = await reader.read();
	assert.equal(new TextDecoder().decode(first.value), 'hel');
	assert.equal(first.done, false);

	port.onmessage({ data: { type: 'fetch-chunk', id: sent.id, chunk: chunk('lo') } });
	port.onmessage({ data: { type: 'fetch-end', id: sent.id } });
	assert.equal(new TextDecoder().decode((await reader.read()).value), 'lo');
	assert.ok((await reader.read()).done, 'stream closes at fetch-end');

	t.close();
});

test('conduit SW transport: once the page holding the port has left, new requests take another and running ones finish', async () => {
	const { createConduitTransport } = await import('../src/conduit/index.js');
	const fake = () => ({
		onmessage: null,
		posted: [],
		closed: false,
		postMessage(msg) {
			this.posted.push(msg);
		},
		close() {
			this.closed = true;
		},
		say(data) {
			this.onmessage({ data });
		},
	});
	const ports = [fake(), fake()];
	let linked = 0;
	let gone = false;
	const t = createConduitTransport(async () => ports[linked++], { left: async () => gone });
	const get = () => t.request('https://example.com', { method: 'GET', keyed: [], loose: [], body: undefined, cache: 'default' });
	const head = (port) => port.say({ type: 'fetch-res', id: port.posted.at(-1).id, status: 200, statusText: '', headers: [] });

	const first = get();
	await tick();
	head(ports[0]);
	const running = await first;
	gone = true;

	const second = get();
	await tick();
	assert.equal(linked, 2);
	assert.equal(ports[0].closed, false, 'still streaming');
	head(ports[1]);
	await second;

	const id = ports[0].posted.at(-1).id;
	ports[0].say({ type: 'fetch-chunk', id, chunk: new TextEncoder().encode('ok').buffer });
	ports[0].say({ type: 'fetch-end', id });
	assert.equal(new TextDecoder().decode(await running.arrayBuffer()), 'ok');
	assert.equal(ports[0].closed, true);
	t.close();
});

test('conduit SW transport: arrayBuffer() collects the streamed body', async () => {
	const { createConduitTransport } = await import('../src/conduit/index.js');
	const port = { onmessage: null, posted: [], postMessage(msg) { this.posted.push(msg); } };
	const t = createConduitTransport(async () => port);
	const p = t.request('https://example.com', { method: 'GET', keyed: [], loose: [], body: undefined, cache: 'default' });
	await tick();
	const id = port.posted[0].id;
	const enc = (s) => new TextEncoder().encode(s).buffer;
	port.onmessage({ data: { type: 'fetch-res', id, status: 200, statusText: '', headers: [] } });
	const res = await p;
	port.onmessage({ data: { type: 'fetch-chunk', id, chunk: enc('ab') } });
	port.onmessage({ data: { type: 'fetch-chunk', id, chunk: enc('cd') } });
	port.onmessage({ data: { type: 'fetch-end', id } });
	assert.equal(new TextDecoder().decode(await res.arrayBuffer()), 'abcd');
	t.close();
});

test('conduit SW transport: a failure mid-body errors the stream', async () => {
	const { createConduitTransport } = await import('../src/conduit/index.js');
	const port = { onmessage: null, posted: [], postMessage(msg) { this.posted.push(msg); } };
	const t = createConduitTransport(async () => port);
	const p = t.request('https://example.com', { method: 'GET', keyed: [], loose: [], body: undefined, cache: 'default' });
	await tick();
	const id = port.posted[0].id;
	port.onmessage({ data: { type: 'fetch-res', id, status: 200, statusText: '', headers: [] } });
	const res = await p;
	const reader = res.body.getReader();
	port.onmessage({ data: { type: 'fetch-chunk', id, chunk: new TextEncoder().encode('x').buffer } });
	assert.equal(new TextDecoder().decode((await reader.read()).value), 'x');
	// what was already read stays read; the rest of the body is an error
	port.onmessage({ data: { type: 'fetch-error', id, error: 'connection reset' } });
	await assert.rejects(reader.read(), { message: 'connection reset' });
	t.close();
});

test('conduit SW transport: cancelling the body tells the worker to stop', async () => {
	const { createConduitTransport } = await import('../src/conduit/index.js');
	const port = { onmessage: null, posted: [], postMessage(msg) { this.posted.push(msg); } };
	const t = createConduitTransport(async () => port);
	const p = t.request('https://example.com', { method: 'GET', keyed: [], loose: [], body: undefined, cache: 'default' });
	await tick();
	const id = port.posted[0].id;
	port.onmessage({ data: { type: 'fetch-res', id, status: 200, statusText: '', headers: [] } });
	const res = await p;
	await res.body.cancel();
	assert.deepEqual(port.posted.at(-1), { type: 'fetch-cancel', id });
	// what the worker had in flight is dropped, not delivered to a closed stream
	port.onmessage({ data: { type: 'fetch-chunk', id, chunk: new ArrayBuffer(1) } });
	t.close();
});

test('conduit SW transport: abort after the head errors the body and cancels', async () => {
	const { createConduitTransport } = await import('../src/conduit/index.js');
	const port = { onmessage: null, posted: [], postMessage(msg) { this.posted.push(msg); } };
	const t = createConduitTransport(async () => port);
	const ac = new AbortController();
	const p = t.request('https://example.com', { method: 'GET', keyed: [], loose: [], body: undefined, cache: 'default', signal: ac.signal });
	await tick();
	const id = port.posted[0].id;
	port.onmessage({ data: { type: 'fetch-res', id, status: 200, statusText: '', headers: [] } });
	const res = await p;
	const reader = res.body.getReader();
	ac.abort();
	await assert.rejects(reader.read(), { name: 'AbortError' });
	assert.deepEqual(port.posted.at(-1), { type: 'fetch-cancel', id });
	t.close();
});

test('conduit SW transport: error response rejects', async () => {
	const { createConduitTransport } = await import('../src/conduit/index.js');
	const port = {
		onmessage: null,
		posted: [],
		postMessage(msg) { this.posted.push(msg); },
	};
	const t = createConduitTransport(async () => port);

	const p = t.request('https://fail.test', {
		method: 'GET',
		keyed: [],
		loose: [],
		body: undefined,
		cache: 'default',
	});
	await tick();

	const id = port.posted[0].id;
	port.onmessage({ data: { type: 'fetch-res', id, error: 'network failure' } });

	await assert.rejects(p, { message: 'network failure' });
	t.close();
});

test('conduit SW transport: pre-aborted signal rejects immediately', async () => {
	const { createConduitTransport } = await import('../src/conduit/index.js');
	const port = { onmessage: null, postMessage() {} };
	const t = createConduitTransport(async () => port);
	const ac = new AbortController();
	ac.abort();
	const p = t.request('https://example.com', {
		method: 'GET', keyed: [], loose: [], body: undefined, cache: 'default',
		signal: ac.signal,
	});
	await assert.rejects(p, { name: 'AbortError' });
	t.close();
});

test('conduit SW transport: abort signal rejects', async () => {
	const { createConduitTransport } = await import('../src/conduit/index.js');
	const port = { onmessage: null, postMessage() {} };
	const t = createConduitTransport(async () => port);

	const ac = new AbortController();
	const p = t.request('https://example.com', {
		method: 'GET',
		keyed: [],
		loose: [],
		body: undefined,
		cache: 'default',
		signal: ac.signal,
	});
	await tick();

	ac.abort();
	await assert.rejects(p, { name: 'AbortError' });
	t.close();
});

// Epoxy is optional; its HTTP/1.1 pool keeps connections the server has closed
let epoxyModule;
try {
	epoxyModule = import.meta.resolve('@mercuryworkshop/epoxy-tls/epoxy-bundled');
} catch {}
let libcurlModule;
try {
	libcurlModule = import.meta.resolve('libcurl.js/bundled');
} catch {}

// what libcurl.js (built for browsers only) looks for, in place of Node's own
const BROWSER_WORKER = `globalThis.importScripts = () => {};
	globalThis.location = new URL('file:///worker.js');
	Object.defineProperty(globalThis, 'process', { value: undefined });`;

/** the SharedWorker on a thread of its own (neither client lets go of the loop), talking to a dynamo server */
async function conduitWorker(t, client, module, upstream) {
	const dy = dynamo({ allowPrivate: true });
	const upgraded = [];
	const proxy = createServer((q, s) => dy.handle(q, s)).on('upgrade', (q, s, h) => {
		upgraded.push(s);
		if (!dy.upgrade(q, s, h)) s.destroy();
	});
	const [proxyPort, port] = [await listen(proxy), await listen(upstream)];
	const thread = new Worker(
		`const { parentPort, workerData } = require('node:worker_threads');
		globalThis.self = globalThis;
		${client === 'libcurl' ? BROWSER_WORKER : ''}
		import(workerData).then(() => self.onconnect({ ports: [{ postMessage: (m, t) => parentPort.postMessage(m, t), set onmessage(f) { parentPort.on('message', (data) => f({ data })); }, start() {} }] }));`,
		{ eval: true, workerData: new URL('../src/conduit/worker.js', import.meta.url).href },
	);
	await new Promise((r) => thread.once('online', r));
	t.after(async () => {
		await thread.terminate();
		for (const s of [proxy, upstream]) {
			s.closeAllConnections();
			s.close();
		}
		for (const s of upgraded) s.destroy();
	});
	thread.postMessage({ type: 'init', config: { client, module, wisp: `ws://127.0.0.1:${proxyPort}/dynamo/c` } });
	let id = 0;
	/** one request: its status, headers and whole body */
	return (path, init) =>
		new Promise((resolve, reject) => {
			const mine = ++id;
			let head;
			let body = '';
			const timer = setTimeout(() => reject(new Error(`${path} got no answer`)), 3000);
			const done = (settle, value) => {
				clearTimeout(timer);
				settle(value);
			};
			thread.removeAllListeners('message').on('message', (data) => {
				if (data.id !== mine) return;
				if (data.error) done(reject, new Error(data.error));
				else if (data.type === 'fetch-res') head = data;
				else if (data.type === 'fetch-chunk') body += Buffer.from(data.chunk);
				else if (data.type === 'fetch-end') done(resolve, { status: head.status, headers: head.headers, body });
			});
			thread.postMessage({ type: 'fetch', id: mine, url: `http://127.0.0.1:${port}${path}`, ...init });
		});
}

for (const [client, module] of [['epoxy', epoxyModule], ['libcurl', libcurlModule]])
	test(`${client}: a request after the server has dropped an idle connection is answered`, { skip: !module, timeout: 10000 }, async (t) => {
		const upstream = createServer((q, s) => s.end(q.url));
		upstream.keepAliveTimeout = 100;
		const dropped = new Promise((r) => upstream.once('connection', (s) => s.once('close', r)));
		const get = await conduitWorker(t, client, module, upstream);

		await get('/first');
		await dropped;
		await new Promise((r) => setTimeout(r, 50));
		assert.equal((await get('/second')).body, '/second');
	});

test('libcurl: HEAD, bodies, redirects, 304 and a cut-off response', { skip: !libcurlModule, timeout: 20000 }, async (t) => {
	const upstream = createServer((req, res) => {
		let sent = '';
		req.on('data', (c) => (sent += c));
		req.on('end', () => {
			if (req.url === '/304') return res.writeHead(304).end();
			if (req.url === '/redirect') return res.writeHead(302, { location: '/x', 'set-cookie': ['a=1', 'b=2'] }).end();
			if (req.url === '/cut') {
				res.writeHead(200, { 'content-length': 100 });
				return res.write('part', () => res.socket.destroy());
			}
			res.writeHead(200, { 'content-length': Buffer.byteLength(req.method + sent) }).end(req.method + sent);
		});
	});
	const get = await conduitWorker(t, 'libcurl', libcurlModule, upstream);

	const head = await get('/', { method: 'HEAD' });
	assert.deepEqual([head.status, head.body], [200, '']);
	assert.equal((await get('/', { method: 'POST', body: new TextEncoder().encode('abc').buffer })).body, 'POSTabc');
	assert.equal((await get('/', { method: 'POST' })).body, 'POST');
	assert.equal((await get('/304')).status, 304);
	const redirect = await get('/redirect');
	assert.equal(redirect.status, 302, 'redirects are not followed');
	assert.deepEqual(redirect.headers.filter(([k]) => k === 'set-cookie').map(([, v]) => v), ['a=1', 'b=2']);
	await assert.rejects(get('/cut'), /partial file/, 'a body cut short is an error, not a short body');
});
