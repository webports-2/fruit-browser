// The page's location: a Location-like object over the real URL.
import { hidden, decorated, accessor, method } from './core.js';
import { dataScript } from '../shared/html.js';

const PARTS = ['href', 'origin', 'protocol', 'host', 'hostname', 'port', 'pathname', 'search', 'hash'];

/**
 * @param {object} env the window's environment (see index.js)
 */
export function createLocation(env) {
	const { win, h, codec } = env;
	const native = env.nativeLocation;
	const proto = win.Location?.prototype ?? Object.prototype;
	const loc = Object.create(proto);
	let lastHref = null;
	let lastUrl = null;
	const url = () => {
		const href = env.href();
		if (href !== lastHref) {
			lastHref = href;
			try {
				lastUrl = new URL(href);
			} catch {
				lastUrl = null;
			}
		}
		return lastUrl;
	};
	const go = (to, replace) => env.navigate(to, replace);
	const valid = (to) => {
		try {
			env.resolve(to);
			return true;
		} catch {
			return false;
		}
	};

	const get = (part) => () => {
		if (part === 'ancestorOrigins') return env.ancestorOrigins();
		if (part === 'origin') return env.origin();
		const u = url();
		if (u === null) return part === 'href' ? env.href() : '';
		return u[part];
	};
	const set = (part) => (v) => {
		// (an invalid URL goes to the real Location, which refuses it in its own words)
		if (part === 'href') return valid(String(v)) ? go(String(v), false) : void (native.href = String(v));
		const u = url();
		if (u === null) return;
		// a fragment navigation never leaves the document
		if (part === 'hash') return void (native.hash = String(v));
		const next = new URL(u.href);
		next[part] = String(v);
		if ((part === 'search' || part === 'pathname') && next.href === u.href) return;
		go(next.href, false);
	};
	const methods = {
		assign: (v) => go(String(v), false),
		reload: () => native.reload(),
		replace: (v) => go(String(v), true),
		toString: () => loc.href,
	};

	// Location's members are the object's own: the real one's, in its order,
	// with its flags, each function looking like the one it stands for
	const desc = {};
	for (const key of Reflect.ownKeys(native)) {
		const d = Object.getOwnPropertyDescriptor(native, key);
		if (PARTS.includes(key) || key === 'ancestorOrigins') {
			d.get = h.disguise(get(key), d.get);
			if (d.set) d.set = h.disguise(set(key), d.set);
		} else if (Object.hasOwn(methods, key)) d.value = h.disguise(methods[key], d.value);
		desc[key] = d;
	}
	Object.defineProperties(loc, desc);
	return loc;
}

/** the WorkerLocation-like object of a worker */
export function createWorkerLocation(env) {
	const { win, h } = env;
	const proto = win.WorkerLocation.prototype;
	const loc = Object.create(proto);
	// natively the members are the prototype's, and the object has none
	for (const part of PARTS)
		accessor(h, proto, part, function (g) {
			if (this !== loc) return g.call(this);
			return part === 'origin' ? env.origin() : new URL(env.href())[part];
		});
	method(h, proto, 'toString', function (n) {
		return this === loc ? env.href() : n.call(this);
	});
	return loc;
}

/**
 * The names the rewriter puts in scripts: $dy$loc$, $dy$top, $dy$eval as
 * globals and as members of any object, $dy$e and $dy$m as helpers.
 */
// x.location = v on an object that is not a window or a document: an
// ordinary [[Set]], so setters, non-writable and non-enumerable properties
// and Proxy set traps all behave as they would natively (windows never get
// here: they answer $dy$loc$ with their own accessor)
function setPlain(o, name, v) {
	if (o === null || o === undefined) return;
	Reflect.set(Object(o), name, v, o);
}

export function installGlobals(env) {
	const { win, h } = env;
	const isWindow = env.isWindow;
	const loc = env.location;
	hidden(win, '$dy$loc$', {
		get: h.disguise(() => loc, null, 'get location'),
		set: h.disguise((v) => env.navigate(String(v), false), null, 'set location'),
	});
	hidden(win, '$dy$top', {
		get: h.disguise(() => env.top(), null, 'get top'),
		set: h.disguise(() => {}, null, 'set top'),
	});
	hidden(win, '$dy$eval', { value: env.evalFn, writable: true, configurable: true });
	hidden(win, '$dy$e', { value: (x) => (typeof x === 'string' ? env.rw.js(x) : x) });
	hidden(win, '$dy$m', { value: env.meta });
	// import(x): a blob: specifier mapped to its real (rewritten) URL, an
	// absolute http(s) one to its proxy form (a relative one resolves against
	// the module's own proxied URL by itself)
	hidden(win, '$dy$i', {
		value: (x) => {
			const v = typeof x === 'string' ? x : win.URL && x instanceof win.URL ? x.href : x;
			if (typeof v !== 'string') return x;
			if (/^(?:https?:)?\/\//i.test(v) && env.sub) return env.sub(v);
			if (/^data:/i.test(v)) return dataScript(v, env.rw.js) ?? x;
			if (!v.startsWith('blob:') || !env.blobIn) return x;
			const r = env.blobIn(v);
			return env.blobScript ? env.blobScript(r) : r;
		},
	});
	// window[k], document[k]: the names the rewriter would have swapped
	hidden(win, '$dy$k', {
		value: (k) => {
			if (typeof k !== 'string') return k;
			switch (k) {
				case 'location':
					return '$dy$loc$';
				case 'top':
					return '$dy$top';
				case 'eval':
					return '$dy$eval';
				case 'postMessage':
					return env.pmSym ?? k;
			}
			return k;
		},
	});

	// $dy$n = f: a function or class the rewriter renamed gets its .name back
	const REAL_NAMES = { $dy$loc$: 'location', $dy$top: 'top', $dy$eval: 'eval' };
	const nGOPD = win.Object.getOwnPropertyDescriptor;
	const nDefine = win.Object.defineProperty;
	hidden(win, '$dy$n', {
		get: h.disguise(() => undefined, null, 'get n'),
		set: h.disguise(
			(f) => {
				try {
					if (typeof f !== 'function') return;
					const d = nGOPD(f, 'name');
					if (d && d.configurable && typeof d.value === 'string' && Object.hasOwn(REAL_NAMES, d.value)) nDefine(f, 'name', { value: REAL_NAMES[d.value] });
				} catch {}
			},
			null,
			'set n',
		),
	});

	const KEYP = env.KEY;
	// x.location / x.top / x.eval for any x
	const envOf = (o) => {
		try {
			if (o === null || o === undefined) return null;
			if (o.window === o && o[KEYP] === undefined && isWindow) {
				// a same-origin window the runtime has not reached yet
				env.adopt?.(o);
			}
			if (o.window === o && o[KEYP]) return o[KEYP];
			if (o.nodeType === 9 && o.defaultView && o.defaultView[KEYP]) return o.defaultView[KEYP];
		} catch {}
		return null;
	};
	const OP = win.Object.prototype;
	hidden(OP, '$dy$loc$', {
		get: h.disguise(
			function () {
				if (this !== null && typeof this === 'object') {
					const e = envOf(this);
					if (e) return e.view(e.location, env);
					if (this.nodeType === 9) return null; // a document without a window
				}
				return this.location;
			},
			null,
			'get location',
		),
		set: h.disguise(
			function (v) {
				const e = envOf(this);
				if (e) return e.navigate(String(v), false);
				setPlain(this, 'location', v);
			},
			null,
			'set location',
		),
	});
	hidden(OP, '$dy$top', {
		get: h.disguise(
			function () {
				const e = envOf(this);
				if (e && e.win === this) return env.view(e.topWin(), env);
				return this.top;
			},
			null,
			'get top',
		),
		set: h.disguise(
			function (v) {
				const e = envOf(this);
				if (e) return;
				setPlain(this, 'top', v);
			},
			null,
			'set top',
		),
	});
	hidden(OP, '$dy$eval', {
		get: h.disguise(
			function () {
				const e = envOf(this);
				if (e && e.win === this) return e.evalFn;
				return this.eval;
			},
			null,
			'get eval',
		),
		set: h.disguise(
			function (v) {
				setPlain(this, 'eval', v);
			},
			null,
			'set eval',
		),
	});

	// with (obj) { location }: obj inherits the names above, so the lookup
	// would stop at it even when obj has no `location` of its own to answer
	// with. Unscopable wherever the real name is missing, the lookup goes on
	// to the next scope as it does natively.
	const SCOPED = [
		['$dy$loc$', 'location'],
		['$dy$top', 'top'],
		['$dy$eval', 'eval'],
	];
	const nCreate = win.Object.create;
	const UNSC = win.Symbol.unscopables;
	// one answer for every object: it says, when asked about one of the
	// names, whether the object the lookup is at has the real one
	let at = null;
	const answer = nCreate(null);
	for (const [name, real] of SCOPED)
		nDefine(answer, name, {
			get: () => {
				try {
					return at !== null && !(real in at);
				} catch {
					return false;
				}
			},
			enumerable: true,
		});
	win.Object.freeze(answer);
	const scopes = {
		get: h.disguise(
			function () {
				if (this === null || (typeof this !== 'object' && typeof this !== 'function')) return undefined;
				at = this;
				return answer;
			},
			null,
			'get [Symbol.unscopables]',
		),
		set: h.disguise(
			function (v) {
				// o[Symbol.unscopables] = v: an own property, as without the accessor
				if (this !== null && (typeof this === 'object' || typeof this === 'function'))
					win.Reflect.defineProperty(this, UNSC, { value: v, writable: true, enumerable: true, configurable: true });
			},
			null,
			'set [Symbol.unscopables]',
		),
		enumerable: false,
		configurable: true,
	};
	try {
		nDefine(OP, UNSC, scopes);
	} catch {}

	// Objects without a prototype (Object.create(null)) inherit nothing, the
	// names above included: o.location, rewritten, would find no accessor.
	// They get a hidden prototype that carries the same accessors, and
	// whatever reports a prototype says null for it.
	const NP = nCreate(null);
	try {
		for (const [n] of SCOPED) nDefine(NP, n, nGOPD(OP, n));
		nDefine(NP, UNSC, scopes);
	} catch {}
	env.np = NP;
	/** every realm's hidden prototype this one has met */
	const nps = env.parent?.nps ?? new WeakSet();
	nps.add(NP);
	env.nps = nps;
	const shown = (p) => (p !== null && nps.has(p) ? null : p);
	const isObj = (o) => o !== null && (typeof o === 'object' || typeof o === 'function');
	const OO = win.Object;
	const nGetProto = OO.getPrototypeOf;
	const nSetProto = OO.setPrototypeOf;
	// (an object that already has no prototype keeps what it has: setting
	// null again is a no-op even where the prototype is immutable)
	const toHidden = (o, p) => (p === null && isObj(o) && nGetProto(o) !== null ? NP : p);
	// The engine's own cycle check stops at a Proxy, and a constructor dynamo
	// stands in for is one: a chain that closes through it would be accepted,
	// and every walk up that chain would spin for ever (Turnstile tries it)
	const closes = (o, p) => {
		if (!isObj(o)) return false;
		let through = h.proxied.has(o);
		// (bounded: a page's own proxies can already have closed a chain)
		for (let i = 0; i < 1000 && isObj(p); i++, p = nGetProto(p)) {
			if (p === o) return through;
			through ||= h.proxied.has(p);
		}
		return false;
	};
	// throws the engine's own error for a cycle
	const refuseCycle = () => {
		const a = {};
		nSetProto(a, a);
	};
	OO.create = h.disguise(function create(proto, props) {
		return nCreate(proto === null ? NP : proto, props);
	}, nCreate);
	OO.getPrototypeOf = h.disguise(function getPrototypeOf(o) {
		return shown(nGetProto(o));
	}, nGetProto);
	OO.setPrototypeOf = h.disguise(function setPrototypeOf(o, proto) {
		if (closes(o, proto)) refuseCycle();
		return nSetProto(o, toHidden(o, proto));
	}, nSetProto);
	// (Object.groupBy makes its result without a prototype itself)
	const nGroupBy = OO.groupBy;
	if (typeof nGroupBy === 'function')
		OO.groupBy = h.disguise(function groupBy(items, fn) {
			return nSetProto(nGroupBy(items, fn), NP);
		}, nGroupBy);
	const R = win.Reflect;
	const nRGetProto = R.getPrototypeOf;
	const nRSetProto = R.setPrototypeOf;
	R.getPrototypeOf = h.disguise(function getPrototypeOf(o) {
		return shown(nRGetProto(o));
	}, nRGetProto);
	R.setPrototypeOf = h.disguise(function setPrototypeOf(o, proto) {
		return closes(o, proto) ? false : nRSetProto(o, toHidden(o, proto));
	}, nRSetProto);
	accessor(
		h,
		OP,
		'__proto__',
		function (g) {
			return shown(g.call(this));
		},
		function (set, v) {
			if (closes(this, v)) refuseCycle();
			set.call(this, toHidden(this, v));
		},
	);

	// A Proxy's traps are asked for the names as the page wrote them:
	// p.location, rewritten to p.$dy$loc$, reaches get(target, 'location').
	// What the trap answers with is treated as a window's own would be: the
	// real location, top or eval never comes back out of it. (A proxy of a
	// window or a document keeps the new names: its target answers those.)
	const NProxy = win.Proxy;
	if (NProxy) {
		const REAL = new win.Map(SCOPED);
		const nEval = win.eval;
		const R2 = win.Reflect;
		const nRGet = R2.get;
		const nRSet = R2.set;
		const nRHas = R2.has;
		const realOf = (k) => {
			if (typeof k === 'string') return k.charCodeAt(0) === 36 && k.charCodeAt(1) === 100 ? REAL.get(k) : undefined;
			return k === env.pmSym || (k.description === 'postMessage' && env.symFor?.(k)) ? 'postMessage' : undefined;
		};
		const out = (k, v) => {
			if (v === null || (typeof v !== 'object' && typeof v !== 'function')) return v;
			if (k === '$dy$loc$') return v === env.nativeLocation ? loc : v;
			if (k === '$dy$eval') return v === nEval ? env.evalFn : v;
			if (k === '$dy$top') {
				try {
					if (v.window === v) return v[KEYP] ? env.view(v, env) : env.top();
				} catch {
					return env.top();
				}
			}
			return v;
		};
		const wrappers = new win.WeakMap();
		const wrap = (handler) => {
			if (handler === null || typeof handler !== 'object') return handler;
			let w = wrappers.get(handler);
			if (w) return w;
			let g;
			let st;
			let hs;
			try {
				g = typeof handler.get === 'function';
				st = typeof handler.set === 'function';
				hs = typeof handler.has === 'function';
			} catch {
				return handler;
			}
			if (!g && !st && !hs) return handler;
			// every other trap is inherited, as live as the handler's own
			w = nCreate(handler);
			const def = (name, value) => nDefine(w, name, { value, writable: true, configurable: true, enumerable: true });
			if (g)
				def('get', function (t, k, r) {
					const f = handler.get;
					if (typeof f !== 'function') return nRGet(t, k, r);
					const real = realOf(k);
					if (real === undefined || envOf(t)) return f.call(handler, t, k, r);
					return out(k, f.call(handler, t, real, r));
				});
			if (st)
				def('set', function (t, k, v, r) {
					const f = handler.set;
					if (typeof f !== 'function') return nRSet(t, k, v, r);
					const real = realOf(k);
					return f.call(handler, t, real === undefined || envOf(t) ? k : real, v, r);
				});
			if (hs)
				def('has', function (t, k) {
					const f = handler.has;
					if (typeof f !== 'function') return nRHas(t, k);
					const real = realOf(k);
					return f.call(handler, t, real === undefined || envOf(t) ? k : real);
				});
			wrappers.set(handler, w);
			return w;
		};
		const P = new NProxy(NProxy, {
			construct: (t, args, nt) => R2.construct(t, [args[0], wrap(args[1])], nt === P ? t : nt),
		});
		h.disguised.set(P, h.fnToString.call(NProxy));
		const nRevocable = NProxy.revocable;
		try {
			nDefine(NProxy, 'revocable', {
				value: h.disguise(function revocable(target, handler) {
					return nRevocable(target, wrap(handler));
				}, nRevocable),
				writable: true,
				configurable: true,
				enumerable: false,
			});
			nDefine(win, 'Proxy', { value: P, writable: true, configurable: true, enumerable: false });
		} catch {}
	}

	// Event handler attributes run inside with (document) { with (form) {
	// with (element) { ... } } }, and every element inherits the names above
	// from Object.prototype: unscopable there, a handler's `location` and
	// `top` fall through to the window as they do natively. (Member access,
	// el.location, is not affected by unscopables.)
	const OWN = ['$dy$loc$', '$dy$top', '$dy$eval'];
	for (const P of [win.Element?.prototype, win.Document?.prototype]) {
		if (!P) continue;
		try {
			let u = Object.getOwnPropertyDescriptor(P, Symbol.unscopables)?.value;
			if (!u || typeof u !== 'object') {
				u = nCreate(null);
				Object.defineProperty(P, Symbol.unscopables, { value: u, configurable: true });
			}
			for (const n of OWN) hidden(u, n, { value: true });
		} catch {}
	}

	// own-key listings of the objects those names live on leave them out, this
	// realm's or another's (and the symbols: the runtime's own on a window, the
	// scope accessor and every realm's postMessage symbol on Object.prototype)
	const ours = (o, k) => {
		if (typeof k === 'string') return k.startsWith('$dy$');
		if (k === KEYP) return true;
		if (nGetProto(o) === null) return k === UNSC || k === env.pmSym || !!env.symFor?.(k);
		return false;
	};
	const strip = (o, keys) => {
		if (!decorated.has(o)) return keys;
		return keys.filter((k) => !ours(o, k));
	};
	decorated.add(OP);
	const O = win.Object;
	const nGOPN = O.getOwnPropertyNames;
	O.getOwnPropertyNames = h.disguise(function getOwnPropertyNames(o) {
		return strip(o, nGOPN(o));
	}, nGOPN);
	const nOwnKeys = win.Reflect.ownKeys;
	win.Reflect.ownKeys = h.disguise(function ownKeys(o) {
		return strip(o, nOwnKeys(o));
	}, nOwnKeys);
	const nGOPS = O.getOwnPropertySymbols;
	O.getOwnPropertySymbols = h.disguise(function getOwnPropertySymbols(o) {
		return strip(o, nGOPS(o));
	}, nGOPS);
	const nGOPDs = O.getOwnPropertyDescriptors;
	O.getOwnPropertyDescriptors = h.disguise(function getOwnPropertyDescriptors(o) {
		const r = nGOPDs(o);
		if (decorated.has(o)) for (const k of nOwnKeys(r)) if (ours(o, k)) delete r[k];
		if (r.top) r.top = shownAs(o, 'top', r.top);
		if (r.location) r.location = shownAs(o, 'location', r.location);
		return r;
	}, nGOPDs);

	// The same names asked for by string: a window's (or a document's) own
	// top and location are the browser's, the host page and the proxy's
	// address, whichever way they are reached
	const renamed = (o, k) => (k === 'top' || k === 'location') && envOf(o) !== null;
	const to = (k) => (k === 'top' ? '$dy$top' : '$dy$loc$');
	const nRGetKey = R.get;
	R.get = h.disguise(function get(o, k, ...receiver) {
		return renamed(o, k) ? nRGetKey(o, to(k), ...receiver) : nRGetKey(o, k, ...receiver);
	}, nRGetKey);
	const nRSetKey = R.set;
	R.set = h.disguise(function set(o, k, v, ...receiver) {
		return renamed(o, k) ? nRSetKey(o, to(k), v, ...receiver) : nRSetKey(o, k, v, ...receiver);
	}, nRSetKey);
	// their accessors, answering as the renamed ones: one of each, so two
	// looks give the same function
	const accessors = new Map();
	const shownAs = (o, k, d) => {
		if (!d?.get || !renamed(o, k)) return d;
		let a = accessors.get(d.get);
		if (!a) {
			const nGet = d.get;
			const nSet = d.set;
			a = {
				get: h.disguise(function () {
					return envOf(this) ? this[to(k)] : nGet.call(this);
				}, nGet),
				set:
					nSet &&
					h.disguise(function (v) {
						if (envOf(this)) this[to(k)] = v;
						else nSet.call(this, v);
					}, nSet),
			};
			accessors.set(nGet, a);
		}
		return { ...d, ...a };
	};
	const nGOPD1 = O.getOwnPropertyDescriptor;
	O.getOwnPropertyDescriptor = h.disguise(function getOwnPropertyDescriptor(o, k) {
		return shownAs(o, k, nGOPD1(o, k));
	}, nGOPD1);
	const nRGOPD = R.getOwnPropertyDescriptor;
	R.getOwnPropertyDescriptor = h.disguise(function getOwnPropertyDescriptor(o, k) {
		return shownAs(o, k, nRGOPD(o, k));
	}, nRGOPD);
}
