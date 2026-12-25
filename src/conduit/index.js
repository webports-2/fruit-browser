// Conduit service worker transport: wraps a MessagePort to the SharedWorker
// into the same { request(url, init) } interface that sw/transport.js uses.
//
// The port can die without a word (the SharedWorker goes with the last page
// that started it), so a silent one is pinged, and replaced when it does not
// answer.

const gone = (unsent) => Object.assign(new Error('conduit is gone'), { gone: true, unsent });

/**
 * @param {() => Promise<MessagePort | null>} connect  a port to the SharedWorker, or null when no page can provide one
 * @param {{ idle?: number, timeout?: number, left?: () => Promise<boolean> }} [o]  how long a port may be silent before it is asked whether it is there, how long it has to say so, and whether the page that gave the port has left
 */
export function createConduitTransport(connect, { idle = 1000, timeout = 5000, left } = {}) {
	let nextId = 1;
	// the port new requests take: { port, heard, waiters }
	let current = null;
	let linking = null;
	let failedAt = 0;
	let watchdog = 0;
	// id -> { on, head(msg), fail(err), ctrl }: ctrl is the body stream's controller once the head is in
	const inflight = new Map();

	const open = (port) => {
		const link = { port, heard: Date.now(), waiters: [] };
		port.onmessage = (e) => receive(link, e.data);
		return link;
	};
	const receive = (link, msg) => {
		link.heard = Date.now();
		for (const resolve of link.waiters.splice(0)) resolve(true);
		const f = inflight.get(msg.id);
		if (!f) return;
		switch (msg.type) {
			case 'fetch-res':
				f.head(msg);
				break;
			case 'fetch-chunk':
				f.ctrl.enqueue(new Uint8Array(msg.chunk));
				break;
			case 'fetch-end':
				done(msg.id);
				f.ctrl.close();
				break;
			case 'fetch-error':
				done(msg.id);
				f.ctrl.error(new Error(msg.error));
				break;
		}
	};
	const rest = () => {
		if (inflight.size) return;
		clearInterval(watchdog);
		watchdog = 0;
	};
	// a port new requests no longer take is closed after its last one
	const release = (link) => {
		if (link === current) return;
		for (const f of inflight.values()) if (f.on === link) return;
		link.port.close?.();
	};
	const done = (id) => {
		const f = inflight.get(id);
		if (!inflight.delete(id)) return false;
		rest();
		release(f.on);
		return true;
	};
	const drop = (link) => {
		if (current === link) current = null;
		link.port.close?.();
		for (const [id, f] of inflight) {
			if (f.on !== link) continue;
			inflight.delete(id);
			f.fail(gone(false));
		}
		rest();
	};
	const ping = (link) =>
		new Promise((resolve) => {
			const t = setTimeout(() => resolve(false), timeout);
			link.waiters.push(() => {
				clearTimeout(t);
				resolve(true);
			});
			link.port.postMessage({ type: 'ping' });
		});
	// new requests stop taking this port; what is running on it goes on
	const retire = () => {
		const link = current;
		current = null;
		// a request waiting to hear from it takes the next one instead
		for (const resolve of link.waiters.splice(0)) resolve(true);
		release(link);
	};
	const reach = async () => {
		// The SharedWorker goes with the last page holding it, no port says so,
		// and it goes on answering for a moment: whether the page is there does
		// not race that
		const asked = current;
		if (asked && left && (await left()) && asked === current) retire();
		const link = current;
		if (link) {
			if (Date.now() - link.heard < idle) return link;
			if (!(await ping(link))) drop(link);
			else if (link === current) return link;
		}
		if (current) return current;
		// nobody answered a moment ago: do not make every request wait again
		if (Date.now() - failedAt < 2000) return null;
		linking ??= connect().then((port) => {
			linking = null;
			if (!port) {
				failedAt = Date.now();
				return null;
			}
			current = open(port);
			return current;
		});
		return linking;
	};

	const send = (link, url, { method, keyed, loose, body, signal }) =>
		new Promise((resolve, reject) => {
			if (signal?.aborted) return reject(new DOMException('aborted', 'AbortError'));
			const id = nextId++;
			const headers = [...keyed, ...loose];
			const p = link.port;
			const f = {
				on: link,
				ctrl: null,
				fail(err) {
					if (f.ctrl) f.ctrl.error(err);
					else reject(err);
				},
				head(msg) {
					if (msg.error) {
						done(id);
						return reject(new Error(msg.error));
					}
					const stream = new ReadableStream({
						start(c) {
							f.ctrl = c;
						},
						cancel() {
							if (done(id)) p.postMessage({ type: 'fetch-cancel', id });
						},
					});
					resolve({
						status: msg.status,
						statusText: msg.statusText,
						headers: msg.headers,
						body: stream,
						arrayBuffer: () => new Response(stream).arrayBuffer(),
					});
				},
			};
			inflight.set(id, f);
			watchdog ||= setInterval(() => {
				for (const on of new Set([...inflight.values()].map((f) => f.on))) if (Date.now() - on.heard >= timeout) ping(on).then((ok) => ok || drop(on));
			}, timeout);
			const abort = () => {
				if (!done(id)) return;
				p.postMessage({ type: 'fetch-cancel', id });
				f.fail(new DOMException('aborted', 'AbortError'));
			};
			const transfer = body instanceof ArrayBuffer ? [body] : [];
			p.postMessage({ type: 'fetch', id, url, method, headers, body: body ?? null }, transfer);
			signal?.addEventListener('abort', abort, { once: true });
		});

	return {
		async request(url, init) {
			for (let attempt = 0; ; attempt++) {
				if (init.signal?.aborted) throw new DOMException('aborted', 'AbortError');
				const link = await reach();
				// nothing was sent: whatever answers instead may take any method
				if (!link) throw gone(true);
				try {
					return await send(link, url, init);
				} catch (e) {
					const again = init.method === 'GET' || init.method === 'HEAD';
					if (!e.gone || attempt || !again) throw e;
				}
			}
		},
		close() {
			clearInterval(watchdog);
			watchdog = 0;
			inflight.clear();
		},
	};
}

/**
 * `primary` with `fallback` behind it. Epoxy's HTTP/2 client refuses some
 * servers outright (gemini.google.com answers every request with a
 * PROTOCOL_ERROR it raises itself), and the page should load all the same: a
 * GET or HEAD that primary fails before any response comes back goes to
 * `fallback`, and that origin stays there for a while, so its other requests
 * (and the ones that must not be sent twice) do not pay for a failure first.
 * A request that was cancelled is not a failure, and neither is a primary that
 * is not there.
 *
 * Cloudflare's challenges are judged by the TLS handshake, which the primary's
 * is not a browser's: Turnstile's own host, a challenge's own requests and
 * whatever carries a clearance cookie always go to `fallback` (the relay, which
 * can send one that is), and so does an origin from the moment it answers with
 * a challenge, so the clearance is earned and used on one stack. All but the
 * last are read off the request: the worker is restarted while a page waits
 * for its user to tick the box, and forgets.
 */
export function withFallback(primary, fallback, { ttl = 10 * 60e3, max = 256 } = {}) {
	// origin -> until (ms)
	const avoid = new Map([['https://challenges.cloudflare.com', Infinity]]);
	const shun = (origin, until) => {
		avoid.set(origin, until);
		if (avoid.size > max) for (const [k, v] of avoid) if (v !== Infinity) return avoid.delete(k);
	};
	return {
		async request(url, init) {
			if (
				url.includes('/cdn-cgi/challenge-platform/') ||
				url.includes('__cf_chl') ||
				init.keyed?.some(([k, v]) => k === 'cookie' && /(?:^|; )cf_clearance=/.test(v))
			)
				return fallback.request(url, init);
			const origin = new URL(url).origin;
			const until = avoid.get(origin);
			if (until !== undefined) {
				if (until > Date.now()) return fallback.request(url, init);
				avoid.delete(origin);
			}
			// a body is sent once: only what can be asked again is
			const again = init.method === 'GET' || init.method === 'HEAD' || init.method === undefined;
			let res;
			try {
				res = await primary.request(url, init);
			} catch (err) {
				if (init.signal?.aborted || err?.name === 'AbortError') throw err;
				if (!err?.gone) shun(origin, Date.now() + ttl);
				if (!again && !err?.unsent) throw err;
				return fallback.request(url, init);
			}
			if (!res.headers?.some(([k, v]) => k.toLowerCase() === 'cf-mitigated' && v === 'challenge')) {
				// other defences just refuse the handshake (eBay's does): a page
				// refused to the primary is asked for once more, and the origin
				// moves only if that gets it
				if (res.status !== 403 || init.method !== 'GET' || !init.loose?.some(([k, v]) => k === 'sec-fetch-mode' && v === 'navigate')) return res;
				let other;
				try {
					other = await fallback.request(url, init);
				} catch (err) {
					if (init.signal?.aborted) throw err;
					return res;
				}
				const served = other.status < 400;
				(served ? res : other).body?.cancel().catch(() => {});
				if (!served) return res;
				shun(origin, Date.now() + 24 * 3600e3);
				return other;
			}
			// (a clearance lasts for hours)
			shun(origin, Date.now() + 24 * 3600e3);
			if (!again) return res;
			res.body?.cancel().catch(() => {});
			return fallback.request(url, init);
		},
		close() {
			primary.close?.();
			fallback.close?.();
		},
	};
}
