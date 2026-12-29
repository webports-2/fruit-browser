// Networking: what fetch/XHR responses say about their URL, WebSockets (the
// one request kind a service worker never sees), workers, popups, WebRTC.
import { KEY, accessor, construct, method, domException, replace } from './core.js';

export function installNet(env) {
	const { win, h, codec, rw } = env;
	const unwrap = env.unwrap;
	// a Request's URL as the browser has it, before the getter below unwraps it
	const nReqUrl = win.Request && Object.getOwnPropertyDescriptor(win.Request.prototype, 'url').get;

	for (const [iface, prop] of [
		['Request', 'url'],
		['XMLHttpRequest', 'responseURL'],
		['EventSource', 'url'],
	]) {
		const P = win[iface]?.prototype;
		if (P) accessor(h, P, prop, function (g) {
			return unwrap(g.call(this));
		});
	}
	if (win.Response)
		accessor(h, win.Response.prototype, 'url', function (g) {
			const v = unwrap(g.call(this));
			return env.blobOut ? env.blobOut(v) : v;
		});
	if (win.Request) {
		accessor(h, win.Request.prototype, 'referrer', function (g) {
			return unwrap(g.call(this));
		});
	}

	// Requests leave in proxy form whoever answers them: the relay in a realm
	// no worker controls, the service worker anywhere else. In real form a
	// request names its real host to the browser before the worker sees it, and
	// whatever filters by host there (a content blocker, tracking protection)
	// drops it: PerimeterX's collectors, and so its captcha, never got through.
	{
		const nFetch = win.fetch;
		// A Request for another URL. `new Request(url, request)` reads the
		// request as a RequestInit, whose body is not the request's stream: the
		// body is lost (a POST arrives empty) or rejected. The body is read out
		// instead, which also marks the original used, as fetch(request) does.
		const retarget = (req, to) => {
			const m = req.method;
			const init = {
				method: m,
				headers: req.headers,
				mode: req.mode,
				credentials: req.credentials,
				cache: req.cache,
				redirect: req.redirect,
				referrerPolicy: req.referrerPolicy,
				integrity: req.integrity,
				keepalive: req.keepalive,
				signal: req.signal,
			};
			if (m === 'GET' || m === 'HEAD' || req.body === null) return new win.Request(to, init);
			return req.arrayBuffer().then((body) => new win.Request(to, { ...init, body }));
		};
		replace(win, 'fetch', h.disguise(
			function fetch(input, init) {
				if (win.Request && input instanceof win.Request) {
					const was = nReqUrl.call(input);
					const to = env.sub(was);
					if (to === was) return nFetch.call(this, input, init);
					const req = retarget(input, to);
					return req instanceof win.Request ? nFetch.call(this, req, init) : req.then((r) => nFetch.call(this, r, init));
				}
				return nFetch.call(this, typeof input === 'string' || input instanceof win.URL ? env.sub(input) : input, init);
			},
			nFetch,
		));
		if (win.XMLHttpRequest)
			method(h, win.XMLHttpRequest.prototype, 'open', function (n, m, url, ...rest) {
				return n.call(this, m, env.sub(url), ...rest);
			});
		if (win.EventSource) {
			const NE = win.EventSource;
			construct(h, win, 'EventSource', ([url, o], nt) => Reflect.construct(NE, [env.sub(url), o], nt));
		}
	}

	// Response.type as the page's origin would see it: the worker's answers
	// are all same-origin to the browser
	if (win.fetch && win.Response) {
		const corsSet = new WeakSet();
		const opaqueSet = new WeakSet();
		const nFetch2 = win.fetch;
		const RP = win.Request?.prototype;
		const reqUrl = RP && Object.getOwnPropertyDescriptor(RP, 'url').get;
		const reqMode = RP && Object.getOwnPropertyDescriptor(RP, 'mode').get;
		const resUrl = Object.getOwnPropertyDescriptor(win.Response.prototype, 'url').get;
		const crossOrigin = (u) => {
			try {
				const o = new URL(env.unwrap(u), env.baseHref()).origin;
				return o !== env.origin() && /^https?:/.test(o);
			} catch {
				return false;
			}
		};
		replace(win, 'fetch', h.disguise(
			function fetch(input, init) {
				let mode = init?.mode;
				let url = input;
				if (RP && input instanceof win.Request) {
					url = reqUrl.call(input);
					mode ??= reqMode.call(input);
				}
				mode ??= 'cors';
				const p = nFetch2.call(this, input, init);
				if (mode === 'no-cors') {
					if (!crossOrigin(String(url))) return p;
					return p.then(() => {
						const e = win.Response.error();
						opaqueSet.add(e);
						return e;
					});
				}
				if (mode !== 'cors') return p;
				return p.then((r) => {
					if (crossOrigin(resUrl.call(r) || String(url))) corsSet.add(r);
					return r;
				});
			},
			nFetch2,
		));
		accessor(h, win.Response.prototype, 'type', function (g) {
			if (opaqueSet.has(this)) return 'opaque';
			if (corsSet.has(this)) return 'cors';
			return g.call(this);
		});
	}

	// a synchronous question to the service worker
	const ask = (op, params) => {
		try {
			const r = env.get(`${codec.full}!/${op}?${new URLSearchParams(params)}`);
			return r.ok ? r.text : '';
		} catch {
			return '';
		}
	};
	env.ask = ask;

	// --- WebSocket: to the relay, which splices the socket to the real server --
	const NWS = win.WebSocket;
	if (NWS) {
		const urls = new WeakMap();
		const wsBase = `${env.nativeOrigin.replace(/^http/, 'ws')}${env.base}w?`;
		const directList = String(env.cfg?.d ?? '').split(',').map((x) => x.trim().toLowerCase()).filter(Boolean);
		const direct = (host) => {
			if (!directList.length) return false;
			host = host.toLowerCase();
			return directList.some((d) => (d.startsWith('*.') ? host.endsWith(d.slice(1)) : host === d));
		};
		construct(h, win, 'WebSocket', ([url, protocols], nt) => {
			let u;
			// what a WebSocket does not take, the native one refuses in its own words
			try {
				u = new URL(String(url), env.baseHref());
			} catch {
				return Reflect.construct(NWS, [String(url)], nt);
			}
			if (u.protocol === 'http:') u.protocol = 'ws:';
			else if (u.protocol === 'https:') u.protocol = 'wss:';
			if ((u.protocol !== 'ws:' && u.protocol !== 'wss:') || u.hash) return Reflect.construct(NWS, [u.href], nt);
			// a host set up for direct WebSockets: the browser connects itself
			// (its own TLS, the proxy's origin as Origin, no relay in between)
			if (direct(u.hostname)) {
				const ws = protocols === undefined ? Reflect.construct(NWS, [u.href], nt) : Reflect.construct(NWS, [u.href, protocols], nt);
				urls.set(ws, u.href);
				return ws;
			}
			const cookieFor = (u) => {
				const co = env.origin();
				if (co === 'null') return '';
				try {
					const hu = new URL(u.href);
					hu.protocol = hu.protocol === 'wss:' ? 'https:' : 'http:';
					return env.cookieHeader(hu);
				} catch { return ''; }
			};
			if (env.conduit) return conduitSocket(nt.prototype, u, protocols, cookieFor(u));
			const o = env.origin();
			const cookie = cookieFor(u);
			const q = new URLSearchParams({ u: u.href, o });
			if (cookie) q.set('c', cookie);
			const ws = protocols === undefined ? Reflect.construct(NWS, [wsBase + q], nt) : Reflect.construct(NWS, [wsBase + q, protocols], nt);
			urls.set(ws, u.href);
			return ws;
		});
		accessor(h, NWS.prototype, 'url', function (g) {
			return urls.get(this) ?? g.call(this);
		});
		env.wsUrl = (ws) => urls.get(ws);

		// A conduit socket is an EventTarget wearing WebSocket.prototype, whose
		// members answer for it: instanceof, the prototype chain and the absence
		// of own properties are a WebSocket's.
		const sockets = new WeakMap(); // socket -> state
		const conduitSocket = (prototype, u, protocols, cookie) => {
			const list = protocols === undefined ? [] : (Array.isArray(protocols) ? protocols : [protocols]).map(String);
			// (throws: an invalid or repeated subprotocol)
			if (list.some((p, i) => !/^[!#$%&'*+\-.^_`|~\dA-Za-z]+$/.test(p) || list.indexOf(p) !== i)) new NWS('wss://cross.invalid/', list);
			const ws = new win.EventTarget();
			Object.setPrototypeOf(ws, prototype);
			const s = { url: u.href, state: 0, binaryType: 'blob', protocol: '', handlers: {}, tail: null, wire: null };
			sockets.set(ws, s);
			urls.set(ws, u.href);
			const headers = { 'User-Agent': win.navigator.userAgent, Origin: env.origin() };
			if (cookie) headers.Cookie = cookie;
			s.wire = env.conduit.open(u.href, list, headers, ({ event, data, code, reason }) => {
				if (event === 'open') {
					if (s.state !== 0) return;
					s.state = 1;
					// Epoxy does not report the server's pick; it takes the first
					s.protocol = list[0] ?? '';
					ws.dispatchEvent(new win.Event('open'));
				} else if (event === 'message') {
					if (s.state !== 1) return;
					if (typeof data !== 'string' && s.binaryType === 'blob') data = new win.Blob([data]);
					ws.dispatchEvent(new win.MessageEvent('message', { data, origin: u.origin }));
				} else if (event === 'error') {
					ws.dispatchEvent(new win.Event('error'));
				} else if (event === 'close') {
					s.state = 3;
					ws.dispatchEvent(new win.CloseEvent('close', { code, reason, wasClean: code !== 1006 }));
				}
			});
			return ws;
		};
		for (const [prop, read] of [
			['readyState', (s) => s.state],
			['protocol', (s) => s.protocol],
			['extensions', () => ''],
			['bufferedAmount', () => 0],
		])
			accessor(h, NWS.prototype, prop, function (g) {
				const s = sockets.get(this);
				return s ? read(s) : g.call(this);
			});
		accessor(
			h,
			NWS.prototype,
			'binaryType',
			function (g) {
				const s = sockets.get(this);
				return s ? s.binaryType : g.call(this);
			},
			function (set, v) {
				const s = sockets.get(this);
				if (!s) set.call(this, v);
				else if (v === 'blob' || v === 'arraybuffer') s.binaryType = v;
			},
		);
		for (const type of ['open', 'error', 'close', 'message'])
			accessor(
				h,
				NWS.prototype,
				`on${type}`,
				function (g) {
					const s = sockets.get(this);
					return s ? (s.handlers[type]?.fn ?? null) : g.call(this);
				},
				function (set, v) {
					const s = sockets.get(this);
					if (!s) return set.call(this, v);
					let slot = s.handlers[type];
					if (!slot) {
						slot = s.handlers[type] = { fn: null };
						this.addEventListener(type, (e) => slot.fn?.call(this, e));
					}
					slot.fn = typeof v === 'function' ? v : null;
				},
			);
		method(h, NWS.prototype, 'send', function (native, data) {
			const s = sockets.get(this);
			if (!s) return native.call(this, data);
			if (s.state === 0) throw domException(win, "Failed to execute 'send' on 'WebSocket': Still in CONNECTING state.", 'InvalidStateError');
			if (s.state !== 1) return;
			// what Epoxy takes: a string or an ArrayBuffer of its own
			let wire = data;
			if (data instanceof win.Blob) wire = data.arrayBuffer();
			else if (ArrayBuffer.isView(data)) wire = data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength);
			else if (data instanceof win.ArrayBuffer) wire = data.slice(0);
			else wire = String(data);
			// once a Blob is being read, later frames wait behind it
			if (!s.tail && !(wire instanceof win.Promise)) return s.wire.send(wire);
			const sent = (s.tail = (s.tail ?? win.Promise.resolve())
				.then(() => wire)
				.then((w) => {
					s.wire.send(w);
					if (s.tail === sent) s.tail = null;
				}));
		});
		method(h, NWS.prototype, 'close', function (native, ...args) {
			const s = sockets.get(this);
			if (!s) return native.call(this, ...args);
			const [code, reason] = args;
			if (code !== undefined && code !== 1000 && !(code >= 3000 && code <= 4999))
				throw domException(win, `Failed to execute 'close' on 'WebSocket': The code must be either 1000, or between 3000 and 4999. ${code} is neither.`, 'InvalidAccessError');
			if (s.state >= 2) return;
			s.state = 2;
			const end = () => s.wire.close(code, reason);
			if (s.tail) s.tail.then(end);
			else end();
		});
	}

	// --- workers ------------------------------------------------------------------
	// (a blob with no type is taken for XML, and the failure logged)
	const syncText = (url) => env.get(url, 'text/plain;charset=utf-8').text;
	const workerUrl = (url, kind) => {
		const s = env.blobIn(String(url));
		let u;
		try {
			u = new URL(s, env.baseHref());
		} catch {
			return s; // the native constructor refuses it
		}
		if (u.protocol === 'blob:' || u.protocol === 'data:') {
			// code the service worker never sees: wrap it here
			const code = syncText(u.href);
			const cfg = { ...env.cfg, u: env.blobOut(u.href), w: 1, c: '', ck: env.cookies?.jar.dump() ?? [], o: u.protocol === 'data:' ? 'null' : env.origin(), base: env.baseHref() };
			const runtime = syncText(env.cfg.s ?? `${env.nativeOrigin}${env.base}client.js`);
			// rl: the lines the runtime takes, to tell its frames from the code's
			cfg.rl = runtime.split('\n').length;
			const blob = new win.Blob([`self.$dy$cfg=${JSON.stringify(cfg)};${runtime}\n${rw.js(code)}`], { type: 'text/javascript' });
			const made = env.blobIn(win.URL.createObjectURL(blob));
			// all the service worker sees of what this worker fetches is that
			// URL: whose it is (a page's worker starting one can not say). Its
			// referrer is the origin in Gecko, nothing in Chrome
			env.swc?.postMessage({ dy: 'worker', blob: made, url: env.gecko && cfg.o !== 'null' ? `${cfg.o}/` : '', origin: cfg.o });
			return made;
		}
		if (u.protocol !== 'http:' && u.protocol !== 'https:') return s;
		if (u.origin !== env.origin()) {
			// Gecko throws nothing here: the worker fails to load, with an error event
			if (env.gecko) return codec.encode(new URL('https://cross.invalid/'));
			throw domException(win, `Failed to construct '${kind}': Script at '${u.href}' cannot be accessed from origin '${env.origin()}'.`, 'SecurityError');
		}
		return codec.encode(u);
	};
	for (const kind of ['Worker', 'SharedWorker']) {
		const NW = win[kind];
		if (!NW) continue;
		construct(h, win, kind, ([url, opts], nt) => {
			const args = [workerUrl(url, kind)];
			if (opts !== undefined) args.push(opts);
			return Reflect.construct(NW, args, nt);
		});
	}
	if (!env.isWindow && win.importScripts) {
		const nImport = win.importScripts;
		replace(win, 'importScripts', h.disguise(function importScripts(...urls) {
			return nImport.apply(this, urls.map((u) => {
				try {
					// (a blob: one loads unseen by the worker: a rewritten copy)
					const r = new URL(env.blobIn(String(u)), env.href());
					if (r.protocol === 'blob:') return env.blobScript(r.href);
					return r.protocol === 'http:' || r.protocol === 'https:' ? codec.encode(r) : u;
				} catch {
					return u;
				}
			}));
		}, nImport));
	}

	// --- service workers: never the real one --------------------------------------
	const nav = win.navigator;
	const NavP = Object.getPrototypeOf(nav);
	// a secure context: a potentially trustworthy URL (about:, data: and
	// blob: ones take after what made them) in a frame whose ancestors are
	// all secure contexts too
	const trustworthy = (href) => {
		try {
			const u = new URL(href);
			if (u.protocol === 'about:' || u.protocol === 'data:') return true;
			if (u.protocol === 'blob:') return trustworthy(u.pathname);
			const host = u.hostname;
			return u.protocol === 'https:' || u.protocol === 'wss:' || host === 'localhost' || host === '127.0.0.1' || host === '[::1]' || host.endsWith('.localhost');
		} catch {
			return true;
		}
	};
	const secure = (() => {
		if (!trustworthy(env.href())) return false;
		try {
			if (env.isTop()) return true;
			const pe = env.realParent()[KEY];
			return pe ? pe.secure !== false : true;
		} catch {
			return true;
		}
	})();
	env.secure = secure;
	if (Object.getOwnPropertyDescriptor(NavP, 'serviceWorker')) {
		if (!secure || env.origin() === 'null') {
			delete NavP.serviceWorker;
		} else {
			const regs = new Map();
			const SWC = win.ServiceWorkerContainer?.prototype ?? Object.prototype;
			const container = Object.create(SWC);
			const never = new Promise(() => {});
			const fake = (scope, scriptURL) => {
				const r = Object.create(win.ServiceWorkerRegistration?.prototype ?? Object.prototype);
				Object.defineProperties(r, {
					scope: { value: scope, enumerable: true },
					active: { value: null, enumerable: true },
					installing: { value: null, enumerable: true },
					waiting: { value: null, enumerable: true },
					navigationPreload: { value: { enable: async () => {}, disable: async () => {}, setHeaderValue: async () => {}, getState: async () => ({ enabled: false, headerValue: 'true' }) } },
					updateViaCache: { value: 'imports', enumerable: true },
					update: { value: async () => r },
					unregister: { value: async () => regs.delete(scope) },
					addEventListener: { value: () => {} },
					removeEventListener: { value: () => {} },
					showNotification: { value: async () => {} },
					getNotifications: { value: async () => [] },
				});
				void scriptURL;
				return r;
			};
			Object.defineProperties(container, {
				controller: { get: () => null, enumerable: true },
				ready: { get: () => never, enumerable: true },
				oncontrollerchange: { value: null, writable: true },
				onmessage: { value: null, writable: true },
				register: {
					value: async (url, o = {}) => {
						const s = new URL(String(url), env.baseHref());
						if (s.origin !== env.origin()) throw domException(win, "Failed to register a ServiceWorker: The origin of the provided scriptURL does not match the current origin.", 'SecurityError');
						const scope = new URL(o.scope ?? './', s).href;
						let r = regs.get(scope);
						if (!r) regs.set(scope, (r = fake(scope, s.href)));
						return r;
					},
				},
				getRegistration: { value: async (u) => regs.get(new URL(u ?? './', env.href()).href) ?? [...regs.values()][0] },
				getRegistrations: { value: async () => [...regs.values()] },
				startMessages: { value: () => {} },
				addEventListener: { value: () => {} },
				removeEventListener: { value: () => {} },
			});
			const nSW = Object.getOwnPropertyDescriptor(NavP, 'serviceWorker').get;
			Object.defineProperty(NavP, 'serviceWorker', {
				get: h.disguise(function () {
					return this instanceof win.Navigator ? container : nSW.call(this);
				}, nSW),
				enumerable: true,
				configurable: true,
			});
		}
	}
	if (!secure) {
		try {
			Object.defineProperty(win, 'isSecureContext', { value: false, configurable: true, enumerable: true, writable: false });
			for (const k of ['caches', 'cookieStore', 'sharedStorage']) delete win[k];
			if (win.crypto) {
				try {
					delete Object.getPrototypeOf(win.crypto).subtle;
				} catch {}
			}
		} catch {}
	}

	// --- WebRTC: nothing leaves the browser except through the operator's relay ---
	// Peer-to-peer media cannot cross a web proxy, and ICE would tell every
	// STUN/TURN server the page names (and the peer) the user's own addresses.
	// Every connection is therefore forced to relay-only through the proxy's
	// own TURN server (server/turn.js, asked for its short-lived credentials
	// the first time a page makes a connection), or the servers the operator
	// configured (cfg.rt.iceServers). With neither, ICE has nothing to gather
	// and the call fails. The page's own servers and policy are never used,
	// only kept to be read back by getConfiguration(). Unless the operator
	// asked for `direct` (cfg.rt.direct): then the connection is the page's own,
	// made from the user's machine, whose addresses its servers and its peer
	// see; a page that names no servers gets Google's public STUN. The native constructor
	// must not stay reachable: not through .constructor, not through the
	// prototype chain, not through setConfiguration().
	let builtin = null;
	const rtcServers = () => {
		if (env.cfg?.rt) return env.cfg.rt.iceServers ?? [];
		// an about:blank or srcdoc frame has no origin of its own to ask from
		if (env.parent?.rtcServers) return env.parent.rtcServers();
		if (builtin && Date.now() < builtin.until) return builtin.servers;
		let servers = [];
		let ttl = 60e3;
		try {
			const r = env.get(`${env.nativeOrigin}${env.cfg.b}rtc`);
			if (r.ok) {
				servers = JSON.parse(r.text).iceServers ?? [];
				if (servers.length) ttl = 6 * 3600e3;
			}
		} catch {}
		builtin = { servers, until: Date.now() + ttl };
		return servers;
	};
	env.rtcServers = rtcServers;
	const isObj = (o) => o !== null && (typeof o === 'object' || typeof o === 'function');
	const direct = () => (env.cfg?.rt ? !!env.cfg.rt.direct : (env.parent?.rtcDirect?.() ?? false));
	env.rtcDirect = direct;
	const STUN = [{ urls: 'stun:stun.l.google.com:19302' }];
	const open = (c) => {
		if (c !== undefined && c !== null && !isObj(c)) return c;
		if (c?.iceServers?.length) return c;
		const own = env.cfg?.rt?.iceServers;
		return { ...c, iceServers: own?.length ? own : STUN };
	};
	const fenced = (c) => {
		if (direct()) return open(c);
		return c === undefined || c === null || isObj(c) ? { ...c, iceServers: rtcServers(), iceTransportPolicy: 'relay' } : c;
	};
	const asked = new win.WeakMap();
	const askedOf = (c) => (isObj(c) ? { iceServers: c.iceServers, iceTransportPolicy: c.iceTransportPolicy } : null);
	const urlsOf = (list) => {
		try {
			return [...(list ?? [])].map((s) => {
				const o = { urls: Array.isArray(s.urls) ? [...s.urls] : [s.urls] };
				if (s.username !== undefined) o.username = s.username;
				if (s.credential !== undefined) o.credential = s.credential;
				return o;
			});
		} catch {
			return [];
		}
	};
	const rtcBuilt = new win.Map();
	for (const name of ['RTCPeerConnection', 'webkitRTCPeerConnection']) {
		const N = win[name];
		if (!N) continue;
		const R = rtcBuilt.get(N);
		if (R) Object.defineProperty(win, name, { value: R, writable: true, configurable: true, enumerable: false });
		else {
			rtcBuilt.set(
				N,
				construct(h, win, name, ([cfg, ...rest], nt) => {
					const pc = Reflect.construct(N, [fenced(cfg), ...rest], nt);
					asked.set(pc, askedOf(cfg));
					return pc;
				}),
			);
			method(h, N.prototype, 'setConfiguration', function (n, ...a) {
				if (a.length === 0) return n.call(this);
				const r = n.call(this, fenced(a[0]));
				asked.set(this, askedOf(a[0]));
				return r;
			});
			method(h, N.prototype, 'getConfiguration', function (n) {
				const c = n.call(this);
				const a = asked.get(this);
				if (a) {
					c.iceServers = urlsOf(a.iceServers);
					c.iceTransportPolicy = a.iceTransportPolicy ?? 'all';
				}
				return c;
			});
		}
	}
	if (win.WebTransport)
		construct(h, win, 'WebTransport', () => {
			throw domException(win, 'WebTransport is not available through this proxy.', 'NotSupportedError');
		});

	if (!env.isWindow) return;

	// --- popups ----------------------------------------------------------------
	const nOpen = win.open;
	win.open = h.disguise(
		function open(url, target, features) {
			let to = url === undefined || url === null ? '' : String(url);
			if (to !== '') {
				const u = env.resolve(to);
				if (u.protocol === 'http:' || u.protocol === 'https:') to = codec.encode(u);
				else if (u.protocol === 'blob:') to = env.blobIn(u.href);
				else if (u.protocol === 'javascript:') to = `javascript:${rw.js(decodeURIComponent(u.href.slice(11)))}`;
				else to = u.href;
			}
			let t = target === undefined ? '_blank' : String(target);
			if (t === '_top' || t === '_parent') {
				const w = t === '_top' ? env.topWin() : env.parentWin();
				if (w === win || w[KEY]) {
					if (to) w[KEY].navigate(url, false);
					return env.view(w, env);
				}
				t = '_self';
			}
			const w = nOpen.call(this, to, t, features);
			if (w) {
				try {
					env.adopt(w);
				} catch {}
				return env.view(w, env);
			}
			return w;
		},
		nOpen,
	);
	if (win.navigator.sendBeacon) {
		method(h, NavP, 'sendBeacon', function (n, url, data) {
			try {
				const u = env.resolve(String(url));
				if (u.protocol === 'http:' || u.protocol === 'https:') return n.call(this, codec.encode(u), data);
			} catch {}
			return n.call(this, url, data);
		});
	}
}
