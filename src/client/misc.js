// Messaging, history, code from strings, and what stacks, timings and styles
// say about URLs.
import { CSS_URL_PROPS, KEY, accessor, construct, method, hidden, domException, replace } from './core.js';
import { postForm } from '../shared/post.js';

export function installMisc(env) {
	const { win, h, codec, rw } = env;

	// --- code from strings ---------------------------------------------------------
	const rewriteArgs = (args) => args.map((a) => (typeof a === 'string' ? rw.js(a) : a));
	const F = win.Function;
	const wrapCtor = (C) => {
		if (!C) return C;
		const P = new Proxy(C, {
			apply: (t, self, args) => Reflect.apply(t, self, rewriteArgs(args.map(String))),
			construct: (t, args, nt) => Reflect.construct(t, rewriteArgs(args.map(String)), nt === P ? t : nt),
		});
		h.disguised.set(P, h.fnToString.call(C));
		h.proxied.add(P);
		try {
			Object.defineProperty(C.prototype, 'constructor', { value: P, writable: true, configurable: true });
		} catch {}
		return P;
	};
	const FP = wrapCtor(F);
	Object.defineProperty(win, 'Function', { value: FP, writable: true, configurable: true, enumerable: false });
	try {
		wrapCtor(Object.getPrototypeOf(async () => {}).constructor === F ? null : win.eval('(async function(){})').constructor);
		wrapCtor(win.eval('(function*(){})').constructor);
		wrapCtor(win.eval('(async function*(){})').constructor);
	} catch {}
	for (const name of ['setTimeout', 'setInterval']) {
		const n = win[name];
		if (typeof n !== 'function') continue;
		replace(
			win,
			name,
			h.disguise(
				{
					[name](fn, ...rest) {
						return n.call(this, typeof fn === 'string' ? rw.js(fn) : fn, ...rest);
					},
				}[name],
				n,
			),
		);
	}

	// --- postMessage ------------------------------------------------------------------
	// Code calls x[$dy$pm](...) (see the rewriter): $dy$pm is this realm's own
	// symbol, so the function that calls the native postMessage is always one
	// of the sender's, and the browser reports the right source.
	const sym = Symbol('postMessage');
	env.pmSym = sym;
	hidden(win, '$dy$pm', { value: sym });
	const nPost = win.postMessage ?? win.DedicatedWorkerGlobalScope?.prototype?.postMessage;
	const posters = new WeakMap();
	const targetOriginOf = (t) => {
		if (t === '*') return '*';
		if (t === '/') return env.origin();
		try {
			return new URL(t).origin;
		} catch (e) {
			nPost.call(win, null, t); // an invalid origin: the engine refuses it in its own words
			throw e;
		}
	};
	const isWin = (o) => {
		try {
			return o !== null && typeof o === 'object' && o.window === o;
		} catch {
			return true; // a cross-origin WindowProxy
		}
	};
	/** postMessage to window `target`, from this realm */
	env.postTo = (target, message, a2, a3) => {
		// (message, targetOrigin, transfer) or (message, options): the second
		// argument picks the overload as WebIDL does. Anything that is an object
		// (an array too: postMessage(m, [port]) reads its options from the array
		// and finds none), null and undefined (one argument) are the options.
		let to = '/';
		let transfer = [];
		if (a2 === null || a2 === undefined) {
			// no options
		} else if (typeof a2 === 'object' || typeof a2 === 'function') {
			to = a2.targetOrigin === undefined ? '/' : String(a2.targetOrigin);
			transfer = a2.transfer ?? [];
		} else {
			to = String(a2);
			if (a3 !== undefined) transfer = a3;
		}
		const want = targetOriginOf(to);
		let te = null;
		try {
			te = target[KEY];
		} catch {}
		if (want !== '*') {
			if (te) {
				if (te.origin() !== want) return;
			} else {
				// not ours (the host page): only its real origin matches
				try {
					if (target.location.origin !== want) return;
				} catch {
					return;
				}
			}
		}
		return nPost.call(target, message, { targetOrigin: '*', transfer });
	};
	env.postFrom = (target) => {
		let f = posters.get(target);
		if (!f) {
			f = h.disguise((...a) => env.postTo(target, ...a), nPost, 'postMessage');
			posters.set(target, f);
		}
		return f;
	};
	if (env.isWindow) {
		// (redeclarable: a script may have its own `const { postMessage } = window`)
		hidden(win, '$dy$post', { value: h.disguise((...a) => env.postTo(win, ...a), nPost, 'postMessage'), writable: true, configurable: true });
		// every realm in this tab learns every other realm's symbol
		const reg = registry(env);
		const getterFor = (owner) =>
			owner.h.disguise(
				function () {
					if (isWin(this)) {
						const v = owner.view(this, owner);
						if (v !== this) return v.postMessage; // the membrane's own
						return owner.postFrom(this);
					}
					return this.postMessage;
				},
				null,
				'get postMessage',
			);
		const setter = h.disguise(
			function (v) {
				// x.postMessage = f (rewritten to x[$dy$pm] = f): an own property, as before
				Object.defineProperty(this, 'postMessage', { value: v, writable: true, enumerable: true, configurable: true });
			},
			null,
			'set postMessage',
		);
		const define = (realmEnv, owner) => {
			try {
				const d = { get: getterFor(owner), set: setter, configurable: true, enumerable: false };
				Object.defineProperty(realmEnv.win.Object.prototype, owner.pmSym, d);
				// objects without a prototype answer through their hidden one,
				// which every realm has to recognise as one
				if (realmEnv.np) Object.defineProperty(realmEnv.np, owner.pmSym, d);
				if (owner.np) realmEnv.nps?.add(owner.np);
			} catch {}
		};
		const me = new WeakRef(env);
		const join = () => {
			for (let i = reg.length - 1; i >= 0; i--) if (!reg[i].deref()) reg.splice(i, 1);
			for (const ref of reg) {
				const other = ref.deref();
				if (!other || other === env) continue;
				define(other, env);
				define(env, other);
			}
			define(env, env);
			if (!reg.includes(me)) reg.push(me);
		};
		join();
		win.addEventListener('pagehide', (e) => {
			if (e.persisted) return;
			for (const ref of reg) {
				const other = ref.deref();
				try {
					if (other && other !== env) {
						delete other.win.Object.prototype[sym];
						if (other.np) delete other.np[sym];
					}
				} catch {}
			}
			const i = reg.indexOf(me);
			if (i !== -1) reg.splice(i, 1);
		});
		// a reused Window (about:blank -> a document) joins again
		const prev = env.onreboot;
		env.onreboot = () => {
			prev?.();
			join();
		};
		env.symFor = (s) => {
			for (const ref of reg) {
				const o = ref.deref();
				if (o && o.pmSym === s) return o;
			}
			return null;
		};
	} else {
		hidden(win, '$dy$post', { value: nPost ? h.disguise((...a) => nPost.apply(win, a), nPost, 'postMessage') : undefined, writable: true, configurable: true });
		const d = {
			get() {
				return this.postMessage;
			},
			set(v) {
				Object.defineProperty(this, 'postMessage', { value: v, writable: true, enumerable: true, configurable: true });
			},
			configurable: true,
		};
		Object.defineProperty(win.Object.prototype, sym, d);
		if (env.np) Object.defineProperty(env.np, sym, d);
	}

	// what a message event says about where it came from
	if (win.MessageEvent) {
		const ME = win.MessageEvent.prototype;
		const nSource = Object.getOwnPropertyDescriptor(ME, 'source').get;
		accessor(h, ME, 'origin', function (g) {
			const o = g.call(this);
			const src = nSource.call(this);
			if (src && isWin(src)) {
				try {
					const se = src[KEY];
					if (se) return se.origin();
				} catch {}
				return o;
			}
			const t = this.target ?? this.currentTarget;
			if (t && env.wsUrl && win.WebSocket && t instanceof win.WebSocket) {
				const u = env.wsUrl(t);
				if (u) return new URL(u).origin.replace(/^http/, 'ws');
			}
			if (t && win.EventSource && t instanceof win.EventSource) {
				try {
					return new URL(env.unwrap(t.url)).origin;
				} catch {}
			}
			if (o === env.nativeOrigin) return env.origin();
			return o;
		});
		accessor(h, ME, 'source', function (g) {
			const s = g.call(this);
			return s && isWin(s) ? env.view(s, env) : s;
		});
	}

	if (!env.isWindow) {
		installErrors(env);
		return;
	}

	// --- history and the Navigation API --------------------------------------------
	const HP = win.History.prototype;
	// A page can call one realm's History.prototype on another's history: YouTube
	// takes pristine prototypes from a throwaway iframe and binds what it finds
	// there to window.history. The call acts on the document the history
	// belongs to, so that document's runtime answers it, not the realm the
	// function came from (an about:blank frame, which refuses every URL).
	const histories = env.parent?.histories ?? new WeakMap();
	env.histories = histories;
	try {
		histories.set(win.history, env);
	} catch {}
	for (const m of ['pushState', 'replaceState']) {
		method(h, HP, m, function (n, state, title, url) {
			if (url === undefined || url === null) return n.call(this, state, title);
			const e = histories.get(this) ?? env;
			let u;
			try {
				u = e.resolve(String(url));
			} catch {}
			const cur = new URL(e.href());
			if (!u || u.origin !== cur.origin || (u.protocol !== 'http:' && u.protocol !== 'https:')) {
				// Gecko's refusal names no URL: have it refuse one of its own
				if (env.gecko) n.call(this, null, '', 'https://cross.invalid/');
				throw domException(win, `Failed to execute '${m}' on 'History': A history state object with URL '${u?.href ?? url}' cannot be created in a document with origin '${e.origin()}' and URL '${e.href()}'.`, 'SecurityError');
			}
			return n.call(this, state, title, e.codec.encode(u));
		});
	}
	const NHE = win.NavigationHistoryEntry?.prototype;
	if (NHE) accessor(h, NHE, 'url', function (g) {
		return env.unwrap(g.call(this));
	});
	const ND = win.NavigationDestination?.prototype;
	const nDestUrl = ND && Object.getOwnPropertyDescriptor(ND, 'url')?.get;
	if (ND) accessor(h, ND, 'url', function (g) {
		return env.unwrap(g.call(this));
	});
	const NP = win.Navigation?.prototype;
	if (NP) {
		method(h, NP, 'navigate', function (n, url, opts) {
			const u = env.resolve(String(url));
			return n.call(this, u.protocol.startsWith('http') ? codec.encode(u) : u.href, opts);
		});
	}
	const HCE = win.HashChangeEvent?.prototype;
	if (HCE)
		for (const p of ['oldURL', 'newURL'])
			accessor(h, HCE, p, function (g) {
				return env.unwrap(g.call(this));
			});

	// the safety net: a navigation of this frame to anywhere outside the
	// proxy is stopped and sent through it
	if (win.navigation && nDestUrl) {
		win.navigation.addEventListener('navigate', (e) => {
			const dest = nDestUrl.call(e.destination);
			if (codec.isProxied(dest) || !e.cancelable || e.hashChange) return;
			let real;
			try {
				const u = new URL(dest);
				if (u.protocol !== 'http:' && u.protocol !== 'https:') return;
				if (u.origin === env.nativeOrigin) {
					if (u.pathname.startsWith(env.base)) return; // ours
					real = env.origin() + u.href.slice(u.origin.length); // an escaped root-relative URL
				} else real = u.href;
			} catch {
				return;
			}
			e.preventDefault();
			const to = codec.encode(real);
			if (e.formData) postForm(win.document, real, e.formData, e.sourceElement?.enctype);
			else if (e.navigationType === 'replace') env.nativeLocation.replace(to);
			else env.nativeLocation.assign(to);
		});
	}

	// tell the host page where the proxied top is now (same-document
	// navigations fire no load event in the host's iframe)
	if (env.isTop()) {
		const host = env.realParent();
		let last = '';
		const tell = () => {
			const u = env.href();
			if (u === last || host === win) return;
			last = u;
			try {
				nPost.call(host, { dynamo: 'url', url: u, title: win.document.title }, '*');
			} catch {}
		};
		win.addEventListener('popstate', tell);
		win.addEventListener('hashchange', tell);
		win.navigation?.addEventListener('navigatesuccess', tell);
		const nPush = HP.pushState;
		const nReplace = HP.replaceState;
		HP.pushState = h.disguise(function (...a) {
			const r = nPush.apply(this, a);
			tell();
			return r;
		}, nPush);
		HP.replaceState = h.disguise(function (...a) {
			const r = nReplace.apply(this, a);
			tell();
			return r;
		}, nReplace);
	}

	installErrors(env);

	// --- media session artwork: images the browser fetches by itself -------------
	const MM = win.MediaMetadata;
	if (MM && env.sub) {
		const map = (list, fn) => (list === undefined || list === null ? list : Array.from(list, (a) => (a?.src === undefined ? a : { src: fn(a.src), sizes: a.sizes, type: a.type })));
		construct(h, win, 'MediaMetadata', ([init], nt) => {
			const args = init === undefined || init === null ? [] : [{ title: init.title, artist: init.artist, album: init.album, artwork: map(init.artwork, env.sub) ?? [] }];
			return Reflect.construct(MM, args, nt);
		});
		accessor(
			h,
			MM.prototype,
			'artwork',
			function (g) {
				return win.Object.freeze(map(g.call(this), env.unwrap));
			},
			function (s, v) {
				s.call(this, map(v, env.sub));
			},
		);
	}

	// --- what timings and computed styles say about URLs ------------------------------
	const PE = win.PerformanceEntry?.prototype;
	if (PE) {
		// dynamo's own requests (the runtime, its synchronous questions) are not
		// the page's: no listing shows them
		const nName = Object.getOwnPropertyDescriptor(PE, 'name').get;
		const own = `${env.nativeOrigin}${env.base}`;
		const proxiedUrls = codec.full;
		const asked = `${codec.full}!/`;
		const ours = (e) => {
			const n = nName.call(e);
			return n.startsWith(own) && (!n.startsWith(proxiedUrls) || n.startsWith(asked));
		};
		const theirs = (list) => list.filter((e) => !ours(e));
		for (const P of [win.Performance?.prototype, win.PerformanceObserverEntryList?.prototype]) {
			if (!P) continue;
			const nAll = P.getEntries;
			const nByType = P.getEntriesByType;
			method(h, P, 'getEntries', function (n) {
				return theirs(n.call(this));
			});
			method(h, P, 'getEntriesByType', function (n, type) {
				return theirs(n.call(this, type));
			});
			// by the name the page knows
			method(h, P, 'getEntriesByName', function (n, name, type) {
				if (name === undefined) return n.call(this);
				const all = type === undefined ? nAll.call(this) : nByType.call(this, type);
				return theirs(all).filter((e) => env.unwrap(nName.call(e)) === String(name));
			});
		}
		accessor(h, PE, 'name', function (g) {
			return env.unwrap(g.call(this));
		});

		// Everything is same-origin to the browser, so it tells all about every
		// resource, and a worker's start besides. A page without a proxy learns
		// next to nothing about another origin's (without Timing-Allow-Origin),
		// and Turnstile sends what it learns about its own script home.
		const HIDDEN = {
			redirectStart: 0, redirectEnd: 0, domainLookupStart: 0, domainLookupEnd: 0, connectStart: 0, connectEnd: 0,
			secureConnectionStart: 0, requestStart: 0, responseStart: 0, firstInterimResponseStart: 0, finalResponseHeadersStart: 0,
			transferSize: 0, encodedBodySize: 0, decodedBodySize: 0, nextHopProtocol: '', contentType: '', contentEncoding: '', deliveryType: '',
		};
		const foreign = (e) => {
			try {
				return new URL(env.unwrap(nName.call(e))).origin !== env.origin();
			} catch {
				return false;
			}
		};
		const protocol = (e) => (env.unwrap(nName.call(e)).startsWith('https:') ? 'h2' : 'http/1.1');
		const RT = win.PerformanceResourceTiming?.prototype;
		if (RT) {
			for (const [prop, value] of Object.entries(HIDDEN))
				accessor(h, RT, prop, function (g) {
					return foreign(this) ? value : g.call(this);
				});
			accessor(h, RT, 'fetchStart', function (g) {
				return foreign(this) ? this.startTime : g.call(this);
			});
			accessor(h, RT, 'workerStart', function (g) {
				g.call(this);
				return 0;
			});
			// the engine names no protocol for what a service worker answered
			accessor(h, RT, 'nextHopProtocol', function (g) {
				return g.call(this) || (foreign(this) ? '' : protocol(this));
			});
		}
		// toJSON reads past the getters
		for (const iface of ['PerformanceEntry', 'PerformanceResourceTiming', 'PerformanceNavigationTiming']) {
			const P = win[iface]?.prototype;
			if (P && Object.hasOwn(P, 'toJSON'))
				method(h, P, 'toJSON', function (n) {
					const json = n.call(this);
					if ('workerStart' in json) json.workerStart = 0;
					if (json.entryType === 'resource' && foreign(this)) {
						for (const k in HIDDEN) if (k in json) json[k] = HIDDEN[k];
						json.fetchStart = json.startTime;
						if (json.serverTiming) json.serverTiming = new win.Array();
					} else if (json.nextHopProtocol === '') json.nextHopProtocol = protocol(this);
					json.name = env.unwrap(json.name);
					return json;
				});
		}
	}
	// computed styles answer named properties through an interceptor, with
	// no accessor to hook: their URLs are fixed on the way out instead
	const nGCS = win.getComputedStyle;
	if (nGCS) {
		const views = new WeakMap();
		const proxyOrigin = env.nativeOrigin;
		win.getComputedStyle = h.disguise(
			function getComputedStyle(...a) {
				const cs = nGCS.apply(this, a);
				let v = views.get(cs);
				if (v) return v;
				const bound = new Map();
				v = new Proxy(cs, {
					get(t, p) {
						const r = Reflect.get(t, p, t);
						if (typeof r === 'function') {
							let b = bound.get(p);
							if (!b) bound.set(p, (b = r.bind(t)));
							return b;
						}
						return typeof r === 'string' && r.indexOf(proxyOrigin) !== -1 ? env.unwrapAll(r) : r;
					},
					set: (t, p, val) => Reflect.set(t, p, val, t),
				});
				views.set(cs, v);
				return v;
			},
			nGCS,
		);
	}
	const CSD = win.CSSStyleDeclaration?.prototype;
	if (CSD) {
		const fix = (v) => (typeof v === 'string' && (v.indexOf(codec.full) !== -1 || v.indexOf(env.nativeOrigin) !== -1) ? env.unwrapAll(v) : v);
		method(h, CSD, 'getPropertyValue', function (n, p) {
			return fix(n.call(this, p));
		});
		// (the named properties live on CSSStyleProperties / CSS2Properties in newer engines)
		for (const P of new Set([CSD, win.CSSStyleProperties?.prototype, win.CSS2Properties?.prototype]))
			if (P)
				for (const p of [...CSS_URL_PROPS, 'cssText'])
					accessor(h, P, p, function (g) {
						return fix(g.call(this));
					});
	}
}

/** the WeakRef list of every runtime in this tab, found through the frame tree */
function registry(env) {
	if (env.parent?.registry) return (env.registry = env.parent.registry);
	const candidates = [];
	try {
		candidates.push(env.realParent());
	} catch {}
	try {
		candidates.push(env.realOpener());
	} catch {}
	for (const w of candidates) {
		try {
			const e = w && w !== env.win ? w[KEY] : null;
			if (e?.registry) return (env.registry = e.registry);
		} catch {}
	}
	return (env.registry = []);
}

function installErrors(env) {
	const { win, h } = env;
	const E = win.Error;
	// V8 builds a stack through Error.prepareStackTrace. Firefox has
	// captureStackTrace and the property too, and ignores it: only an engine
	// that uses the hook gets the V8 treatment
	const v8 = (() => {
		if (typeof E.captureStackTrace !== 'function') return false;
		const had = Object.getOwnPropertyDescriptor(E, 'prepareStackTrace');
		try {
			E.prepareStackTrace = () => 'probe';
			return new E().stack === 'probe';
		} catch {
			return false;
		} finally {
			try {
				if (had) Object.defineProperty(E, 'prepareStackTrace', had);
				else delete E.prepareStackTrace;
			} catch {}
		}
	})();
	if (v8) {
		// V8: format stacks as V8 does, with real URLs
		let user;
		const fmt = (err, all) => {
			const frames = all.filter((f) => !h.ours(String(f)));
			if (user) return user(err, frames);
			let head;
			try {
				head = E.prototype.toString.call(err);
			} catch {
				head = 'Error';
			}
			let s = head;
			for (const f of frames) s += `\n    at ${env.unwrapAll(String(f))}`;
			return s;
		};
		Object.defineProperty(E, 'prepareStackTrace', {
			get: () => (user ? user : undefined),
			set: (f) => {
				user = typeof f === 'function' ? (err, frames) => f(err, frames) : null;
			},
			configurable: true,
			enumerable: false,
		});
		// the engine reads the internal hook: keep ours in place
		try {
			Object.defineProperty(E, 'prepareStackTrace', { value: fmt, writable: true, configurable: true, enumerable: false });
			const real = fmt;
			Object.defineProperty(E, 'prepareStackTrace', {
				get: () => real,
				set: (f) => {
					user = typeof f === 'function' && f !== real ? f : null;
				},
				configurable: true,
				enumerable: false,
			});
		} catch {}
	} else if (Object.getOwnPropertyDescriptor(E.prototype, 'stack')?.get) {
		// Firefox, Safari: stack is an accessor on the prototype
		accessor(h, E.prototype, 'stack', function (g) {
			return env.unwrapAll(h.clean(g.call(this)));
		});
	}
	// a DOMException has its own, and error events name their script
	const DP = win.DOMException?.prototype;
	accessor(h, DP, 'stack', function (g) {
		return env.unwrapAll(h.clean(g.call(this)));
	});
	// one a native threw into the runtime says it happened there: say where the
	// page called from
	const named = DP && Object.getOwnPropertyDescriptor(DP, 'filename')?.get;
	for (const [prop, i] of [
		['filename', 1],
		['lineNumber', 2],
		['columnNumber', 3],
	])
		accessor(h, DP, prop, function (g) {
			const v = g.call(this);
			if (!h.ours(named.call(this))) return prop === 'filename' ? env.unwrapAll(v) : v;
			const at = h.top(this.stack)?.[i];
			return prop === 'filename' ? (at ?? '') : Number(at ?? 0);
		});
	accessor(h, win.ErrorEvent?.prototype, 'filename', function (g) {
		return env.unwrapAll(g.call(this));
	});
	// window.onerror gets the script's name as an argument
	if (env.isWindow) {
		const asSet = new WeakMap();
		accessor(
			h,
			win,
			'onerror',
			function (g) {
				const f = g.call(this);
				return asSet.get(f) ?? f;
			},
			function (s, f) {
				if (typeof f !== 'function') return s.call(this, f);
				const wrapped = function (message, source, ...rest) {
					return f.call(this, message, typeof source === 'string' ? env.unwrap(source) : source, ...rest);
				};
				asSet.set(wrapped, f);
				s.call(this, wrapped);
			},
		);
	}
}
