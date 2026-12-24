import assert from 'node:assert/strict';
import { test } from 'node:test';
import { parsePacket, buildPacket, buildInfo, buildContinue, buildClose, parseConnect } from '../server/wisp.js';

test('buildPacket + parsePacket roundtrip for DATA', () => {
	const payload = Buffer.from('hello');
	const pkt = buildPacket(0x02, 42, payload);
	const parsed = parsePacket(pkt);
	assert.equal(parsed.type, 0x02);
	assert.equal(parsed.streamId, 42);
	assert.deepEqual(parsed.payload, payload);
});

test('parsePacket returns null for short buffer', () => {
	assert.equal(parsePacket(Buffer.alloc(4)), null);
});

test('buildInfo produces valid v2 INFO on stream 0', () => {
	const pkt = parsePacket(buildInfo());
	assert.equal(pkt.type, 0x05);
	assert.equal(pkt.streamId, 0);
	assert.equal(pkt.payload[0], 2); // major
	assert.equal(pkt.payload[1], 0); // minor
});

test('buildContinue encodes buffer_remaining as u32 LE', () => {
	const pkt = parsePacket(buildContinue(7, 128));
	assert.equal(pkt.type, 0x03);
	assert.equal(pkt.streamId, 7);
	assert.equal(pkt.payload.readUInt32LE(0), 128);
});

test('buildClose encodes reason byte', () => {
	const pkt = parsePacket(buildClose(3, 0x44));
	assert.equal(pkt.type, 0x04);
	assert.equal(pkt.streamId, 3);
	assert.equal(pkt.payload[0], 0x44);
});

test('parseConnect extracts stream_type, port, hostname', () => {
	const buf = Buffer.alloc(3 + 11);
	buf[0] = 0x01; // TCP
	buf.writeUInt16LE(443, 1);
	buf.write('example.com', 3);
	const info = parseConnect(buf);
	assert.equal(info.streamType, 0x01);
	assert.equal(info.port, 443);
	assert.equal(info.hostname, 'example.com');
});

test('parseConnect returns null for too-short payload', () => {
	assert.equal(parseConnect(Buffer.alloc(2)), null);
});

import { createServer } from 'node:net';
import { createServer as createHttpServer, request as httpRequest } from 'node:http';
import { randomBytes } from 'node:crypto';
import { serveWisp } from '../server/wisp.js';
import { dynamo } from '../server/index.js';

const listen = (server) => new Promise((r) => server.listen(0, '127.0.0.1', () => r(server.address().port)));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function mockWs() {
	const ws = {
		sent: [],
		closed: false,
		send: (buf) => ws.sent.push(Buffer.from(buf)),
		onmessage: null,
		onclose: null,
		close: () => {
			ws.closed = true;
			ws.onclose?.();
		},
	};
	return ws;
}

function connectPkt(id, host, port) {
	const p = Buffer.alloc(3 + Buffer.byteLength(host));
	p[0] = 0x01;
	p.writeUInt16LE(port, 1);
	p.write(host, 3);
	return buildPacket(0x01, id, p);
}

test('serveWisp: v2 handshake sends INFO then CONTINUE after client INFO', () => {
	const ws = mockWs();
	serveWisp(ws, { allowPrivate: true, timeout: 5000 });
	assert.equal(ws.sent.length, 1);
	const info = parsePacket(ws.sent[0]);
	assert.equal(info.type, 0x05);
	assert.equal(info.streamId, 0);

	ws.onmessage(buildInfo());
	assert.equal(ws.sent.length, 2);
	const cont = parsePacket(ws.sent[1]);
	assert.equal(cont.type, 0x03);
	assert.equal(cont.streamId, 0);
	assert.equal(cont.payload.readUInt32LE(0), 128);
	ws.close();
});

test('serveWisp: CONNECT to local echo server relays DATA', async () => {
	const echo = createServer((sock) => sock.pipe(sock));
	const echoPort = await listen(echo);
	const ws = mockWs();
	serveWisp(ws, { allowPrivate: true, timeout: 5000 });
	ws.onmessage(buildInfo());
	ws.sent.length = 0;

	ws.onmessage(connectPkt(1, '127.0.0.1', echoPort));
	await sleep(100);
	assert.ok(
		ws.sent.find((b) => parsePacket(b).type === 0x03 && parsePacket(b).streamId === 1),
		'should receive CONTINUE for stream 1',
	);

	ws.sent.length = 0;
	ws.onmessage(buildPacket(0x02, 1, Buffer.from('ping')));
	await sleep(100);
	const data = ws.sent.find((b) => parsePacket(b).type === 0x02 && parsePacket(b).streamId === 1);
	assert.ok(data, 'should receive echoed DATA');
	assert.deepEqual(parsePacket(data).payload, Buffer.from('ping'));

	ws.onmessage(buildClose(1, 0x02));
	ws.close();
	echo.close();
});

test('serveWisp: CONNECT with invalid hostname sends CLOSE 0x41', () => {
	const ws = mockWs();
	serveWisp(ws, { allowPrivate: true, timeout: 5000 });
	ws.onmessage(buildInfo());
	ws.sent.length = 0;

	const bad = Buffer.alloc(3);
	bad[0] = 0x01;
	bad.writeUInt16LE(80, 1);
	ws.onmessage(buildPacket(0x01, 1, bad));
	ws.onmessage(connectPkt(2, '0x7f000001', 80));

	const closes = ws.sent.filter((b) => parsePacket(b).type === 0x04);
	assert.equal(closes.length, 2);
	for (const c of closes) assert.equal(parsePacket(c).payload[0], 0x41);
});

test('serveWisp: private IP blocked when allowPrivate is false', async () => {
	const ws = mockWs();
	serveWisp(ws, { allowPrivate: false, timeout: 5000 });
	ws.onmessage(buildInfo());
	ws.sent.length = 0;

	ws.onmessage(connectPkt(1, '127.0.0.1', 80));
	await sleep(50);
	const close = ws.sent.find((b) => parsePacket(b).type === 0x04 && parsePacket(b).streamId === 1);
	assert.ok(close, 'should close stream');
	const reason = parsePacket(close).payload[0];
	assert.ok(reason === 0x48 || reason === 0x42, `expected BLOCKED or UNREACHABLE, got 0x${reason.toString(16)}`);
});

test('serveWisp: filter can block a stream', () => {
	const ws = mockWs();
	serveWisp(ws, { allowPrivate: true, filter: (u) => u.hostname !== 'blocked.test', timeout: 5000 });
	ws.onmessage(buildInfo());
	ws.sent.length = 0;
	ws.onmessage(connectPkt(1, 'blocked.test', 443));
	const close = ws.sent.find((b) => parsePacket(b).type === 0x04);
	assert.equal(parsePacket(close).payload[0], 0x48);
	ws.close();
});

test('serveWisp: max streams enforced', () => {
	const ws = mockWs();
	// a lookup that never answers keeps sockets pending without touching the network
	serveWisp(ws, { allowPrivate: true, lookup: () => {}, timeout: 5000 });
	ws.onmessage(buildInfo());
	ws.sent.length = 0;

	for (let i = 1; i <= 2049; i++) ws.onmessage(connectPkt(i, 'example.com', 80));

	const closes = ws.sent.filter((b) => parsePacket(b).type === 0x04 && parsePacket(b).payload[0] === 0x48);
	assert.equal(closes.length, 1, 'exactly the 2049th stream is rejected');
	assert.equal(parsePacket(closes[0]).streamId, 2049);
	ws.close();
});

test('wisp endpoint accepts upgrade at /dynamo/c and speaks Wisp', async () => {
	const dy = dynamo({ allowPrivate: true });
	const server = createHttpServer((req, res) => dy.handle(req, res) || res.writeHead(404).end());
	server.on('upgrade', (req, socket, head) => dy.upgrade(req, socket, head) || socket.destroy());
	const port = await listen(server);

	const res = await new Promise((resolve) => {
		const req = httpRequest({
			host: '127.0.0.1',
			port,
			path: `${dy.base}c`,
			headers: {
				Upgrade: 'websocket',
				Connection: 'Upgrade',
				'Sec-WebSocket-Version': '13',
				'Sec-WebSocket-Key': randomBytes(16).toString('base64'),
			},
		});
		req.on('upgrade', (res, socket, head) => resolve({ res, socket, head }));
		req.on('error', (error) => resolve({ error }));
		req.end();
	});

	assert.ok(res.socket, 'upgrade should succeed');
	assert.equal(res.res.statusCode, 101);
	// first server frame is an unmasked binary frame carrying the Wisp INFO packet
	const first = res.head.length ? res.head : await new Promise((r) => res.socket.once('data', r));
	assert.equal(first[0] & 0x0f, 0x2);
	assert.equal(first[1], 7);
	const info = parsePacket(first.subarray(2, 9));
	assert.equal(info.type, 0x05);
	assert.deepEqual([...info.payload], [2, 0]);

	res.socket.destroy();
	dy.close();
	server.close();
});

test('wisp endpoint selects the subprotocol the client offers (browsers fail the socket otherwise)', async () => {
	const dy = dynamo({ allowPrivate: true });
	const server = createHttpServer((req, res) => dy.handle(req, res) || res.writeHead(404).end());
	server.on('upgrade', (req, socket, head) => dy.upgrade(req, socket, head) || socket.destroy());
	const port = await listen(server);
	const ws = new WebSocket(`ws://127.0.0.1:${port}${dy.base}c`, ['wisp-v1', 'wisp-v2']);
	const outcome = await new Promise((resolve) => {
		ws.onopen = () => resolve(ws.protocol);
		ws.onerror = () => resolve('failed');
	});
	assert.equal(outcome, 'wisp-v2');
	ws.close();
	dy.close();
	server.close();
});

test('serveWisp: IPv6 and mapped private literals blocked when allowPrivate is false', () => {
	const ws = mockWs();
	serveWisp(ws, { allowPrivate: false, isPrivate: (ip) => ip === '::1' || ip === '::ffff:127.0.0.1' || ip.startsWith('fd'), timeout: 5000 });
	ws.onmessage(buildInfo());
	ws.sent.length = 0;
	['::1', '::ffff:127.0.0.1', 'fd00::1', '[::1]'].forEach((h, i) => ws.onmessage(connectPkt(i + 1, h, 80)));
	const closes = ws.sent.filter((b) => parsePacket(b).type === 0x04);
	assert.equal(closes.length, 4);
	for (const c of closes) assert.equal(parsePacket(c).payload[0], 0x48);
});

test('serveWisp: throwing filter blocks the stream', () => {
	const ws = mockWs();
	serveWisp(ws, { allowPrivate: true, filter: () => { throw new Error('x'); }, timeout: 5000 });
	ws.onmessage(buildInfo());
	ws.sent.length = 0;
	ws.onmessage(connectPkt(1, 'example.com', 80));
	assert.equal(parsePacket(ws.sent[0]).payload[0], 0x48);
});

test('serveWisp: duplicate CONNECT on a live stream id is rejected', () => {
	const ws = mockWs();
	serveWisp(ws, { allowPrivate: true, lookup: () => {}, timeout: 5000 });
	ws.onmessage(buildInfo());
	ws.sent.length = 0;
	ws.onmessage(connectPkt(1, 'example.com', 80));
	assert.equal(ws.sent.length, 0);
	ws.onmessage(connectPkt(1, 'example.com', 80));
	assert.equal(parsePacket(ws.sent[0]).payload[0], 0x41);
	ws.close();
});
