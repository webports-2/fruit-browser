// Hooking helpers shared by every part of the runtime.
//
// A hooked function must stay indistinguishable from the native one where a
// page can look: its name, its length and what Function.prototype.toString
// says about it.

import { unrewriteJs } from '../shared/js.js';

export const KEY = Symbol.for('dynamo');

/** the CSS properties whose values can hold a url(): a declaration's accessors for them (camelCase and dashed, as engines name them) */
export const CSS_URL_PROPS = [
	'background', 'backgroundImage', 'background-image',
	'borderImage', 'border-image', 'borderImageSource', 'border-image-source',
	'listStyle', 'list-style', 'listStyleImage', 'list-style-image',
	'content', 'cursor',
	'mask', 'maskImage', 'mask-image', 'maskBorderSource', 'mask-border-source',
	'webkitMask', 'webkitMaskImage', '-webkit-mask-image',
	'shapeOutside', 'shape-outside', 'filter', 'clipPath', 'clip-path', 'offsetPath', 'offset-path',
];

/** objects hidden() put names on, in every realm of the tab: own-key listings of them leave those out */
export let decorated = new WeakSet();

/** the constructors a Proxy stands in for, in every realm of the tab */
let proxied = new WeakSet();

/** per-realm hook state: native toString and the functions to disguise */
export function realm(win) {
	const fnToString = win.Function.prototype.toString;
	// one map for all the realms of a tab: a page reads one realm's functions
	// with another's toString (a fresh iframe's, to see past hooks)
	let disguised;
	for (const other of ['parent', 'opener']) {
		try {
			const w = win[other];
			const theirs = w && w !== win ? w[KEY]?.h : undefined;
			if (theirs && !disguised) {
				disguised = theirs.disguised;
				decorated = theirs.decorated;
				proxied = theirs.proxied;
			}
		} catch {}
	}
	disguised ??= new WeakMap();
	// The runtime's own script, as its stack frames name it. Natively nothing
	// stands between a page and a native function: a page that makes one throw
	// reads the error's stack to see whether something does.
	let own = '';
	try {
		own = /((?:https?|blob):[^\s()]*?):\d+:\d+/.exec(new win.Error().stack)?.[1].split('?')[0] ?? '';
	} catch {}
	const promiseProto = win.Promise.prototype;
	const nThen = promiseProto.then;
	const nGetProto = win.Object.getPrototypeOf;
	const relocated = new WeakSet();
	const h = {
		fnToString,
		disguised,
		decorated,
		proxied,
		/** a blob: worker's runtime is the first lines of the worker's script: how many */
		lines: Infinity,
		/** whether a frame, or a script name, is the runtime's */
		ours(s) {
			if (!own || !s.includes(own)) return false;
			return !(+/:(\d+):\d+\)?$/.exec(s)?.[1] > h.lines);
		},
		/** a stack without the runtime's frames */
		clean(stack) {
			if (!own || typeof stack !== 'string' || !stack.includes(own)) return stack;
			return stack.split('\n').filter((l) => !h.ours(l)).join('\n');
		},
		/** [, script, line, column] of a stack's first frame */
		top: (stack) => /(?:@|\(|at )([^@\n(]+?):(\d+):(\d+)\)?$/m.exec(stack),
		/** an error a native threw into the runtime names it as the script that threw: name the page's */
		relocate(e) {
			try {
				// once: a recursion unwinds through every hook on its way out,
				// with one error and a stack of thousands of frames
				if (typeof e?.fileName !== 'string' || relocated.has(e)) return;
				relocated.add(e);
				if (!h.ours(e.fileName)) return;
				const at = h.top(e.stack);
				e.fileName = at?.[1] ?? '';
				e.lineNumber = Number(at?.[2] ?? 0);
				e.columnNumber = Number(at?.[3] ?? 0);
			} catch {}
		},
		/** make fn look like the native function `like` (or a native named `name`) */
		disguise(fn, like, name) {
			let src;
			try {
				// (like may itself be a disguised wrapper)
				src = like ? (disguised.get(like) ?? fnToString.call(like)) : `function ${name ?? fn.name}() { [native code] }`;
			} catch {
				src = `function ${name ?? fn.name}() { [native code] }`;
			}
			const is = { length: like ? like.length : fn.length, name: like ? like.name : (name ?? fn.name) };
			// a native method has no .prototype and is not a constructor; a
			// `function` wrapper has both, which a page (or Turnstile) can read
			if (!(like && Object.hasOwn(like, 'prototype'))) {
				const inner = fn;
				fn = {
					method() {
						try {
							const r = inner.apply(this, arguments);
							// one step, not `instanceof`: a hook can hand back the
							// page's own object (setPrototypeOf does), and a chain
							// it has closed through a Proxy never ends
							if (typeof r !== 'object' || r === null || r === arguments[0] || nGetProto(r) !== promiseProto) return r;
							try {
								return nThen.call(r, undefined, (e) => {
									h.relocate(e);
									throw e;
								});
							} catch {
								// made with a promise's prototype, not a promise: an
								// ES5 subclass's prototype, say (Object.create)
								return r;
							}
						} catch (e) {
							h.relocate(e);
							throw e;
						}
					},
				}.method;
			}
			disguised.set(fn, src);
			try {
				// a native lists `length`, then `name`; engines make both when
				// first touched, so redefining `name` alone can list it first
				delete fn.length;
				delete fn.name;
				Object.defineProperty(fn, 'length', { value: is.length, configurable: true });
				Object.defineProperty(fn, 'name', { value: is.name, configurable: true });
			} catch {}
			return fn;
		},
	};
	const toString = {
		toString() {
			const d = disguised.get(this);
			if (d !== undefined) return d;
			// a page function's source as the server sent it
			const src = fnToString.call(this);
			return src.indexOf('$dy$') === -1 ? src : unrewriteJs(src);
		},
	}.toString;
	Object.defineProperty(win.Function.prototype, 'toString', {
		value: h.disguise(toString, fnToString),
		writable: true,
		configurable: true,
		enumerable: false,
	});
	return h;
}

/**
 * replace an accessor's getter and/or setter on obj (keeping the property's
 * flags); get(native) / set(native, value) get `this` as the receiver
 */
export function accessor(h, obj, prop, get, set) {
	const d = obj && Object.getOwnPropertyDescriptor(obj, prop);
	if (!d || !d.get) return false;
	const g = d.get;
	const s = d.set;
	const desc = { configurable: d.configurable, enumerable: d.enumerable };
	desc.get = get
		? h.disguise(
				{
					get [prop]() {
						return get.call(this, g);
					},
				}.__lookupGetter__(prop),
				g,
			)
		: g;
	if (s) {
		desc.set = set
			? h.disguise(
					{
						set [prop](v) {
							set.call(this, s, v);
						},
					}.__lookupSetter__(prop),
					s,
				)
			: s;
	}
	try {
		Object.defineProperty(obj, prop, desc);
		return true;
	} catch {
		return false;
	}
}

/** replace a method on obj; fn(native, ...args) gets `this` as the receiver */
export function method(h, obj, prop, fn) {
	const d = obj && Object.getOwnPropertyDescriptor(obj, prop);
	if (!d || typeof d.value !== 'function') return null;
	const native = d.value;
	const wrapped = h.disguise(
		{
			[prop](...args) {
				return fn.call(this, native, ...args);
			},
		}[prop],
		native,
	);
	try {
		Object.defineProperty(obj, prop, { ...d, value: wrapped });
	} catch {
		return null;
	}
	return native;
}

/**
 * put a hook where the native is, keeping its flags: on the global itself, or
 * (a worker's fetch) on the prototype of it that has the name
 */
export function replace(win, name, value) {
	let o = win;
	while (o && !Object.hasOwn(o, name)) o = Object.getPrototypeOf(o);
	Object.defineProperty(o ?? win, name, { ...(o ? Object.getOwnPropertyDescriptor(o, name) : { writable: true, configurable: true, enumerable: true }), value });
}

/**
 * stand in for the native constructor win[name]: a Proxy of it, so its name,
 * length, statics, prototype and the order of all of them are its own.
 * make(args, newTarget) constructs; a call without `new`, or with fewer
 * arguments than it requires, gets the native's own error
 */
export function construct(h, win, name, make) {
	const N = win[name];
	const P = new Proxy(N, {
		construct: (t, args, nt) => {
			const target = nt === P ? t : nt;
			try {
				return args.length < t.length ? Reflect.construct(t, args, target) : make(args, target);
			} catch (e) {
				h.relocate(e);
				throw e;
			}
		},
	});
	h.disguised.set(P, h.fnToString.call(N));
	h.proxied.add(P);
	try {
		Object.defineProperty(N.prototype, 'constructor', { value: P, writable: true, configurable: true });
	} catch {}
	Object.defineProperty(win, name, { value: P, writable: true, configurable: true, enumerable: false });
	return P;
}

/** define a hidden (non-enumerable) global */
export function hidden(obj, prop, desc) {
	try {
		Object.defineProperty(obj, prop, { configurable: false, enumerable: false, ...desc });
		decorated.add(obj);
	} catch {}
}

export function domException(win, message, name) {
	try {
		return new win.DOMException(message, name);
	} catch {
		const e = new Error(message);
		e.name = name;
		return e;
	}
}
