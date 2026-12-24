// What rewritten scripts see at run time, against what the same scripts see
// natively. Each case runs twice in a fresh V8 realm: as written, with plain
// `location` and `top` globals; and rewritten, with dynamo's globals installed
// and the real names holding a marker no result may contain.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import vm from 'node:vm';
import { build } from 'esbuild';
import { rewriteJs } from '../src/shared/js.js';

// the runtime's own code has to belong to the realm it is installed in, as
// it does in a page: bundle the pieces under test and evaluate them there
const bundle = (
	await build({
		stdin: {
			contents: "export { installGlobals } from './src/client/location.js'; export { KEY, construct, realm } from './src/client/core.js';",
			resolveDir: new URL('..', import.meta.url).pathname,
		},
		bundle: true,
		write: false,
		format: 'iife',
		globalName: '__dy',
		logLevel: 'silent',
	})
).outputFiles[0].text;

const LOC = '({ href: "https://real.example/a?b#c", protocol: "https:", toString() { return this.href } })';
const LEAK = 'LEAKED';

function native() {
	const ctx = vm.createContext({});
	vm.runInContext(`var window = globalThis, self = globalThis, top = globalThis, location = ${LOC};`, ctx);
	return (body) => vm.runInContext(`(function () { ${body} })()`, ctx);
}

function proxied() {
	const ctx = vm.createContext({});
	const win = vm.runInContext(`var window = globalThis, self = globalThis, top = "${LEAK}", location = "${LEAK}"; globalThis`, ctx);
	const { installGlobals, KEY, construct, realm } = vm.runInContext(`${bundle}; var r = __dy; delete globalThis.__dy; r`, ctx);
	vm.runInContext('delete globalThis.r', ctx);
	const nativeEval = win.eval;
	const env = {
		KEY,
		win,
		h: realm(win),
		isWindow: true,
		location: vm.runInContext(LOC, ctx),
		navigate() {},
		top: () => win,
		topWin: () => win,
		view: (t) => t,
		adopt() {},
		meta: (m) => m,
		rw: { js: rewriteJs },
		evalFn: (x) => nativeEval(typeof x === 'string' ? rewriteJs(x) : x),
	};
	installGlobals(env);
	const run = (body) => vm.runInContext(rewriteJs(`(function () { ${body} })()`), ctx);
	run.env = env;
	run.ctx = ctx;
	run.construct = (name) => {
		const N = win[name];
		construct(env.h, win, name, (args, nt) => Reflect.construct(N, args, nt));
	};
	return run;
}

const cases = {
	// objects without a prototype
	'null-proto read': 'const o = Object.create(null); o.location = 9; o.top = 1; return [o.location, o.top, Object.keys(o)]',
	'null-proto missing': 'const o = Object.create(null); return [o.location, o.top, o.eval, "location" in o]',
	'null-proto destructure': 'const o = Object.create(null); o.location = 4; const { location } = o; return location',
	'null-proto literal key': 'const o = Object.create(null, { location: { value: 3, enumerable: true } }); return [o.location, JSON.stringify(o)]',
	'null-proto is null': 'const o = Object.create(null); return [Object.getPrototypeOf(o), Reflect.getPrototypeOf(o), o.__proto__ === undefined, o.toString === undefined, o instanceof Object]',
	'null-proto inherited': 'const o = Object.create(Object.create(null)); o.top = 2; return [o.top, o.location, Object.getPrototypeOf(Object.getPrototypeOf(o))]',
	'null-proto for-in': 'const o = Object.create(null); o.a = 1; const r = []; for (const k in o) r.push(k); return [r, Object.getOwnPropertyNames(o), Reflect.ownKeys(o).length]',
	'setPrototypeOf null': 'const o = { location: 5 }; Object.setPrototypeOf(o, null); return [o.location, Object.getPrototypeOf(o), o.hasOwnProperty === undefined]',
	'Reflect.setPrototypeOf null': 'const o = { top: 5 }; return [Reflect.setPrototypeOf(o, null), o.top, Reflect.getPrototypeOf(o)]',
	'__proto__ = null': 'const o = { location: 6 }; o.__proto__ = null; return [o.location, Object.getPrototypeOf(o), o.__proto__]',
	'setPrototypeOf again': 'const o = Object.create(null); Object.setPrototypeOf(o, null); o.location = 1; return [o.location, Object.getPrototypeOf(o)]',
	'Object.prototype stays': 'return [Object.setPrototypeOf(Object.prototype, null) === Object.prototype, Object.getPrototypeOf(Object.prototype), Object.getPrototypeOf({}) === Object.prototype]',
	'create with a prototype': 'const p = { location: 7 }; const o = Object.create(p, { top: { value: 8 } }); return [o.location, o.top, Object.getPrototypeOf(o) === p]',
	'create throws': 'try { Object.create(5) } catch (e) { return [e.name, Object.create.name, Object.create.length, String(Object.create)] }',
	'proto functions look native': 'return [Object.getPrototypeOf, Object.setPrototypeOf, Reflect.getPrototypeOf, Reflect.setPrototypeOf, Object.getOwnPropertySymbols].map((f) => [f.name, f.length, String(f)])',
	'__proto__ accessor': 'const d = Object.getOwnPropertyDescriptor(Object.prototype, "__proto__"); return [typeof d.get, typeof d.set, d.get.name, d.set.name, d.enumerable, d.configurable, String(d.get), d.get.call([]) === Array.prototype]',

	'groupBy': 'if (!Object.groupBy) return "n/a"; const g = Object.groupBy(["top", "bottom", "top"], (x) => x); return [g.top, g.location, Object.keys(g), Object.getPrototypeOf(g), Object.groupBy.name, Object.groupBy.length]',

	// a Proxy's traps see the names as written
	'proxy get': 'const seen = []; const p = new Proxy({}, { get(t, k) { seen.push(String(k)); return 1 } }); p.location; p.top; p.eval; window.x = p; return [seen, x.top]',
	'proxy set': 'const seen = []; const o = {}; const p = new Proxy(o, { set(t, k, v) { seen.push(k); t[k] = v; return true } }); p.location = 1; p.top = 2; return [seen, Object.keys(o), o.location]',
	'proxy has in with': 'const seen = new Set(); const p = new Proxy({ location: "own" }, { has(t, k) { seen.add(String(k)); return k in t } }); with (p) { return [location, top === window, [...seen]] }',
	'proxy like vue': 'const data = { location: "L", top: "T", $el: 1 }; const _p = new Proxy(data, { get(t, k) { return typeof k === "string" && k[0] === "$" ? "public:" + k : t[k] }, has(t, k) { return k[0] !== "_" } }); with (_p) { return [location, top, _p.location, _p.$el] }',
	'proxy without traps': 'const o = { location: 3 }; const p = new Proxy(o, {}); p.top = 4; return [p.location, p.top, Object.keys(o), "location" in p]',
	'proxy handler this': 'const hd = { n: 0, get(t, k) { this.n++; return this === hd } }; const p = new Proxy({}, hd); return [p.location, p.x, hd.n]',
	'proxy handler changed later': 'const hd = { get() { return 1 } }; const p = new Proxy({ location: 5 }, hd); const a = p.location; hd.get = (t, k) => k; const b = p.location; delete hd.get; return [a, b, p.location]',
	'proxy other traps': 'const seen = []; const p = new Proxy({ a: 1 }, { get: (t, k) => t[k], ownKeys(t) { seen.push("ownKeys"); return Reflect.ownKeys(t) }, deleteProperty(t, k) { seen.push("delete " + k); return delete t[k] } }); delete p.location; return [Object.keys(p), seen]',
	'proxy revocable': 'const seen = []; const r = Proxy.revocable({}, { get(t, k) { seen.push(k); return 2 } }); const v = r.proxy.location; r.revoke(); try { r.proxy.location } catch (e) { return [v, seen, e.name] }',
	'proxy returns globals': 'const p = new Proxy({}, { get: (t, k) => window[k] }); return [p.location === location, p.location.href, typeof p.eval, p.eval("1 + 1")]',
	'Proxy looks native': 'let threw; try { Proxy({}, {}) } catch (e) { threw = e.name } return [typeof Proxy, Proxy.name, Proxy.length, String(Proxy), "prototype" in Proxy, threw, Proxy.revocable.name, Proxy.revocable.length, String(Proxy.revocable), new Proxy(function () { return 7 }, {})()]',

	// with
	'with own': 'const o = { location: "w", top: "t" }; with (o) { return [location, top] }',
	'with missing': 'const o = { a: 1 }; with (o) { return [location.href, top === window, typeof eval, a] }',
	'with null-proto': 'const o = Object.create(null); o.a = 2; with (o) { return [location.href, top === window, a] }',
	'with inherited': 'const o = Object.create({ location: "p" }); with (o) { return [location, top === window] }',
	'with assign': 'const o = { top: 1 }; with (o) { top = 2 } return o.top',
	'with nested': 'const a = { location: "outer" }; const b = { x: 1 }; with (a) { with (b) { return [location, x] } }',
	'with proxy': 'const seen = []; const p = new Proxy({}, { has(t, k) { seen.push(String(k)); return false } }); with (p) { void typeof location } return seen.filter((k) => !k.startsWith("Symbol")).length > 0',
	'with function': 'function f() {} f.top = "ft"; with (f) { return [top, location.protocol] }',
	'unscopables own': 'const o = { location: "w", [Symbol.unscopables]: { location: true } }; with (o) { return location.href }',
	'unscopables assigned': 'const o = { x: 1 }; o[Symbol.unscopables] = { x: true }; const x = "outer"; with (o) { return [x, Object.getOwnPropertySymbols(o).length, Object.getOwnPropertyDescriptor(o, Symbol.unscopables).enumerable] }',
	'array unscopables': 'return Object.keys(Array.prototype[Symbol.unscopables]).includes("flat")',

	// a function's or a class's own name
	'function name': 'function location() {} return [location.name, location.length, String(location)]',
	'function top called': 'function top(a) { return a * 2 } const r = [1, top(2)]; if (r) { top(3) } return [top.name, r, top(4)]',
	'generator name': 'function* top() { yield 1 } return [top.name, [...top()], String(top)]',
	'async name': 'async function location() {} return [location.name, location().constructor.name]',
	'expression name': 'var f = function top() { return top === f }; return [f.name, f(), String(f)]',
	'expression in call': 'return [(function location() {}).name, [function top() {}][0].name, { a: function top() {} }.a.name, (() => function top() {})().name]',
	'expression returned': 'function mk() { return function location() {} } return mk().name',
	'expression in template': 'return `${(function top() {}).name}`',
	'expression then member': 'var f = function top() { return this }.bind(1); return [typeof f, (function location() { return 7 })(), function top() { return 8 }.call()]',
	'class expression name': 'const C = class top { static who() { return top.name } }; return [C.name, C.who(), new C().constructor.name]',
	'class declaration works': 'class location { m() { return 1 } } return new location().m()',
	'parameter called': 'function f(top) { g(); return top(2) } function g() {} return f((x) => x + 1)',
	'own name property kept': 'var f = function top() {}; Object.defineProperty(f, "name", { value: "mine" }); return f.name',
	'hoisted use': 'const r = location(); function location() { return "h" } return [r, location.name]',
	'method names': 'const o = { top() { return 1 }, *location() {}, async eval() {} }; class A { top() {} static location() {} } return [Object.keys(o), o.top.name, o.location.name, o.eval.name, Object.getOwnPropertyNames(A.prototype), A.location.name]',

	// what the rewriter must not mistake for something else
	'multiplication in an object': 'var a = 3, top = 5, location = 2; return { b: a * top, c: [1].length * location, d: 2 * top + 1 }',
	'yield* in an object': 'var top = [1, 2]; function* g() { yield { a: yield* top } } return [...g()]',
	'generator methods': 'var o = { a: 1, *top() { yield 2 } }; class A { a() {} *location() { yield 4 } static *top() { yield 3 } } return [...o.top(), ...A.top(), ...new A().location()]',
	'class fields on their own lines': 'function f() {} class A { a = f()\n location\n top = 3\n eval = 4\n b } return Object.keys(new A())',
	'class method eval': 'class A { a() {} eval(e) { return e } x = 1; eval2() {} } return [new A().eval(1), Object.getOwnPropertyNames(A.prototype)]',
	'delete': 'const o = { location: 1, top: 2, a: { location: 3 } }; const w = () => o; return [delete o.location, delete o.a.location, delete w().top, delete o?.a?.location, Object.keys(o), Object.keys(o.a)]',
	'return then a declaration': 'function f(a) { if (!a) return\nfunction top() { return 1 }\nreturn top() } return [f(0), f(1)]',

	// what was already right stays right
	'shorthand': 'const location = 5, top = 6; return JSON.stringify({ location, top })',
	'plain object': 'const o = {}; o.location = 2; return [Object.keys(o), o.hasOwnProperty("location"), JSON.stringify(o)]',
	'own keys': 'return [Object.getOwnPropertyNames(Object.prototype).filter((k) => k.includes("$dy")), Object.getOwnPropertySymbols(Object.prototype).length, Reflect.ownKeys(Object.prototype).filter((k) => typeof k === "symbol").length, Object.getOwnPropertySymbols(window).length]',
	'own descriptors': 'return [Reflect.ownKeys(Object.getOwnPropertyDescriptors(Object.prototype)).filter((k) => typeof k === "symbol" || k.includes("$dy")).length, Object.keys(Object.getOwnPropertyDescriptors({ a: 1, [Symbol.iterator]: 2 })).length, Object.getOwnPropertySymbols({ [Symbol.iterator]: 2 }).length]',
	'for-in': 'const r = []; for (const k in {}) r.push(k); for (const k in Object.create(null)) r.push(k); return r',
	'globals': 'return [location.href, String(location), top === window, typeof eval, eval("1 + 1"), (0, eval)("typeof location")]',
};

// what dynamo still answers differently (README, Limits): the native result
// each of these should have once fixed
const known = {
	'literal without prototype': ['const o = { __proto__: null, location: 1 }; return o.location', 1],
	'class declaration name': ['class top {} return top.name', 'top'],
	'inferred name': ['var top = function () {}; return top.name', 'top'],
	'expression after an operator': ['return (0 || function top() {}).name', 'top'],
};

test('rewritten scripts see what native scripts see', () => {
	const diffs = [];
	for (const [name, body] of Object.entries(cases)) {
		let want;
		let got;
		try {
			want = JSON.stringify(native()(body));
		} catch (e) {
			want = `THROW ${e.name}: ${e.message}`;
		}
		try {
			got = JSON.stringify(proxied()(body));
		} catch (e) {
			got = `THROW ${e.name}: ${e.message}`;
		}
		if (got !== want || String(got).includes(LEAK) || String(got).includes('$dy')) diffs.push({ name, native: want, dynamo: got });
	}
	assert.deepEqual(diffs, []);
});

test('known limits are still limits', () => {
	// (when one of these starts passing, move it up and take it out of the README)
	for (const [name, [body, want]] of Object.entries(known)) {
		assert.equal(native()(body), want, name);
		let got;
		try {
			got = proxied()(body);
		} catch (e) {
			got = e;
		}
		assert.notEqual(got, want, name);
	}
});

// Turnstile's lie detector tries both of these; either one, got wrong, froze
// its frame for ever
test('a hooked function hands back a prototype cycle closed through a Proxy', () => {
	const p = proxied();
	const body = '(function () { const t = function () {}; const x = new Proxy(t, {}); return Object.setPrototypeOf(x, Object.create(x)) === x })()';
	assert.equal(vm.runInContext(rewriteJs(body), p.ctx, { timeout: 2000 }), true);
});

// Twitch went blank: its transpiled Promise subclass makes and reads such objects
test('a hooked function hands back objects that only look like promises', () => {
	const got = proxied()(`const o = Object.create(Promise.prototype);
		class Sub extends Promise {}
		const proto = Object.getPrototypeOf(new Sub(() => {}));
		const real = Promise.resolve(1);
		return [Object.getPrototypeOf(o) === Promise.prototype, proto === Sub.prototype, Object.setPrototypeOf(real, Promise.prototype) === real, Object.setPrototypeOf(o, Promise.prototype) === o]`);
	assert.equal(JSON.stringify(got), '[true,true,true,true]');
});

test('a constructor a Proxy stands in for still refuses a prototype cycle', () => {
	const p = proxied();
	p.construct('Map');
	const got = p(`const r = [];
		for (const f of [() => Object.setPrototypeOf(Map, Object.create(Map)), () => { Map.__proto__ = Object.create(Map) }])
			try { f(); r.push('accepted') } catch (e) { r.push(e.name) }
		r.push(Reflect.setPrototypeOf(Map, Object.create(Map)), Object.getPrototypeOf(Map) === Function.prototype);
		return JSON.stringify(r)`);
	assert.equal(got, '["TypeError","TypeError",false,true]');
});

test('a hidden prototype is null to every realm that has met it', () => {
	const a = proxied();
	const b = proxied();
	b.ctx.o = a('return Object.create(null)');
	assert.notEqual(vm.runInContext('Object.getPrototypeOf(o)', b.ctx), null); // strangers
	b.env.nps.add(a.env.np); // (frames of one tab are introduced as they boot)
	assert.equal(vm.runInContext('Object.getPrototypeOf(o)', b.ctx), null);
	assert.equal(vm.runInContext('Reflect.getPrototypeOf(o)', b.ctx), null);
	assert.equal(vm.runInContext('o.__proto__', b.ctx), undefined);
});
