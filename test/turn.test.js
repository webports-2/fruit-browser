import assert from 'node:assert/strict';
import dgram from 'node:dgram';
import { createHash, randomBytes } from 'node:crypto';
import { after, test } from 'node:test';
import { startTurn, parse, wire } from '../server/turn.js';

const { attr, u32, xorAddr, unxorAddr, message, signed, attrOf, A, M, C } = wire;
const loopback = (ip) => ip.startsWith('127.');
// sockets still open when a test fails would keep the process alive
const cleanup = [];
after(() => cleanup.forEach((f) => { try { f(); } catch {} }));

function client() {
	const s = dgram.createSocket('udp4');
	const queue = [];
	let wake = null;
	s.on('message', (b) => {
		queue.push(b);
		wake?.();
	});
	s.bind(0, '127.0.0.1');
	cleanup.push(() => s.close());
	return {
		s,
		send: (buf, port) => s.send(buf, port, '127.0.0.1'),
		next: (ms = 2000) =>
			new Promise((resolve, reject) => {
				const t = setTimeout(() => reject(new Error('timeout')), ms);
				const go = () => {
					if (!queue.length) return void (wake = go);
					clearTimeout(t);
					wake = null;
					resolve(queue.shift());
				};
				go();
			}),
		close: () => { try { s.close(); } catch {} },
	};
}

/** authenticated request: first the 401, then the signed retry */
async function request(c, port, creds, method, attrs) {
	const tid = randomBytes(12);
	c.send(message(method | C.REQ, tid, attrs), port);
	const unauth = parse(await c.next());
	assert.equal(unauth.type, method | C.ERR);
	const code = attrOf(unauth, A.ERROR_CODE);
	assert.equal(code[2] * 100 + code[3], 401);
	const nonce = attrOf(unauth, A.NONCE);
	const tid2 = randomBytes(12);
	const key = createHash('md5').update(`${creds.username}:${wire.REALM}:${creds.credential}`).digest();
	c.send(signed(method | C.REQ, tid2, [...attrs, attr(A.USERNAME, Buffer.from(creds.username)), attr(wire.A.REALM, Buffer.from(wire.REALM)), attr(A.NONCE, nonce)], key), port);
	const res = parse(await c.next());
	return { res, key, code: (a) => attrOf(res, A.ERROR_CODE) && attrOf(res, A.ERROR_CODE)[2] * 100 + attrOf(res, A.ERROR_CODE)[3] };
}

test('turn: allocate, permission, and data both ways through the relay', async () => {
	const turn = await startTurn({ port: 0, bindHost: '127.0.0.1', isPrivate: loopback, allowPrivate: true, externalIp: '203.0.113.9' });
	cleanup.push(() => turn.close());
	const c = client();
	const peer = client();
	const creds = turn.credentials('127.0.0.1');
	// a page reached as localhost is pointed at the machine's address (Firefox ignores loopback ICE servers)
	assert.match(creds.urls[0], /^turn:203\.0\.113\.9:\d+\?transport=udp$/);
	assert.match(turn.credentials('proxy.example.com').urls[0], /^turn:proxy\.example\.com:\d+\?transport=udp$/);

	const alloc = await request(c, turn.port, creds, M.ALLOCATE, [attr(A.REQUESTED_TRANSPORT, Buffer.from([17, 0, 0, 0]))]);
	assert.equal(alloc.res.type, M.ALLOCATE | C.OK);
	assert.ok(wire.verify(alloc.res, alloc.key), 'success responses carry a valid MESSAGE-INTEGRITY');
	const relayed = unxorAddr(attrOf(alloc.res, A.XOR_RELAYED));
	assert.equal(relayed.ip, '127.0.0.1');

	const peerPort = peer.s.address().port;
	const perm = await request(c, turn.port, creds, M.CREATE_PERMISSION, [attr(A.XOR_PEER, xorAddr('127.0.0.1', peerPort))]);
	assert.equal(perm.res.type, M.CREATE_PERMISSION | C.OK);

	// client -> peer: a Send indication
	c.send(message(M.SEND | C.IND, randomBytes(12), [attr(A.XOR_PEER, xorAddr('127.0.0.1', peerPort)), attr(A.DATA, Buffer.from('ping'))]), turn.port);
	assert.equal((await peer.next()).toString(), 'ping');

	// peer -> client: a Data indication
	peer.send(Buffer.from('pong'), relayed.port);
	const ind = parse(await c.next());
	assert.equal(ind.type, M.DATA | C.IND);
	assert.equal(attrOf(ind, A.DATA).toString(), 'pong');
	assert.equal(unxorAddr(attrOf(ind, A.XOR_PEER)).port, peerPort);

	// a channel: ChannelData both ways
	const cb = await request(c, turn.port, creds, M.CHANNEL_BIND, [attr(A.CHANNEL_NUMBER, Buffer.from([0x40, 0x00, 0, 0])), attr(A.XOR_PEER, xorAddr('127.0.0.1', peerPort))]);
	assert.equal(cb.res.type, M.CHANNEL_BIND | C.OK);
	const cd = Buffer.alloc(8);
	cd.writeUInt16BE(0x4000, 0);
	cd.writeUInt16BE(4, 2);
	cd.write('data', 4);
	c.send(cd, turn.port);
	assert.equal((await peer.next()).toString(), 'data');
	peer.send(Buffer.from('back'), relayed.port);
	const back = await c.next();
	assert.equal(back.readUInt16BE(0), 0x4000);
	assert.equal(back.subarray(4, 4 + back.readUInt16BE(2)).toString(), 'back');

	// a refresh to zero frees the allocation: the relay stops answering
	const gone = await request(c, turn.port, creds, M.REFRESH, [attr(A.LIFETIME, u32(0))]);
	assert.equal(gone.res.type, M.REFRESH | C.OK);
	peer.send(Buffer.from('late'), relayed.port);
	await assert.rejects(c.next(300), /timeout/);

	c.close();
	peer.close();
	turn.close();
});

test('turn: private and loopback peers are refused unless allowed; bad credentials fail', async () => {
	const turn = await startTurn({ port: 0, bindHost: '127.0.0.1', isPrivate: loopback, allowPrivate: false });
	cleanup.push(() => turn.close());
	const c = client();
	const creds = turn.credentials('127.0.0.1');
	const alloc = await request(c, turn.port, creds, M.ALLOCATE, [attr(A.REQUESTED_TRANSPORT, Buffer.from([17, 0, 0, 0]))]);
	assert.equal(alloc.res.type, M.ALLOCATE | C.OK);
	const perm = await request(c, turn.port, creds, M.CREATE_PERMISSION, [attr(A.XOR_PEER, xorAddr('127.0.0.1', 9))]);
	assert.equal(perm.res.type, M.CREATE_PERMISSION | C.ERR);
	assert.equal(perm.code(), 403);
	const bind = await request(c, turn.port, creds, M.CHANNEL_BIND, [attr(A.CHANNEL_NUMBER, Buffer.from([0x40, 0x01, 0, 0])), attr(A.XOR_PEER, xorAddr('127.0.0.2', 9))]);
	assert.equal(bind.code(), 403);
	c.close();

	// a password that is not the one the server derives is refused
	const bad = client();
	const tid = randomBytes(12);
	bad.send(message(M.ALLOCATE | C.REQ, tid, [attr(A.REQUESTED_TRANSPORT, Buffer.from([17, 0, 0, 0]))]), turn.port);
	const nonce = attrOf(parse(await bad.next()), A.NONCE);
	const key = createHash('md5').update(`${creds.username}:${wire.REALM}:wrong`).digest();
	bad.send(signed(M.ALLOCATE | C.REQ, randomBytes(12), [attr(A.REQUESTED_TRANSPORT, Buffer.from([17, 0, 0, 0])), attr(A.USERNAME, Buffer.from(creds.username)), attr(wire.A.REALM, Buffer.from(wire.REALM)), attr(A.NONCE, nonce)], key), turn.port);
	const res = parse(await bad.next());
	assert.equal(res.type, M.ALLOCATE | C.ERR);
	assert.equal(attrOf(res, A.ERROR_CODE)[2], 4);
	bad.close();
	turn.close();
});
