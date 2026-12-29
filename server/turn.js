// A TURN server (RFC 5766, UDP) so a proxied page's WebRTC works with nothing
// to configure and nothing leaking: the page's RTCPeerConnection is forced to
// relay-only through this server (src/client/net.js), the browser talks only
// to it, and the remote peer sees only the address it relays from.
//
// Credentials are the coturn "REST" kind: the username carries its expiry and
// the password is an HMAC of it under a secret that only this process knows,
// so nothing is stored per user. Peers are held to the same rule as the Wisp
// endpoint: private, loopback and multicast addresses are refused unless the
// operator allowed them, so the relay is no way into the server's network.
import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import dgram from 'node:dgram';
import { isIP } from 'node:net';
import { networkInterfaces } from 'node:os';

const COOKIE = 0x2112a442;
const COOKIE_BUF = Buffer.from([0x21, 0x12, 0xa4, 0x42]);
const REALM = 'dynamo';

// methods (message type = method | class: request 0x000, indication 0x010, success 0x100, error 0x110)
const BINDING = 0x001;
const ALLOCATE = 0x003;
const REFRESH = 0x004;
const SEND = 0x006;
const DATA_M = 0x007;
const CREATE_PERMISSION = 0x008;
const CHANNEL_BIND = 0x009;
const REQ = 0x000;
const IND = 0x010;
const OK = 0x100;
const ERR = 0x110;

// attributes
const USERNAME = 0x0006;
const INTEGRITY = 0x0008;
const ERROR_CODE = 0x0009;
const CHANNEL_NUMBER = 0x000c;
const LIFETIME = 0x000d;
const XOR_PEER = 0x0012;
const DATA_A = 0x0013;
const REALM_A = 0x0014;
const NONCE_A = 0x0015;
const XOR_RELAYED = 0x0016;
const REQUESTED_TRANSPORT = 0x0019;
const XOR_MAPPED = 0x0020;
const SOFTWARE = 0x8022;

const DEFAULT_LIFETIME = 600;
const MAX_LIFETIME = 3600;
const PERMISSION_LIFETIME = 300;
const CHANNEL_LIFETIME = 600;
const PER_CLIENT = 8;
const TOTAL = 2000;
const CRED_TTL = 24 * 3600;

const pad4 = (n) => (n + 3) & ~3;

/** @returns {{ type: number, tid: Buffer, attrs: [number, Buffer][], raw: Buffer } | null} */
export function parse(buf) {
	if (buf.length < 20 || (buf[0] & 0xc0) !== 0 || buf.readUInt32BE(4) !== COOKIE) return null;
	const len = buf.readUInt16BE(2);
	if (len % 4 !== 0 || 20 + len > buf.length) return null;
	const attrs = [];
	for (let o = 20; o < 20 + len; ) {
		if (o + 4 > 20 + len) return null;
		const t = buf.readUInt16BE(o);
		const l = buf.readUInt16BE(o + 2);
		if (o + 4 + l > 20 + len) return null;
		attrs.push([t, buf.subarray(o + 4, o + 4 + l), o]);
		o += 4 + pad4(l);
	}
	return { type: buf.readUInt16BE(0), tid: buf.subarray(8, 20), attrs, raw: buf.subarray(0, 20 + len) };
}

const attr = (t, v) => {
	const b = Buffer.alloc(4 + pad4(v.length));
	b.writeUInt16BE(t, 0);
	b.writeUInt16BE(v.length, 2);
	v.copy(b, 4);
	return b;
};
const u32 = (n) => {
	const b = Buffer.alloc(4);
	b.writeUInt32BE(n >>> 0);
	return b;
};
const xorAddr = (ip, port) => {
	const b = Buffer.alloc(8);
	b[1] = 1;
	b.writeUInt16BE(port ^ (COOKIE >>> 16), 2);
	const o = ip.split('.').map(Number);
	for (let i = 0; i < 4; i++) b[4 + i] = o[i] ^ COOKIE_BUF[i];
	return b;
};
/** XOR-*-ADDRESS -> { ip, port } (IPv4), or { v6: true } */
const unxorAddr = (v) => {
	if (v.length < 8) return null;
	if (v[1] !== 1) return { v6: true };
	const port = v.readUInt16BE(2) ^ (COOKIE >>> 16);
	const ip = [0, 1, 2, 3].map((i) => v[4 + i] ^ COOKIE_BUF[i]).join('.');
	return { ip, port };
};

const message = (type, tid, attrs) => {
	const body = Buffer.concat(attrs);
	const h = Buffer.alloc(20);
	h.writeUInt16BE(type, 0);
	h.writeUInt16BE(body.length, 2);
	h.writeUInt32BE(COOKIE, 4);
	tid.copy(h, 8);
	return Buffer.concat([h, body]);
};
/** the same message with MESSAGE-INTEGRITY appended under `key` */
const signed = (type, tid, attrs, key) => {
	const body = Buffer.concat(attrs);
	const h = Buffer.alloc(20);
	h.writeUInt16BE(type, 0);
	h.writeUInt16BE(body.length + 24, 2);
	h.writeUInt32BE(COOKIE, 4);
	tid.copy(h, 8);
	const mi = createHmac('sha1', key).update(h).update(body).digest();
	return Buffer.concat([h, body, attr(INTEGRITY, mi)]);
};
const errorAttr = (code, reason) => {
	const r = Buffer.from(reason);
	const v = Buffer.alloc(4 + r.length);
	v[2] = Math.floor(code / 100);
	v[3] = code % 100;
	r.copy(v, 4);
	return attr(ERROR_CODE, v);
};
/** does the message's MESSAGE-INTEGRITY check out under `key`? */
const verify = (m, key) => {
	const a = m.attrs.find((x) => x[0] === INTEGRITY);
	if (!a || a[1].length !== 20) return false;
	// the HMAC covers the message up to the attribute, with the length field
	// counting the attribute itself and nothing after it
	const head = Buffer.from(m.raw.subarray(0, a[2]));
	head.writeUInt16BE(a[2] + 24 - 20, 2);
	const want = createHmac('sha1', key).update(head).digest();
	return timingSafeEqual(want, a[1]);
};
const attrOf = (m, t) => m.attrs.find((x) => x[0] === t)?.[1];

function defaultExternalIp() {
	for (const list of Object.values(networkInterfaces()))
		for (const i of list ?? []) if (i.family === 'IPv4' && !i.internal) return i.address;
	return '127.0.0.1';
}

/**
 * start a TURN server
 * @param {object} o
 * @param {number} [o.port] UDP port (3478); another free one when it is taken
 * @param {string} [o.bindHost] where to listen ('0.0.0.0')
 * @param {string} [o.externalIp] the address peers reach the relay at (this machine's first non-loopback IPv4)
 * @param {(ip: string) => boolean} o.isPrivate
 * @param {boolean} [o.allowPrivate] let peers be private/loopback addresses
 * @returns {Promise<{ port: number, credentials(host: string): { urls: string[], username: string, credential: string }, close(): void }>}
 */
export async function startTurn(o) {
	const secret = randomBytes(32);
	const bindHost = o.bindHost ?? '0.0.0.0';
	const sock = dgram.createSocket('udp4');
	await new Promise((resolve, reject) => {
		const tryBind = (port) => {
			const onErr = (e) => {
				sock.off('listening', onOk);
				if (e.code === 'EADDRINUSE' && port !== 0) tryBind(0);
				else reject(e);
			};
			const onOk = () => {
				sock.off('error', onErr);
				resolve();
			};
			sock.once('error', onErr);
			sock.once('listening', onOk);
			sock.bind(port, bindHost);
		};
		tryBind(o.port ?? 3478);
	});
	sock.on('error', () => {});
	const port = sock.address().port;
	const external = o.externalIp ?? defaultExternalIp();

	/** @type {Map<string, any>} 5-tuple (client address) -> allocation */
	const allocs = new Map();
	const perClient = new Map();

	const passwordFor = (username) => createHmac('sha1', secret).update(username).digest('base64');
	const keyFor = (username) => createHash('md5').update(`${username}:${REALM}:${passwordFor(username)}`).digest();
	const nonceFor = (from, ts = Date.now()) => `${ts}.${createHmac('sha1', secret).update(`${ts}${from}`).digest('hex').slice(0, 32)}`;
	const nonceOk = (nonce, from) => {
		const ts = Number(String(nonce).split('.')[0]);
		return Number.isFinite(ts) && Date.now() - ts < 3600e3 && nonce === nonceFor(from, ts);
	};
	const blocked = (peer) => !peer || peer.v6 || !peer.port || (!o.allowPrivate && o.isPrivate(peer.ip));

	const send = (buf, rinfo) => sock.send(buf, rinfo.port, rinfo.address);
	const reply = (m, rinfo, cls, attrs, key) => send(key ? signed(m.type & 0xf | cls, m.tid, attrs, key) : message(m.type & 0xf | cls, m.tid, attrs), rinfo);
	const fail = (m, rinfo, code, reason, extra = []) => reply(m, rinfo, ERR, [errorAttr(code, reason), ...extra]);

	const drop = (a) => {
		if (!allocs.delete(a.from)) return;
		const ip = a.from.slice(0, a.from.lastIndexOf(':'));
		perClient.set(ip, (perClient.get(ip) ?? 1) - 1);
		try {
			a.sock.close();
		} catch {}
	};

	/** the allocation this authenticated request belongs to, or null (and the answer is sent) */
	const authenticate = (m, rinfo, from) => {
		const user = attrOf(m, USERNAME);
		const nonce = attrOf(m, NONCE_A);
		if (!user || !nonce || !attrOf(m, INTEGRITY)) {
			fail(m, rinfo, 401, 'Unauthorized', [attr(REALM_A, Buffer.from(REALM)), attr(NONCE_A, Buffer.from(nonceFor(from)))]);
			return null;
		}
		const name = user.toString();
		const exp = Number(name.split(':')[0]);
		const existing = allocs.get(from);
		// an allocation outlives its credentials; a new one needs live ones
		const live = existing ? existing.user === name : Number.isFinite(exp) && exp * 1000 > Date.now();
		if (!live || !verify(m, keyFor(name))) {
			fail(m, rinfo, 401, 'Unauthorized', [attr(REALM_A, Buffer.from(REALM)), attr(NONCE_A, Buffer.from(nonceFor(from)))]);
			return null;
		}
		if (!nonceOk(nonce.toString(), from)) {
			fail(m, rinfo, 438, 'Stale Nonce', [attr(REALM_A, Buffer.from(REALM)), attr(NONCE_A, Buffer.from(nonceFor(from)))]);
			return null;
		}
		return { name, key: keyFor(name) };
	};

	const toPeer = (a, peer, data) => {
		if (blocked(peer)) return;
		const p = a.perms.get(peer.ip);
		if (!p || p < Date.now()) return;
		a.sock.send(data, peer.port, peer.ip);
	};

	const handle = (buf, rinfo) => {
		const from = `${rinfo.address}:${rinfo.port}`;
		// ChannelData: [channel u16][length u16][data]
		if ((buf[0] & 0xc0) === 0x40) {
			const a = allocs.get(from);
			if (!a || buf.length < 4) return;
			const c = a.chan.get(buf.readUInt16BE(0));
			const len = buf.readUInt16BE(2);
			if (c && c.exp > Date.now() && 4 + len <= buf.length) toPeer(a, c.peer, buf.subarray(4, 4 + len));
			return;
		}
		const m = parse(buf);
		if (!m) return;
		const method = m.type & 0xf; // every method used here is below 0x10
		const cls = m.type & 0x110;
		if (cls === IND) {
			if (method !== SEND) return;
			const a = allocs.get(from);
			const peer = unxorAddr(attrOf(m, XOR_PEER) ?? Buffer.alloc(0));
			const data = attrOf(m, DATA_A);
			if (a && peer && data) toPeer(a, peer, data);
			return;
		}
		if (cls !== REQ) return;
		if (method === BINDING) {
			reply(m, rinfo, OK, [attr(XOR_MAPPED, xorAddr(rinfo.address, rinfo.port))]);
			return;
		}
		if (![ALLOCATE, REFRESH, CREATE_PERMISSION, CHANNEL_BIND].includes(method)) return fail(m, rinfo, 400, 'Bad Request');
		const auth = authenticate(m, rinfo, from);
		if (!auth) return;
		const a = allocs.get(from);
		const ok = (attrs) => reply(m, rinfo, OK, attrs, auth.key);

		if (method === ALLOCATE) {
			if (a) return fail(m, rinfo, 437, 'Allocation Mismatch');
			const rt = attrOf(m, REQUESTED_TRANSPORT);
			if (!rt || rt[0] !== 17) return fail(m, rinfo, 442, 'Unsupported Transport Protocol');
			if (allocs.size >= TOTAL) return fail(m, rinfo, 508, 'Insufficient Capacity');
			if ((perClient.get(rinfo.address) ?? 0) >= PER_CLIENT) return fail(m, rinfo, 486, 'Allocation Quota Reached');
			const want = attrOf(m, LIFETIME);
			const life = Math.min(want ? want.readUInt32BE(0) || DEFAULT_LIFETIME : DEFAULT_LIFETIME, MAX_LIFETIME);
			const relay = dgram.createSocket('udp4');
			relay.on('error', () => {});
			relay.bind(0, bindHost, () => {
				if (allocs.has(from)) return relay.close();
				const alloc = { from, rinfo, user: auth.name, sock: relay, exp: Date.now() + life * 1000, perms: new Map(), chan: new Map(), byPeer: new Map() };
				allocs.set(from, alloc);
				perClient.set(rinfo.address, (perClient.get(rinfo.address) ?? 0) + 1);
				relay.on('message', (data, peer) => {
					// peers only reach a client that gave them a permission
					const p = alloc.perms.get(peer.address);
					if (!p || p < Date.now()) return;
					const num = alloc.byPeer.get(`${peer.address}:${peer.port}`);
					if (num !== undefined && alloc.chan.get(num).exp > Date.now()) {
						const h = Buffer.alloc(4);
						h.writeUInt16BE(num, 0);
						h.writeUInt16BE(data.length, 2);
						const padded = Buffer.alloc(pad4(data.length));
						data.copy(padded);
						send(Buffer.concat([h, padded]), alloc.rinfo);
					} else send(message(DATA_M | IND, randomBytes(12), [attr(XOR_PEER, xorAddr(peer.address, peer.port)), attr(DATA_A, data)]), alloc.rinfo);
				});
				const relayIp = rinfo.address === '127.0.0.1' ? '127.0.0.1' : external;
				ok([attr(XOR_RELAYED, xorAddr(relayIp, relay.address().port)), attr(LIFETIME, u32(life)), attr(XOR_MAPPED, xorAddr(rinfo.address, rinfo.port)), attr(SOFTWARE, Buffer.from('dynamo'))]);
			});
			return;
		}
		if (!a) return fail(m, rinfo, 437, 'Allocation Mismatch');
		if (method === REFRESH) {
			const want = attrOf(m, LIFETIME);
			const life = want ? Math.min(want.readUInt32BE(0), MAX_LIFETIME) : DEFAULT_LIFETIME;
			if (life === 0) {
				drop(a);
				return ok([attr(LIFETIME, u32(0))]);
			}
			a.exp = Date.now() + life * 1000;
			return ok([attr(LIFETIME, u32(life))]);
		}
		if (method === CREATE_PERMISSION) {
			const peers = m.attrs.filter((x) => x[0] === XOR_PEER).map((x) => unxorAddr(x[1]));
			if (peers.length === 0) return fail(m, rinfo, 400, 'Bad Request');
			if (peers.some((p) => p?.v6)) return fail(m, rinfo, 443, 'Peer Address Family Mismatch');
			if (peers.some((p) => blocked(p ? { ...p, port: 1 } : null))) return fail(m, rinfo, 403, 'Forbidden');
			for (const p of peers) a.perms.set(p.ip, Date.now() + PERMISSION_LIFETIME * 1000);
			return ok([]);
		}
		// CHANNEL_BIND
		const cn = attrOf(m, CHANNEL_NUMBER);
		const peer = unxorAddr(attrOf(m, XOR_PEER) ?? Buffer.alloc(0));
		if (!cn || cn.length < 4 || !peer) return fail(m, rinfo, 400, 'Bad Request');
		const num = cn.readUInt16BE(0);
		if (num < 0x4000 || num > 0x7ffe) return fail(m, rinfo, 400, 'Bad Request');
		if (peer.v6) return fail(m, rinfo, 443, 'Peer Address Family Mismatch');
		if (blocked(peer)) return fail(m, rinfo, 403, 'Forbidden');
		const key = `${peer.ip}:${peer.port}`;
		const bound = a.chan.get(num);
		if ((bound && `${bound.peer.ip}:${bound.peer.port}` !== key) || (a.byPeer.has(key) && a.byPeer.get(key) !== num)) return fail(m, rinfo, 400, 'Bad Request');
		a.chan.set(num, { peer, exp: Date.now() + CHANNEL_LIFETIME * 1000 });
		a.byPeer.set(key, num);
		a.perms.set(peer.ip, Date.now() + PERMISSION_LIFETIME * 1000);
		return ok([]);
	};
	sock.on('message', (buf, rinfo) => {
		try {
			handle(buf, rinfo);
		} catch {}
	});

	const sweep = setInterval(() => {
		const now = Date.now();
		for (const a of allocs.values()) if (a.exp < now) drop(a);
	}, 15000);
	sweep.unref();

	return {
		port,
		credentials(host) {
			const username = `${Math.floor(Date.now() / 1000) + CRED_TTL}:dynamo`;
			// browsers will not use a loopback ICE server (Firefox skips it), so a page
			// reached as localhost is given this machine's address instead
			const h = host === 'localhost' || host === '::1' || host.startsWith('127.') ? external : host;
			return { urls: [`turn:${isIP(h) === 6 ? `[${h}]` : h}:${port}?transport=udp`], username, credential: passwordFor(username) };
		},
		close() {
			clearInterval(sweep);
			for (const a of [...allocs.values()]) drop(a);
			try {
				sock.close();
			} catch {}
		},
	};
}

/** the wire format, for the tests that speak to the server */
export const wire = {
	attr,
	u32,
	xorAddr,
	unxorAddr,
	message,
	signed,
	verify,
	attrOf,
	REALM,
	A: { USERNAME, INTEGRITY, ERROR_CODE, CHANNEL_NUMBER, LIFETIME, XOR_PEER, DATA: DATA_A, REALM: REALM_A, NONCE: NONCE_A, XOR_RELAYED, REQUESTED_TRANSPORT, XOR_MAPPED },
	M: { BINDING, ALLOCATE, REFRESH, SEND, DATA: DATA_M, CREATE_PERMISSION, CHANNEL_BIND },
	C: { REQ, IND, OK, ERR },
};
