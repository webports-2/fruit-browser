// dynamo's page runtime: runs first in every proxied document and worker.
//
// The service worker already proxies every request, so the runtime's job is
// narrow: tell the page what URL and origin it is at (location, document.URL,
// origin, cookies, storage partitions, postMessage origins, top/parent), keep
// navigations inside the proxy, and rewrite the few kinds of code a page can
// create at run time (eval, Function, inline handlers, injected markup).
import { createCodec } from '../shared/url.js';
import { createRewriter } from '../shared/rewrite.js';
import { SANDBOX_MARK } from '../shared/html.js';
import { KEY, realm, accessor, method, hidden, domException } from './core.js';
import { createLocation, createWorkerLocation, installGlobals } from './location.js';
import { installDom } from './dom.js';
import { installNet } from './net.js';
import { installStorage } from './storage.js';
import { installMisc } from './misc.js';
import { installBlob } from './blob.js';
import { conduitPage } from '../conduit/page.js';

// a runtime that dies while starting leaves its realm half-made (hooks without
// the helpers the rewritten code calls): say where, then let it propagate
function boot() {
	const g = self;
	try {
		start(g);
	} catch (e) {
		try {
			const s = g.document?.currentScript;
			g.console.error(
				`[dynamo] runtime failed to start in ${g.location?.href} (origin ${g.origin}, name "${g.name}", top ${g.top === g}, cfg ${String(s?.getAttribute('data-dy')).slice(0, 240)}):`,
				e,
			);
		} catch {}
		throw e;
	}
}

function start(g) {
	const isWindow = typeof g.window !== 'undefined' && g.window === g;
	let cfg;
	const adopt = isWindow ? g.$dy$adopt : null;
	if (adopt) {
		// evaluated by a parent's runtime into this about:blank realm, so
		// every function the runtime makes belongs to this realm
		try {
			delete g.$dy$adopt;
		} catch {}
		if (!g[KEY]) install(g, adopt.cfg, adopt.parent);
		return;
	}
	if (isWindow) {
		const s = g.document.currentScript;
		try {
			cfg = JSON.parse(s.getAttribute('data-dy'));
		} catch {
			return;
		}
		s.remove();
		if (g[KEY]) {
			// an iframe's initial about:blank Window is kept when the frame
			// navigates to a same-origin document (every proxied URL is): the
			// hooks are still in place, only the document is new
			g[KEY].reboot(cfg);
			return;
		}
	} else {
		if (g[KEY]) return;
		cfg = g.$dy$cfg;
		try {
			delete g.$dy$cfg;
		} catch {}
		if (!cfg) return;
	}
	install(g, cfg, null);
}

/**
 * The origin the proxy's files are served from. location.origin is the URL's,
 * and the URL about:srcdoc has none: Firefox answers "null" there, though the
 * document has its creator's origin, which window.origin gives.
 */
function nativeOriginOf(win, cfg) {
	const o = win.location.origin;
	if (o !== 'null') return o;
	if (win.origin && win.origin !== 'null') return win.origin;
	return cfg.s ? new URL(cfg.s).origin : o;
}

/**
 * The runtime's own synchronous requests, with the natives as they are before
 * any page script: a page's wrapper around open() (TikTok's makes http: into
 * https:) is not for these.
 */
function syncGet(win) {
	const X = win.XMLHttpRequest;
	if (!X) return null;
	const { apply } = win.Reflect;
	const P = X.prototype;
	const { open, send, overrideMimeType, getResponseHeader } = P;
	const status = Object.getOwnPropertyDescriptor(P, 'status').get;
	const responseText = Object.getOwnPropertyDescriptor(P, 'responseText').get;
	return (url, mime) => {
		const x = new X();
		apply(open, x, ['GET', url, false]);
		if (mime) apply(overrideMimeType, x, [mime]);
		apply(send, x, []);
		return { ok: apply(status, x, []) === 200, text: apply(responseText, x, []), type: apply(getResponseHeader, x, ['content-type']) ?? '' };
	};
}

/**
 * set up the runtime in `win` (this realm, or a same-origin child window)
 * @param {any} win
 * @param {object} cfg  { u, p, b, x, c, r, t, o, w }
 * @param {object | null} parentEnv  the creator, for about:blank children
 */
export function install(win, cfg, parentEnv) {
	const isWindow = typeof win.window !== 'undefined' && win.window === win;
	const h = realm(win);
	const nativeLocation = win.location;
	const proxyOrigin = nativeOriginOf(win, cfg);
	const codec = parentEnv?.codec ?? createCodec({ prefix: cfg.p, origin: proxyOrigin, codec: cfg.x });
	// (env.swc is set below, before anything can point a frame anywhere)
	const rw = parentEnv?.rw ?? createRewriter(codec, { frame: (u) => env.swc?.postMessage({ dy: 'frame', u }) });

	const env = {
		/** SpiderMonkey: its refusals are worded unlike V8's */
		gecko: typeof win.InternalError === 'function',
		KEY,
		win,
		h,
		cfg,
		codec,
		rw,
		isWindow,
		nativeLocation,
		nativeOrigin: proxyOrigin,
		parent: parentEnv,
		base: cfg.b,
	};
	// the service worker, before the page's navigator.serviceWorker is replaced
	try {
		// (each realm's own: a message's source client is the realm the
		// ServiceWorker object belongs to)
		env.swc = isWindow ? win.navigator.serviceWorker?.controller : null;
	} catch {}
	// conduit, likewise: this page hands the worker a port when it asks
	if (cfg.conduit && isWindow) {
		try {
			env.conduit = parentEnv ? parentEnv.conduit : conduitPage(win, `${proxyOrigin}${cfg.b}`, cfg.conduit);
		} catch {}
	}
	win[KEY] = env;
	Object.defineProperty(win, KEY, { enumerable: false });
	env.get = syncGet(win);
	// a blob: worker tells the service worker which it is (sw: rememberClient),
	// with the native fetch and before the page's code can block the thread
	if (!isWindow && nativeLocation.protocol === 'blob:') win.fetch(`${proxyOrigin}${cfg.p}!/worker?u=${encodeURIComponent(nativeLocation.href)}`).catch(() => {});

	// a realm the service worker does not control (about:blank, srcdoc,
	// blob: documents and workers in Chrome) gets every URL rewritten
	env.controlled = isWindow ? !!env.swc : !/^(?:blob|data):/.test(cfg.u ?? '');
	/** the proxy form of any URL a request from here would go to */
	env.sub = (u) => {
		let r;
		try {
			r = new URL(String(u), env.baseHref());
		} catch {
			return u;
		}
		if (r.protocol !== 'http:' && r.protocol !== 'https:') return u;
		if (r.origin === proxyOrigin) {
			if (r.pathname.startsWith(cfg.b)) return r.href;
			const o = env.origin();
			if (o === 'null') return u;
			// (the rest of the href as it is: an empty `?` or `#` with it)
			r = new URL(o + r.href.slice(r.origin.length));
		}
		return codec.encode(r);
	};

	// --- where this realm is -------------------------------------------------
	let opaque = false;
	let fallback = cfg.u;
	const nFrameEl = isWindow ? Object.getOwnPropertyDescriptor(win, 'frameElement')?.get : null;
	const nGetAttr = isWindow ? win.Element.prototype.getAttribute : null;
	const where = (c) => {
		opaque = c.o === 'null';
		fallback = c.u;
		if (isWindow && !opaque) {
			try {
				const fe = nFrameEl?.call(win);
				const sb = fe && nGetAttr.call(fe, 'sandbox');
				if (sb && sb.includes(SANDBOX_MARK)) opaque = true;
			} catch {}
		}
	};
	where(cfg);
	env.reboot = (next) => {
		env.cfg = next;
		where(next);
		inheritedOrigin = null;
		env.onreboot?.();
		hello();
	};
	env.href = () => {
		const r = codec.decode(nativeLocation.href);
		if (r !== null) return r;
		if (!isWindow && env.cfg.u) return env.cfg.u;
		return nativeLocation.href.startsWith('about:') ? nativeLocation.href : fallback;
	};
	let inheritedOrigin = parentEnv ? parentEnv.origin() : null;
	env.origin = () => {
		if (opaque) return 'null';
		const href = env.href();
		if (href.startsWith('about:') || href.startsWith('blob:') || href.startsWith('data:')) {
			if (href.startsWith('data:')) return 'null';
			if (inheritedOrigin) return inheritedOrigin;
			if (env.cfg.base) return new URL(env.cfg.base).origin;
			try {
				return new URL(href.slice(5)).origin;
			} catch {
				return 'null';
			}
		}
		try {
			return new URL(href).origin;
		} catch {
			return 'null';
		}
	};
	env.opaque = () => opaque;
	const ownRoot = `${proxyOrigin}/`;
	env.unwrap = (u) => {
		if (typeof u !== 'string') return u;
		if (codec.isProxied(u)) return codec.decode(u) ?? u;
		// a root-relative URL resolved against the proxy's origin
		if (u.startsWith(ownRoot) && !u.startsWith(proxyOrigin + cfg.b)) {
			const o = env.origin();
			if (o !== 'null') return o + u.slice(proxyOrigin.length);
		}
		return u;
	};
	const fullRe = new RegExp(`${codec.full.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&')}([^/?#\\s"'\`)<>]+)`, 'g');
	// root-relative URLs resolved against the proxy's own origin (outside dynamo's directory)
	const rootRe = new RegExp(`${proxyOrigin.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&')}(?=/(?!${cfg.b.slice(1).replace(/[.*+?^${}()|[\]\\/]/g, '\\$&')}))`, 'g');
	env.unwrapAll = (s) => {
		if (typeof s !== 'string' || s.indexOf(proxyOrigin) === -1) return s;
		s = s.replace(fullRe, (m, t) => codec.untoken(t) ?? m);
		const o = env.origin();
		return o === 'null' ? s : s.replace(rootRe, o);
	};
	env.baseHref = () => {
		if (!isWindow) return env.href();
		try {
			const b = Object.getOwnPropertyDescriptor(win.Node.prototype, 'baseURI').get.call(win.document);
			const r = codec.decode(b);
			if (r !== null) return r;
			if (b.startsWith('about:') || b.startsWith('blob:')) return parentEnv && inheritedOrigin ? parentEnv.baseHref() : (env.cfg.base ?? env.href());
			return b;
		} catch {
			return env.href();
		}
	};
	env.resolve = (u) => new URL(u, env.baseHref());

	env.navigate = (to, replace) => {
		let u;
		try {
			u = env.resolve(to);
		} catch (e) {
			// an invalid URL: the real Location refuses it in its own words
			nativeLocation[replace ? 'replace' : 'assign']?.(String(to));
			throw e;
		}
		let target;
		if (u.protocol === 'javascript:') target = `javascript:${rw.js(decodeURIComponent(u.href.slice(11)))}`;
		else if (u.protocol === 'http:' || u.protocol === 'https:') target = codec.encode(u);
		else if (u.protocol === 'data:') target = `${codec.full}!/data?u=${encodeURIComponent(u.href)}`;
		else target = env.blobIn ? env.blobIn(u.href) : u.href;
		if (replace) nativeLocation.replace(target);
		else nativeLocation.assign(target);
	};

	// --- the frame tree --------------------------------------------------------
	const desc = (name) => Object.getOwnPropertyDescriptor(win, name);
	const nParent = desc('parent')?.get;
	const nOpener = desc('opener')?.get;
	const nFrameElement = desc('frameElement')?.get;
	env.realParent = () => (nParent ? nParent.call(win) : win);
	env.realOpener = () => (nOpener ? nOpener.call(win) : null);
	const proxied = (w) => {
		try {
			return !!w[KEY];
		} catch {
			return false;
		}
	};
	env.isTop = () => {
		const p = env.realParent();
		return !p || p === win || !proxied(p);
	};
	env.parentWin = () => (env.isTop() ? win : env.realParent());
	env.topWin = () => {
		let w = win;
		for (let i = 0; i < 64; i++) {
			const e = w[KEY];
			const p = e ? e.realParent() : w.parent;
			if (!p || p === w || !proxied(p)) break;
			w = p;
		}
		return w;
	};
	env.top = () => env.view(env.topWin(), env);
	env.ancestorOrigins = () => {
		const list = [];
		let w = win;
		for (let i = 0; i < 64; i++) {
			const e = w[KEY];
			if (!e || e.isTop()) break;
			w = e.realParent();
			list.push(w[KEY].origin());
		}
		const o = Object.create(win.DOMStringList?.prototype ?? Object.prototype);
		Object.defineProperties(o, {
			length: { value: list.length },
			item: { value: (i) => list[i] ?? null },
			contains: { value: (s) => list.includes(s) },
		});
		list.forEach((v, i) => Object.defineProperty(o, i, { value: v, enumerable: true }));
		return o;
	};

	// the membrane: what a window (or its location) of another emulated
	// origin looks like from here
	const restricted = new WeakMap();
	// A window of a real other origin (a sandboxed frame has an opaque one):
	// the browser lets code read a few of its properties and throws on the
	// rest, symbols included, which is how a page reaches the postMessage of
	// the rewriter (x[$dy$pm]). This answers that symbol and passes the rest on.
	const crossed = new WeakMap();
	const crossWindow = (w) => {
		let p = crossed.get(w);
		if (!p) {
			const poster = (k) => {
				if (typeof k !== 'symbol') return null;
				return k === env.pmSym ? env : (env.symFor?.(k) ?? null);
			};
			p = new Proxy(Object.create(null), {
				get(_, k) {
					const owner = poster(k);
					if (owner) return owner.postFrom(w);
					const v = Reflect.get(w, k);
					if (k === 'window' || k === 'self' || k === 'parent' || k === 'top' || k === 'opener' || k === 'frames') return env.view(v, env);
					return typeof v === 'function' ? v.bind(w) : v;
				},
				set: (_, k, v) => Reflect.set(w, k, v),
				has(_, k) {
					if (poster(k)) return true;
					try {
						return Reflect.has(w, k);
					} catch {
						return false;
					}
				},
			});
			crossed.set(w, p);
		}
		return p;
	};
	env.view = (target, viewer) => {
		if (target === null || target === undefined || typeof target !== 'object') return target;
		let te;
		let isLoc = false;
		try {
			te = target[KEY];
			if (!te && target.window === target) {
				env.adopt(target);
				te = target[KEY];
			}
		} catch {
			// reading our own marker threw: another origin's window, or not a window
			try {
				if (target.window === target) return crossWindow(target);
			} catch {}
			return target;
		}
		if (!te) {
			te = locOwner.get(target);
			isLoc = !!te;
		}
		if (!te) return target;
		if (te.origin() === viewer.origin() && te.origin() !== 'null') return target;
		if (te === viewer) return target;
		let r = restricted.get(target);
		if (!r) {
			r = isLoc ? restrictedLocation(te) : restrictedWindow(target, te);
			restricted.set(target, r);
		}
		return r;
	};
	const locOwner = parentEnv?.locOwner ?? new WeakMap();
	env.locOwner = locOwner;
	// navigate another window from this realm, so the browser counts this
	// document as the initiator (referrer, Sec-Fetch-Site)
	env.navigateOther = (w, to, replace) => {
		let u;
		try {
			u = env.resolve(String(to));
		} catch {
			throw domException(win, `Failed to set the 'href' property on 'Location': '${to}' is not a valid URL.`, 'SyntaxError');
		}
		const target = u.protocol === 'http:' || u.protocol === 'https:' ? codec.encode(u) : u.href;
		const L = w.location;
		if (replace) L.replace(target);
		else L.assign(target);
	};
	// what a page may not touch across origins, refused in the engine's words
	const securityError = (what, verb = 'access') =>
		domException(
			win,
			env.gecko ? `Permission denied to ${verb} property ${typeof what === 'symbol' ? String(what) : `"${what}"`} on cross-origin object` : `Blocked a frame with origin "${env.origin()}" from accessing a cross-origin frame.`,
			'SecurityError',
		);
	// The members a cross-origin window or location does have, in the order an
	// engine lists them: all a page can ask about without being refused
	const CROSS_SYMBOLS = ['then', Symbol.toStringTag, Symbol.hasInstance, Symbol.isConcatSpreadable];
	const WINDOW_ACCESSORS = ['window', 'self', 'location', 'closed', 'frames', 'length', 'top', 'opener', 'parent'];
	const WINDOW_METHODS = ['close', 'focus', 'blur', 'postMessage'];
	const hiddenProp = (value) => ({ value, writable: false, enumerable: false, configurable: true });
	const crossDescriptor = (get, set) => ({ get, set, enumerable: false, configurable: true });
	const refusals = {
		defineProperty: (_, p) => {
			throw securityError(p, 'define');
		},
		deleteProperty: (_, p) => {
			throw securityError(p, 'delete');
		},
		getPrototypeOf: () => null,
		setPrototypeOf: () => false,
		preventExtensions: () => false,
	};
	function restrictedLocation(te) {
		const replace = h.disguise((u) => env.navigateOther(te.win, u, true), null, 'replace');
		const setHref = h.disguise((v) => env.navigateOther(te.win, v, false), null, 'set href');
		const KEYS = ['href', 'replace', ...CROSS_SYMBOLS];
		return new Proxy(Object.create(null), {
			...refusals,
			get(_, p) {
				if (p === 'replace') return replace;
				if (CROSS_SYMBOLS.includes(p) || p === Symbol.toPrimitive) return undefined;
				throw securityError(p, p === 'href' ? 'get' : 'access');
			},
			set(_, p, v) {
				if (p !== 'href') throw securityError(p);
				env.navigateOther(te.win, v, false);
				return true;
			},
			has(_, p) {
				if (KEYS.includes(p)) return true;
				throw securityError(p);
			},
			ownKeys: () => KEYS,
			getOwnPropertyDescriptor(_, p) {
				if (p === 'href') return crossDescriptor(undefined, setHref);
				if (p === 'replace') return hiddenProp(replace);
				if (CROSS_SYMBOLS.includes(p)) return hiddenProp(undefined);
				throw securityError(p);
			},
		});
	}
	function restrictedWindow(w, te) {
		let self_;
		const bound = new Map();
		const fn = (name, f) => {
			let b = bound.get(name);
			if (!b) bound.set(name, (b = f));
			return b;
		};
		self_ = new Proxy(Object.create(null), {
			get(_, p) {
				switch (p) {
					case 'window':
					case 'self':
					case 'frames':
						return self_;
					case 'top':
					case '$dy$top':
						return env.view(te.topWin(), env);
					case 'parent':
						return env.view(te.parentWin(), env);
					case 'opener':
						return env.view(te.realOpener(), env);
					case 'closed':
						return w.closed;
					case 'length':
						return w.length;
					case 'location':
					case '$dy$loc$':
						return env.view(te.location, env);
					case 'postMessage':
						return fn('postMessage', h.disguise((...a) => env.postTo(w, ...a), null, 'postMessage'));
					case 'close':
						return fn('close', () => w.close());
					case 'focus':
						return fn('focus', () => w.focus());
					case 'blur':
						return fn('blur', () => w.blur());
					case 'then':
					case Symbol.toPrimitive:
					case Symbol.toStringTag:
						return undefined;
				}
				if (typeof p === 'string' && /^\d+$/.test(p)) return env.view(w[p], env);
				if (typeof p === 'string') {
					// a named child frame: another origin's window still gives
					// those to code of the child's own origin (reCAPTCHA's bframe
					// reaches its sibling anchor frame through the parent)
					for (let i = 0; i < w.length; i++) {
						let c;
						try {
							c = w[i];
							if (c.name !== p) continue;
						} catch {
							continue;
						}
						const v = env.view(c, env);
						if (v === c) return c;
					}
				}
				if (typeof p === 'symbol') {
					// x[$dy$pm]: postMessage, from whichever realm the code runs in
					const owner = env.symFor?.(p);
					if (owner) return owner.postFrom(w);
					return undefined;
				}
				throw securityError(p);
			},
			set(_, p, v) {
				if (p === 'location' || p === '$dy$loc$') {
					env.navigateOther(w, v, false);
					return true;
				}
				throw securityError(p);
			},
			has(_, p) {
				if (WINDOW_ACCESSORS.includes(p) || WINDOW_METHODS.includes(p) || CROSS_SYMBOLS.includes(p) || p === '$dy$loc$' || p === '$dy$top') return true;
				if (typeof p === 'string' && /^\d+$/.test(p) && p < w.length) return true;
				throw securityError(p);
			},
			ownKeys: () => [...Array.from({ length: w.length }, (_, i) => String(i)), ...WINDOW_ACCESSORS, ...WINDOW_METHODS, ...CROSS_SYMBOLS],
			getOwnPropertyDescriptor(_, p) {
				if (WINDOW_ACCESSORS.includes(p))
					return crossDescriptor(
						h.disguise(() => self_[p], null, `get ${p}`),
						p === 'location' ? h.disguise((v) => env.navigateOther(w, v, false), null, 'set location') : undefined,
					);
				if (WINDOW_METHODS.includes(p)) return hiddenProp(self_[p]);
				if (CROSS_SYMBOLS.includes(p)) return hiddenProp(undefined);
				if (typeof p === 'string' && /^\d+$/.test(p) && p < w.length) return { value: self_[p], writable: false, enumerable: true, configurable: true };
				throw securityError(p);
			},
		});
		return self_;
	}

	// a same-origin window the page reached before it ran any code of its
	// own (an about:blank frame, a window.open('') popup)
	// documents adoption was tried on: once is enough (a sandboxed frame
	// without allow-scripts refuses the eval every time). Keyed on the
	// document, since a frame's WindowProxy outlives its navigations
	const tried = parentEnv?.tried ?? new WeakSet();
	env.tried = tried;
	env.adopt = (w) => {
		try {
			if (w === win || w[KEY]) return;
			const doc = w.document;
			if (tried.has(doc)) return;
			const href = w.location.href;
			if (codec.isProxied(href)) {
				// an HTML document boots its own runtime; an image, a PDF or a
				// text document never gets one
				const d = w.document;
				if (/html|xml/i.test(d.contentType) && d.readyState === 'loading') return;
			}
			tried.add(doc);
			const next = { ...env.cfg, u: codec.decode(href) ?? href, c: undefined };
			let scripts = true;
			try {
				const fe = Object.getOwnPropertyDescriptor(w, 'frameElement')?.get?.call(w);
				const sb = fe && fe.getAttribute ? win.Element.prototype.getAttribute.call(fe, 'sandbox') : null;
				if (sb !== null && sb !== undefined && !/(?:^|\s)allow-scripts(?:\s|$)/i.test(sb)) scripts = false;
			} catch {}
			const src = scripts ? env.runtimeSource() : '';
			if (src) {
				Object.defineProperty(w, '$dy$adopt', { value: { cfg: next, parent: env }, configurable: true });
				// the child's own eval, before anything can have replaced it
				try {
					w.eval(src);
				} catch {}
			}
			if (!w[KEY]) install(w, next, env);
		} catch {}
	};
	// the runtime's own source, to evaluate in children (from the HTTP cache)
	let source = parentEnv?.runtimeSource?.() ?? null;
	env.runtimeSource = () => {
		if (source === null && isWindow) {
			source = '';
			try {
				const r = env.get(env.cfg.s ?? `${proxyOrigin}${env.base}client.js`);
				if (r.ok) source = r.text;
			} catch {}
		}
		return source;
	};

	// --- the pieces ----------------------------------------------------------------
	env.location = isWindow ? createLocation(env) : createWorkerLocation(env);
	locOwner.set(env.location, env);
	// eval and its indirect forms
	const nativeEval = win.eval;
	env.evalFn = h.disguise(
		{
			eval(x) {
				return nativeEval(typeof x === 'string' ? rw.js(x) : x);
			},
		}.eval,
		nativeEval,
	);
	env.meta = (m) => {
		try {
			if (m && typeof m.url === 'string' && m.url.startsWith('blob:') && env.blobOut) m.url = env.blobOut(m.url);
			if (m && typeof m.url === 'string' && codec.isProxied(m.url)) {
				const realUrl = codec.decode(m.url);
				const resolve = m.resolve;
				m.url = realUrl;
				if (typeof resolve === 'function')
					m.resolve = (s) => env.unwrap(resolve.call(m, s));
			}
		} catch {}
		return m;
	};
	if (cfg.rl) h.lines = cfg.rl;
	installGlobals(env);

	if (isWindow) installWindow(env, nParent, nOpener, nFrameElement);
	else {
		// a worker: its location and origin
		accessor(h, win.WorkerGlobalScope?.prototype, 'location', () => env.location);
		accessor(h, win.WorkerGlobalScope?.prototype, 'origin', () => env.origin());
	}
	installDom(env);
	installNet(env);
	installBlob(env);
	installStorage(env);
	installMisc(env);

	function hello() {
		try {
			env.swc?.postMessage({ dy: 'hello', url: env.href(), origin: env.origin(), top: env.isTop() });
		} catch {}
	}
	if (isWindow && !parentEnv) hello();
	return env;
}

function installWindow(env, nParent, nOpener, nFrameElement) {
	const { win, h } = env;
	const redefine = (name, get, set) => {
		const d = Object.getOwnPropertyDescriptor(win, name);
		if (!d) return;
		const nd = { configurable: d.configurable, enumerable: d.enumerable, get: h.disguise(get, d.get) };
		if (d.set || set) nd.set = h.disguise(set ?? function (v) {
			Object.defineProperty(win, name, { value: v, writable: true, configurable: true, enumerable: true });
		}, d.set);
		try {
			Object.defineProperty(win, name, nd);
		} catch {}
	};
	redefine('parent', () => env.view(env.parentWin(), env));
	redefine('opener', () => {
		const o = env.realOpener();
		if (!o) return o;
		try {
			if (!o[KEY] && !o.document) return null;
		} catch {
			return null;
		}
		return env.view(o, env);
	});
	redefine('frameElement', () => {
		if (env.isTop()) return null;
		const p = env.realParent();
		if (p[KEY].origin() !== env.origin()) return null;
		return nFrameElement.call(win);
	});
	redefine('origin', () => env.origin());
}

boot();
