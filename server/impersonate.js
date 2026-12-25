// Upstream requests that look like the browser's own on the wire.
//
// A server sees more than headers: the TLS ClientHello, the HTTP/2 settings and
// the order of the pseudo-headers say which client this is, and bot defences
// (PerimeterX, Cloudflare) compare that with the User-Agent. Node's and
// Epoxy's handshakes are nobody's browser, so a page behind them is a bot
// whatever its JavaScript looks like. curl-impersonate sends the handshake of
// a real Firefox or Chrome; this picks the profile that matches the
// User-Agent the browser itself sent.
//
// Same interface as upstream.js:
//   impersonating(url, method, headers) -> { on('response' | 'error'), end(body), destroy() }

import { spawn } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { readdirSync } from 'node:fs';
import { delimiter, join } from 'node:path';
import { PassThrough } from 'node:stream';
import { isIP } from 'node:net';

const FAMILIES = {
	firefox: /^curl_firefox(\d+)$/,
	chrome: /^curl_chrome(\d+)$/,
};

/** { firefox: [[133, '/usr/bin/curl_firefox133'], ...], chrome: [...] }, oldest first */
export function findProfiles(path = process.env.PATH ?? '') {
	const found = { firefox: new Map(), chrome: new Map() };
	for (const dir of path.split(delimiter)) {
		let names;
		try {
			names = readdirSync(dir);
		} catch {
			continue;
		}
		for (const name of names)
			for (const [family, re] of Object.entries(FAMILIES)) {
				const m = re.exec(name);
				if (m && !found[family].has(Number(m[1]))) found[family].set(Number(m[1]), join(dir, name));
			}
	}
	return Object.fromEntries(Object.entries(found).map(([k, v]) => [k, [...v].sort((a, b) => a[0] - b[0])]));
}

/** the profile for a User-Agent: the newest one not newer than the browser, else the oldest; null for a browser it knows nothing of */
export function pickProfile(profiles, userAgent) {
	const ua = String(userAgent ?? '');
	let family;
	let major;
	let m;
	// Edge, Opera and Brave are Chrome underneath, and say so
	if ((m = /\bFirefox\/(\d+)/.exec(ua))) [family, major] = ['firefox', Number(m[1])];
	else if ((m = /\bChrome\/(\d+)/.exec(ua))) [family, major] = ['chrome', Number(m[1])];
	const list = family && profiles[family];
	if (!list?.length) return null;
	let best = list[0];
	for (const p of list) if (p[0] <= major) best = p;
	return best[1];
}

// headers curl, not the page, decides
const SKIP = new Set(['host', 'content-length', 'connection', 'keep-alive', 'proxy-connection', 'transfer-encoding', 'upgrade', 'te', 'expect']);
// The order each browser writes its headers in, `*` standing for the ones not
// named (a page's own). curl sorts what it is given by the profile's own list,
// which is a navigation's: Cookie, Origin and Content-Type went after its last,
// an order no browser has, on exactly the requests a bot defence reads.
const ORDER = {
	firefox: ['user-agent', 'accept', 'accept-language', 'accept-encoding', '*', 'content-type', 'content-length', 'origin', 'referer', 'cookie', 'upgrade-insecure-requests', 'sec-fetch-dest', 'sec-fetch-mode', 'sec-fetch-site', 'sec-fetch-storage-access', 'sec-fetch-user', 'priority', 'pragma', 'cache-control', 'te'],
	chromeNavigation: ['content-length', 'pragma', 'cache-control', 'sec-ch-ua', 'sec-ch-ua-mobile', 'sec-ch-ua-platform', 'origin', 'content-type', 'upgrade-insecure-requests', 'user-agent', 'accept', '*', 'sec-fetch-site', 'sec-fetch-mode', 'sec-fetch-user', 'sec-fetch-dest', 'referer', 'accept-encoding', 'accept-language', 'cookie', 'priority'],
	chrome: ['content-length', 'pragma', 'cache-control', 'sec-ch-ua-platform', 'user-agent', 'sec-ch-ua', 'content-type', '*', 'sec-ch-ua-mobile', 'accept', 'origin', 'sec-fetch-site', 'sec-fetch-mode', 'sec-fetch-dest', 'referer', 'accept-encoding', 'accept-language', 'cookie', 'priority'],
};

// The weight Firefox puts on a request's HTTP/2 stream, by what it is for: a
// page 42, an image 12, anything else (a frame, a script, an XHR) 22. The
// profile's one weight is a page's, which on a challenge's own XHR says curl
const FIREFOX_WEIGHT = { document: 42, image: 12 };

/** `headers` as [name, value][] in the order `family` sends them */
function ordered(family, headers) {
	const order = ORDER[family === 'chrome' && headers.some(([k, v]) => k === 'sec-fetch-mode' && v === 'navigate') ? 'chromeNavigation' : family];
	const other = order.indexOf('*');
	const rank = ([k]) => {
		const i = order.indexOf(k);
		return i === -1 ? other : i;
	};
	return headers.sort((a, b) => rank(a) - rank(b));
}

const STATUS = /^HTTP\/[\d.]+\s+(\d{3})\s*(.*)$/;

// the curl_firefoxNN / curl_chromeNN commands run curl with --compressed: it
// asks for these, and hands over the body already decoded
const DECODED = new Set(['gzip', 'x-gzip', 'deflate', 'br', 'zstd']);
const decodedByCurl = (encoding) => encoding.split(',').every((e) => DECODED.has(e.trim().toLowerCase()));

/**
 * @param {object} o
 * @param {(host: string, opts: object, cb: Function) => void} o.lookup  the relay's own (it refuses private addresses)
 * @param {number} o.timeout  ms until the response starts
 * @param {number} [o.concurrency]  curl processes at once
 * @param {Record<string, [number, string][]>} [o.profiles]
 */
export function createImpersonating({ lookup, timeout, concurrency = 24, profiles = findProfiles() }) {
	const available = Object.values(profiles).some((l) => l.length);
	let running = 0;
	const queue = [];
	const slot = (fn) => {
		const go = () => {
			running++;
			let released = false;
			fn(() => {
				if (released) return;
				released = true;
				running--;
				queue.shift()?.();
			});
		};
		if (running < concurrency) go();
		else queue.push(go);
	};

	const addressOf = (host) =>
		new Promise((resolve, reject) => {
			lookup(host, {}, (err, addr) => {
				if (err) return reject(err);
				resolve(Array.isArray(addr) ? addr[0].address : addr);
			});
		});

	function request(bin, url, method, headers) {
		const out = new EventEmitter();
		const chunks = [];
		let proc = null;
		let destroyed = false;
		let responded = false;
		let release = () => {};

		const fail = (e) => {
			if (destroyed) return;
			destroyed = true;
			proc?.kill('SIGKILL');
			release();
			out.emit('error', e);
		};

		const run = async (body) => {
			const host = url.hostname.replace(/^\[|\]$/g, '');
			const args = ['-sS', '-N', '-g', '--path-as-is', '--connect-timeout', String(Math.max(1, Math.ceil(timeout / 1000))), '-i'];
			if (!isIP(host)) {
				// the relay's own lookup decides what a name may resolve to, and
				// curl connects to exactly that
				const addr = await addressOf(host);
				const port = url.port || (url.protocol === 'https:' ? '443' : '80');
				args.push('--resolve', `${host}:${port}:${addr.includes(':') ? `[${addr}]` : addr}`);
			}
			if (method === 'HEAD') args.push('-I');
			else if (method !== 'GET') args.push('-X', method);
			const sends = method !== 'GET' && method !== 'HEAD';
			if (sends) args.push('--data-binary', '@-');
			const list = Object.entries(headers).filter(([k]) => !SKIP.has(k));
			if (sends) {
				list.push(['content-length', String(body.length)]);
				if (!('content-type' in headers)) args.push('-H', 'Content-Type:');
			}
			// the profile's TLS and HTTP/2, not its headers: those are the
			// request's, in the browser's order
			const profile = /curl_(firefox|chrome)(\d+)$/.exec(bin);
			if (profile) {
				args.push('--impersonate', `${profile[1]}${profile[2]}:no`);
				if (profile[1] === 'firefox') {
					list.push(['te', 'trailers']);
					const dest = headers['sec-fetch-dest'];
					if (dest) args.push('--http2-stream-weight', String(FIREFOX_WEIGHT[dest] ?? 22));
				}
			}
			const names = ['host'];
			for (const [k, v] of ordered(profile?.[1] ?? 'firefox', list)) {
				names.push(k);
				args.push('-H', `${k}: ${String(v).replace(/[\r\n]+/g, ' ')}`);
			}
			if (profile) args.push('--http-header-order', names.join(','));
			args.push('-H', 'Expect:', url.href);

			if (destroyed) return release();
			proc = spawn(bin, args, { stdio: ['pipe', 'pipe', 'pipe'] });
			const timer = setTimeout(() => fail(new Error('upstream timeout')), timeout);
			let err = '';
			proc.stderr.on('data', (d) => (err += d));
			proc.stdin.on('error', () => {});
			proc.stdin.end(sends ? body : undefined);
			proc.on('error', (e) => {
				clearTimeout(timer);
				fail(e);
			});

			let head = Buffer.alloc(0);
			let bodyStream = null;
			const onData = (chunk) => {
				head = Buffer.concat([head, chunk]);
				for (;;) {
					const end = head.indexOf('\r\n\r\n');
					if (end === -1) return;
					const lines = head.subarray(0, end).toString('latin1').split('\r\n');
					head = head.subarray(end + 4);
					const status = STATUS.exec(lines[0]);
					if (!status) return fail(new Error('impersonate: bad response'));
					const code = Number(status[1]);
					// 100 Continue and friends come before the real response
					if (code < 200 && code !== 101) continue;
					clearTimeout(timer);
					const raw = [];
					const map = {};
					const fields = [];
					for (const line of lines.slice(1)) {
						const i = line.indexOf(':');
						if (i > 0) fields.push([line.slice(0, i), line.slice(i + 1).trim()]);
					}
					// what the body is no longer: its encoding, so its length
					const encoding = fields.find(([n]) => n.toLowerCase() === 'content-encoding')?.[1];
					const decoded = method !== 'HEAD' && encoding && decodedByCurl(encoding);
					for (const [name, value] of fields) {
						const lower = name.toLowerCase();
						if (decoded && (lower === 'content-encoding' || lower === 'content-length')) continue;
						raw.push(name, value);
						map[lower] = lower in map ? (lower === 'set-cookie' ? [].concat(map[lower], value) : `${map[lower]}, ${value}`) : value;
					}
					bodyStream = new PassThrough();
					Object.assign(bodyStream, { statusCode: code, statusMessage: status[2], rawHeaders: raw, headers: map });
					responded = true;
					proc.stdout.off('data', onData);
					if (head.length) bodyStream.write(head);
					proc.stdout.pipe(bodyStream);
					out.emit('response', bodyStream);
					return;
				}
			};
			proc.stdout.on('data', onData);
			proc.on('close', (code) => {
				clearTimeout(timer);
				release();
				if (destroyed) return;
				if (code === 0) return;
				const e = new Error(`curl exit ${code}${err ? `: ${err.trim().split('\n').pop()}` : ''}`);
				e.code = `ECURL${code}`;
				if (!responded) {
					destroyed = true;
					out.emit('error', e);
				} else bodyStream.destroy(e);
			});
		};

		const start = () => {
			const body = Buffer.concat(chunks);
			slot((done) => {
				release = done;
				run(body).catch((e) => {
					release();
					fail(e);
				});
			});
		};
		let started = false;
		out.write = (c) => {
			chunks.push(Buffer.from(c));
			return true;
		};
		out.end = (b) => {
			if (b) chunks.push(Buffer.from(b));
			if (started || destroyed) return;
			started = true;
			start();
		};
		out.destroy = (e) => {
			destroyed = true;
			proc?.kill('SIGKILL');
			if (!started) return;
			if (e && !responded) out.emit('error', e);
		};
		out.setTimeout = () => out;
		return out;
	}

	return {
		available,
		profiles,
		request,
		/** a request through the profile matching `headers['user-agent']`, or null when there is none */
		for(url, method, headers) {
			if (url.protocol !== 'https:') return null;
			const bin = pickProfile(profiles, headers['user-agent']);
			return bin ? request(bin, url, method, headers) : null;
		},
	};
}
