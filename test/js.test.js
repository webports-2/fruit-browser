import assert from 'node:assert/strict';
import { test } from 'node:test';
import vm from 'node:vm';
import { rewriteJs, unrewriteJs } from '../src/shared/js.js';

const cases = [
	// [input, expected]
	['location.href', '$dy$loc$.href'],
	['window.location.href', 'window.$dy$loc$.href'],
	['a?.location', 'a?.$dy$loc$'],
	['document.location = "x"', 'document.$dy$loc$ = "x"'],
	['var o = {location: 1}', 'var o = {location: 1}'],
	['var o = {location}', 'var o = {location/*$dy$*/:$dy$loc$}'],
	['f({a, location})', 'f({a, location/*$dy$*/:$dy$loc$})'],
	['f(a, location, b)', 'f(a, $dy$loc$, b)'],
	['const {location} = window', 'const {$dy$loc$} = window'],
	['const {location: l} = window', 'const {$dy$loc$: l} = window'],
	['class A { location() {} get top() {} static location = 1 }', 'class A { location() {} get top() {} static location = 1 }'],
	['class A { m() { return location } }', 'class A { m() { return $dy$loc$ } }'],
	['({ location() {}, get location() {} })', '({ location() {}, get location() {} })'],
	['"location" + \'top\' + `eval`', '"location" + \'top\' + `eval`'],
	['`${location.href} and ${ {a: top} }`', '`${$dy$loc$.href} and ${ {a: $dy$top} }`'],
	['// location\n/* top */ x', '// location\n/* top */ x'],
	['x = /location/.test(y)', 'x = /location/.test(y)'],
	['x = a / location / 2', 'x = a / $dy$loc$ / 2'],
	['if (a) /top/.test(b)', 'if (a) /top/.test(b)'],
	['rect.top + style.top', 'rect.top + style.top'],
	['window.top === self.top', 'window.$dy$top === self.$dy$top'],
	['if (top !== self) top.location = self.location', 'if ($dy$top !== self) $dy$top.$dy$loc$ = self.$dy$loc$'],
	['parent.top.location', 'parent.$dy$top.$dy$loc$'],
	['eval("x")', 'eval($dy$e("x")/*$dy$*/)'],
	['eval(a, (b))', 'eval($dy$e(a, (b))/*$dy$*/)'],
	['(0, eval)("x")', '(0, $dy$eval)("x")'],
	['window.eval("x")', 'window.$dy$eval("x")'],
	['var e = eval', 'var e = $dy$eval'],
	['eval?.("x")', '$dy$eval?.("x")'],
	['x = import.meta.url', 'x = $dy$m(import.meta).url'],
	['import x from "y"; import("z")', 'import x from "y"; import("z")'],
	['a.import()', 'a.import()'],
	['x.#location', 'x.#location'],
	['typeof location', 'typeof $dy$loc$'],
	['function f(location) { return location.href }', 'function f($dy$loc$) { return $dy$loc$.href }'],
	['a = b ? {location} : c', 'a = b ? {location/*$dy$*/:$dy$loc$} : c'],
	['switch (a) { case 1: { location } }', 'switch (a) { case 1: { $dy$loc$ } }'],
	['x = {class: 1, b: {location}}', 'x = {class: 1, b: {location/*$dy$*/:$dy$loc$}}'],
	['a = () => { return top }', 'a = () => { return $dy$top }'],
	['a = b\n/location/g.exec(c)', 'a = b\n/$dy$loc$/g.exec(c)'],
	['x = {}/location', 'x = {}/$dy$loc$'],
	['x++ / location', 'x++ / $dy$loc$'],
	['a = "\\"location"; location', 'a = "\\"location"; $dy$loc$'],
	['x = [/[/]location/, location]', 'x = [/[/]location/, $dy$loc$]'],
	['nothing here', 'nothing here'],
	// a generator's own name is a binding like any other function's
	['function* top() {} top()', '$dy$n=$dy$top;function* $dy$top() {} $dy$top()'],
	['async function* location() {}', '$dy$n=$dy$loc$;async function* $dy$loc$() {}'],
	// a function's or a class's own name: renamed, with `$dy$n=` to put .name back
	['function location() {}', '$dy$n=$dy$loc$;function $dy$loc$() {}'],
	['a(); async function top() {}', 'a(); $dy$n=$dy$top;async function $dy$top() {}'],
	['a = b\nfunction top() {}', 'a = b\n$dy$n=$dy$top;function $dy$top() {}'],
	['export default function top() {}', '$dy$n=$dy$top;export default function $dy$top() {}'],
	['export function location() {}', '$dy$n=$dy$loc$;export function $dy$loc$() {}'],
	['var f = function top() {}', 'var f = $dy$n=function $dy$top() {}'],
	['g(function location() {}, async function top() {})', 'g($dy$n=function $dy$loc$() {}, $dy$n=async function $dy$top() {})'],
	['x = { a: function top() {} }', 'x = { a: $dy$n=function $dy$top() {} }'],
	['x = () => class location {}', 'x = () => $dy$n=class $dy$loc$ {}'],
	['x = `${function top() {}}`', 'x = `${$dy$n=function $dy$top() {}}`'],
	['return function top() {}', 'return $dy$n=function $dy$top() {}'],
	['if (a) return\nfunction top() {}', 'if (a) return\n$dy$n=$dy$top;function $dy$top() {}'],
	['(a ? b : function top() {})', '(a ? b : $dy$n=function $dy$top() {})'],
	// ... and where no assignment can stand, only renamed
	['class top {}', 'class $dy$top {}'],
	['a || function top() {}', 'a || function $dy$top() {}'],
	['a == function top() {}', 'a == function $dy$top() {}'],
	['if (a) function top() {}', 'if (a) function $dy$top() {}'],
	['l: function top() {}', 'l: function $dy$top() {}'],
	['switch (a) { case 1: function top() {} }', 'switch (a) { case 1: function $dy$top() {} }'],
	['a ? b : function top() {}', 'a ? b : function $dy$top() {}'],
	['typeof function top() {}', 'typeof function $dy$top() {}'],
	['a ?? function top() {}', 'a ?? function $dy$top() {}'],
	['a ? function top() {} : b', 'a ? $dy$n=function $dy$top() {} : b'],
	// calls to a local function or parameter with one of the names
	['function f(top) { g(); top(1); h(2, top(3)) }', 'function f($dy$top) { g(); $dy$top(1); h(2, $dy$top(3)) }'],
	['{ location(1) }', '{ $dy$loc$(1) }'],
	['class A { x = 1; top() {} location() {} }', 'class A { x = 1; top() {} location() {} }'],
	['x = { a, top() {}, location(b) {} }', 'x = { a, top() {}, location(b) {} }'],
	// * and names: a generator method, or a multiplication
	['x = { b: a * location }', 'x = { b: a * $dy$loc$ }'],
	['x = { a: 1, b: c * top, d }', 'x = { a: 1, b: c * $dy$top, d }'],
	['x = a ? b * top : c', 'x = a ? b * $dy$top : c'],
	['x = { a: yield* top }', 'x = { a: yield* $dy$top }'],
	['x = { a, *top() {}, async *location() {} }', 'x = { a, *top() {}, async *location() {} }'],
	['class A { a() {} *top() {} static *location() {} }', 'class A { a() {} *top() {} static *location() {} }'],
	// class fields with line breaks for semicolons
	['class A { a = f()\n top = 1\n location\n b }', 'class A { a = f()\n top = 1\n location\n b }'],
	['class A { m() { a = f()\n top = 1 } }', 'class A { m() { a = f()\n $dy$top = 1 } }'],
	['a = f()\nlocation = b', 'a = f()\n$dy$loc$ = b'],
	['class A { eval = 1; static eval = 2 }', 'class A { eval = 1; static eval = 2 }'],
	// delete removes the property as written
	['delete o.location', 'delete o.location'],
	['delete a.b[c].d(e).location, f.location', 'delete a.b[$dy$k(c)/*$dy$k*/].d(e).location, f.$dy$loc$'],
	['delete (o).eval; delete o?.x.top; delete w.postMessage', 'delete (o).eval; delete o?.x.top; delete w.postMessage'],
	['o.delete.location', 'o.delete.$dy$loc$'],
	['typeof o.location', 'typeof o.$dy$loc$'],
	// an async arrow's parameter
	['x = async top => top.y', 'x = async $dy$top => $dy$top.y'],
	['x = { a: async location => location, async top() {} }', 'x = { a: async $dy$loc$ => $dy$loc$, async top() {} }'],
	// a method named eval, after another member of its class
	['class A { a() {} eval(e) { return 1 } }', 'class A { a() {} eval(e) { return 1 } }'],
	['class A { x = 1; eval(e) {} }', 'class A { x = 1; eval(e) {} }'],
	['a(); eval(b)', 'a(); eval($dy$e(b)/*$dy$*/)'],
	['if (a) { b } eval(c)', 'if (a) { b } eval($dy$e(c)/*$dy$*/)'],
];

test('rewrite cases', () => {
	for (const [input, expected] of cases) {
		assert.equal(rewriteJs(input), expected, `input: ${input}`);
	}
});

test('identity when nothing to do', () => {
	const src = 'var a = 1; function b() { return a * 2 }';
	assert.equal(rewriteJs(src), src);
});

test('unrewrite round-trips', () => {
	for (const [input] of cases) {
		// `a = b\n/location/g` lexes as division by design; skip ambiguous
		assert.equal(unrewriteJs(rewriteJs(input)), input, `input: ${input}`);
	}
});

test('rewritten code runs', () => {
	const fake = { href: 'https://real.example/' };
	const ctx = {
		$dy$loc$: fake,
		$dy$e: (x) => (typeof x === 'string' ? rewriteJs(x) : x),
		result: null,
	};
	ctx.$dy$eval = (x) => vm.runInContext(rewriteJs(String(x)), ctxObj);
	const ctxObj = vm.createContext(ctx);
	vm.runInContext(
		rewriteJs(`
		var local = 5;
		result = [location.href, eval("location.href + local"), (0, eval)("location.href")];
	`),
		ctxObj,
	);
	assert.deepEqual(JSON.parse(JSON.stringify(ctx.result)), [
		'https://real.example/',
		'https://real.example/5',
		'https://real.example/',
	]);
});

test('local bindings named location or top behave as written', () => {
	// each body runs as written, then rewritten in a realm where the real
	// names hold something else: a reference left unrenamed would read that
	const bodies = [
		'var a = 3, % = 5; return { b: a * %, c: [1].length * %, d: 2 * % + 1 }',
		'var % = [1, 2]; function* g() { yield { a: yield* % } } return [...g()]',
		'function* %() { yield 1 } return [...%()]',
		'function %(a) { return a * 2 } const r = [1, %(2)]; %(3); if (r) { %(4) } return [r, %(5)]',
		'var % = function () { return 2 }; %(); return %()',
		'function f(%) { g(); return %(2) } function g() {} return f((x) => x + 1)',
		'function f() {} class A { a = f()\n %\n b = 2 } return Object.keys(new A())',
		'class A { a() {} *%() { yield 4 } static *%() { yield 3 } } return [...A["%"](), ...new A()["%"]()]',
		'class A { a() { return 1 } eval(e) { return e } } return new A()["eval"](%)',
		'const o = { %: 1, a: { %: 3 } }; const w = () => o; return [delete o.a.%, delete w().%, Object.keys(o), Object.keys(o.a)]',
		'var % = 4, x = 1 ? 2 * % : 3 * %; return x',
	];
	for (const body of bodies)
		for (const name of ['location', 'top']) {
			const src = `(function () { ${body.replaceAll('%', name)}\n})()`;
			const native = vm.createContext({});
			vm.runInContext(`var ${name} = 7`, native);
			const want = JSON.stringify(vm.runInContext(src, native));
			const proxied = vm.createContext({});
			vm.runInContext(`var ${name} = "real", $dy$${name === 'location' ? 'loc$' : 'top'} = 7, $dy$k = (k) => k`, proxied);
			let got;
			try {
				got = JSON.stringify(vm.runInContext(rewriteJs(src), proxied));
			} catch (e) {
				got = String(e);
			}
			assert.equal(got, want, src);
		}
});

test('more contexts', () => {
	const more = [
		['f(a, eval("x"))', 'f(a, eval($dy$e("x")/*$dy$*/))'],
		['({eval(x) { return x }})', '({eval(x) { return x }})'],
		['class A { location = 1; top }', 'class A { location = 1; top }'],
		['eval(eval("a"))', 'eval($dy$e(eval($dy$e("a")/*$dy$*/))/*$dy$*/)'],
		['eval("location"); location', 'eval($dy$e("location")/*$dy$*/); $dy$loc$'],
		['x = `a${`b${location}`}c` + location', 'x = `a${`b${$dy$loc$}`}c` + $dy$loc$'],
		['x = {a: `${location}`}', 'x = {a: `${$dy$loc$}`}'],
		['return /top/', 'return /top/'],
		['a = b\n++c\n/location/', 'a = b\n++c\n/$dy$loc$/'],
		['location: for (;;) break location', 'location: for (;;) break location'],
		['x ? location : top', 'x ? $dy$loc$ : $dy$top'],
		['$location + top$ + _top', '$location + top$ + _top'],
	];
	for (const [input, expected] of more) assert.equal(rewriteJs(input), expected, `input: ${input}`);
});

test('postMessage', () => {
	const pm = [
		['parent.postMessage(x, "*")', 'parent[$dy$pm](x, "*")'],
		['a?.postMessage(1)', 'a?.[$dy$pm](1)'],
		['postMessage(1)', '$dy$post(1)'],
		['class W { postMessage(m) {} }', 'class W { postMessage(m) {} }'],
		['({postMessage(m) {}, postMessage: 1})', '({postMessage(m) {}, postMessage: 1})'],
		['"postMessage"', '"postMessage"'],
		['f(a, postMessage(x))', 'f(a, $dy$post(x))'],
	];
	for (const [input, expected] of pm) {
		assert.equal(rewriteJs(input), expected, input);
		assert.equal(unrewriteJs(rewriteJs(input)), input, input);
	}
});

test('computed access on window-likes', () => {
	const ck = [
		['window[key].href', 'window[$dy$k(key)/*$dy$k*/].href'],
		['document[k]', 'document[$dy$k(k)/*$dy$k*/]'],
		['window[0]', 'window[0]'],
		['window["foo"]', 'window["foo"]'],
		['window["location"]', 'window[$dy$k("location")/*$dy$k*/]'],
		['a.window[k]', 'a.window[$dy$k(k)/*$dy$k*/]'],
		['var document = 1', 'var document = 1'],
		['self[a[b]]', 'self[$dy$k(a[$dy$k(b)/*$dy$k*/])/*$dy$k*/]'],
	];
	for (const [input, expected] of ck) {
		assert.equal(rewriteJs(input), expected, input);
		assert.equal(unrewriteJs(rewriteJs(input)), input, input);
	}
});

test('dynamic import specifiers', () => {
	const cases = [
		['import(u)', 'import($dy$i(u)/*$dy$i*/)'],
		['import(a, { with: { type: "json" } })', 'import($dy$i(a)/*$dy$i*/, { with: { type: "json" } })'],
		['import(f(a, b), o)', 'import($dy$i(f(a, b))/*$dy$i*/, o)'],
		['import("./chunk.js")', 'import("./chunk.js")'],
		["import('blob:x')", "import($dy$i('blob:x')/*$dy$i*/)"],
		['class A { import() { return 1 } }', 'class A { import() { return 1 } }'],
		['({ import(x) {} })', '({ import(x) {} })'],
		['x.import(y)', 'x.import(y)'],
		['import()', 'import()'],
	];
	for (const [src, want] of cases) {
		assert.equal(rewriteJs(src), want, src);
		assert.equal(unrewriteJs(rewriteJs(src)), src, `${src} round-trips`);
	}
});

test('a line break after break/continue ends the statement: no label follows', () => {
	assert.equal(rewriteJs('for (;;) { if (x) continue\n top[0] = 1 }'), 'for (;;) { if (x) continue\n $dy$top[0] = 1 }');
	assert.equal(rewriteJs('for (;;) { break\n location.href = "x" }'), 'for (;;) { break\n $dy$loc$.href = "x" }');
	assert.equal(rewriteJs('for (;;) { continue /* a\nb */ top() }'), 'for (;;) { continue /* a\nb */ $dy$top() }');
	// a label on the same line is still a label
	assert.equal(rewriteJs('top: for (;;) { continue top }'), 'top: for (;;) { continue top }');
});

test('a line comment ends at any line terminator (CRLF files, bare \\r)', () => {
	assert.equal(rewriteJs('if (a) {\r\n    // here.\r\n    top = 1;\r\n}'), 'if (a) {\r\n    // here.\r\n    $dy$top = 1;\r\n}');
	assert.equal(rewriteJs('a;\r// c\rtop = 1;'), 'a;\r// c\r$dy$top = 1;');
	assert.equal(rewriteJs('a;\u2028// c\u2028location.href'), 'a;\u2028// c\u2028$dy$loc$.href');
	// a line comment that is the last thing in the file
	assert.equal(rewriteJs('top = 1; // end'), '$dy$top = 1; // end');
});

// a window held in any variable: a .top left as written hands out the real one,
// and a loop climbing .parent up to it never ends
test('every .top that could be a window is rewritten', () => {
	const T = '$dy$top';
	rewrites(
		[
			'return a().top;',
			'return a.top;',
			'x = a.top;',
			'f(a().top, b?.top)',
			'return this.currentWindow().top;',
			't == this.windowTop(!0).top',
			'if (b !== b.top) for (; b && b !== b.top; b = b.parent) {}',
			'x.top.document.title',
			'-a.top.length',
			'a.top === 0 || !a.top || typeof a.top',
			'x => a.top',
			'x || a.top && (a.top ?? c)',
			'x = a ? a.top : b.top[0]',
			'x = `${a.top}`',
			'x -= a.top ? 1 : 0; y += a.top || 0; z = !a.top | 2; w = typeof a.top < "u"; v = u | a.top === c',
			'class A { static x = a.top; [a.top]() {} }',
			'({ [a.top]: a.top })',
			'x = a.top\n++y',
			'return (a).top',
		].map((src) => [src, src.replace(/(\??\.)top\b/g, `$1${T}`)]),
	);
});

test('a .top that is a number, a target or a method stays as written', () => {
	rewrites(
		[
			'x = a.top + 1; y = 1 - a.top; z = -a.b().top; w = +a.top',
			'a.top * 2, a.top / 2, a.top % 2, a.top ** 2, a.top | 0',
			'a.top < b || a.top >= c || d > a.top || e <= f.g[0].top',
			'a.top = 1; a.top += 2; a.top ||= 3; a.top ??= 4; a.top++; --a.top',
			'x += a.top; x -= b.c.top',
			'el.style.top, rect.top, this.contentRect.top, rects[0].top',
			'x = el.getBoundingClientRect().top; y = $(el).offset().top; z = e.position().top',
			'a.top.toFixed(2)',
			'heap.top(); new a.top(); a.top`x`; a.top?.(); delete a.top',
		].map((src) => [src, src]),
	);
});

// every `location` left in these is one the page could read the proxy URL from:
// the lexer lost its place before reaching it, or never saw the name
const rewrites = (pairs) => {
	for (const [src, want] of pairs) {
		assert.equal(rewriteJs(src), want, src);
		assert.equal(unrewriteJs(rewriteJs(src)), src, `${src} round-trips`);
		if (!/^(?:import|export)\b/.test(src)) new vm.Script(`async function f() { ${rewriteJs(src)}\n}`);
	}
};

test('regex or division: the quotes after it stay in step', () => {
	rewrites([
		['x = 1./2, y = "a/b"; location', 'x = 1./2, y = "a/b"; $dy$loc$'],
		['x = {a: 1}/2; "/"; location', 'x = {a: 1}/2; "/"; $dy$loc$'],
		['switch (a) { default: /\'/.test(a) } location', 'switch (a) { default: /\'/.test(a) } $dy$loc$'],
		['export default /["\']/g; location', 'export default /["\']/g; $dy$loc$'],
		['class A { #in; m() { return this.#in / 2 + "/" + location } }', 'class A { #in; m() { return this.#in / 2 + "/" + $dy$loc$ } }'],
		['x = o.if(a) / 2; "/"; location', 'x = o.if(a) / 2; "/"; $dy$loc$'],
		['for await (const a of b) /\'/.test(a); location', 'for await (const a of b) /\'/.test(a); $dy$loc$'],
		['x = [.../\'/g[Symbol.split](s), location]', 'x = [.../\'/g[Symbol.split](s), $dy$loc$]'],
	]);
});

test('CRLF line continuations and HTML comments', () => {
	rewrites([
		['x = "a\\\r\nb"; location; "c"', 'x = "a\\\r\nb"; $dy$loc$; "c"'],
		["<!-- it's\nlocation.href\n//'", "<!-- it's\n$dy$loc$.href\n//'"],
		["a()\n --> don't\nlocation.href", "a()\n --> don't\n$dy$loc$.href"],
		['while (i --> 0) location', 'while (i --> 0) $dy$loc$'],
	]);
});

test('identifiers spelled with \\u escapes', () => {
	const marked = (name, written) => `${name}/*$dy$=${written}*/`;
	rewrites([
		['loc\\u0061tion.href', `${marked('$dy$loc$', 'loc\\u0061tion')}.href`],
		['o.loc\\u{61}tion', `o.${marked('$dy$loc$', 'loc\\u{61}tion')}`],
		['t\\u006fp.location', `${marked('$dy$top', 't\\u006fp')}.$dy$loc$`],
		['w.post\\u004dessage(1)', `w${marked('[$dy$pm]', '.post\\u004dessage')}(1)`],
		['\\u0065val(x)', '\\u0065val($dy$e(x)/*$dy$*/)'],
		['wind\\u006fw[k]', 'wind\\u006fw[$dy$k(k)/*$dy$k*/]'],
		['x = `${loc\\u0061tion}`', `x = \`\${${marked('$dy$loc$', 'loc\\u0061tion')}}\``],
		// not one of the names: left alone
		['\\u{61}location + loc\\u0061tions', '\\u{61}location + loc\\u0061tions'],
	]);
});

test('optional and chained computed access on window-likes', () => {
	rewrites([
		['window?.[k]', 'window?.[$dy$k(k)/*$dy$k*/]'],
		['self ?. [k]', 'self ?. [$dy$k(k)/*$dy$k*/]'],
		['window.self[k]', 'window.self[$dy$k(k)/*$dy$k*/]'],
		['top.document[k]', '$dy$top.document[$dy$k(k)/*$dy$k*/]'],
		['e.source?.window[k]', 'e.source?.window[$dy$k(k)/*$dy$k*/]'],
		['this.window[k]', 'this.window[$dy$k(k)/*$dy$k*/]'],
	]);
});

// minified and obfuscated code holds windows in variables and builds names at
// run time: every subscript that can be a string is mapped
test('computed access on any object', () => {
	const K = (x) => `$dy$k(${x})/*$dy$k*/`;
	rewrites([
		['w[k]', `w[${K('k')}]`],
		['w[d(1)][d(2)]', `w[${K('d(1)')}][${K('d(2)')}]`],
		['x = {a: 1}[k], y = "s"[k], z = f()[k]', `x = {a: 1}[${K('k')}], y = "s"[${K('k')}], z = f()[${K('k')}]`],
		['w["loca" + t]', `w[${K('"loca" + t')}]`],
		['o?.[k](1)', `o?.[${K('k')}](1)`],
		['a[b[c]] = d', `a[${K(`b[${K('c')}]`)}] = d`],
		['delete o[k].x', `delete o[${K('k')}].x`],
	]);
});

test('brackets that are not a subscript, or only ever a number, stay as written', () => {
	rewrites(
		[
			'a[0] + a[12] + a[i++] + a[--i] + a[i - 1] + a[x | 0] + a["x"] + a[Symbol.iterator]',
			'let [a] = b; const [c] = d; var [e] = f; for (const [g] of h) {}',
			'[a, b] = [b, a]; x = [y]; f([z]); x = [...y]; return [q]',
			'if (x) [a] = b\nwhile (x) {}\n[c] = d',
			'const { [k]: v } = o; x = { [k]: 1 }; class A { [k]() {} }',
			'delete o[k]; delete a.b[c]',
			'x = y[a, b]',
		].map((src) => [src, src]),
	);
});

test('brackets are matched past regexes, templates and objects inside them', () => {
	rewrites([
		['eval(function (s) { return /[)"]/.test(s) }(x))', 'eval($dy$e(function (s) { return /[)"]/.test(s) }(x))/*$dy$*/)'],
		['eval(function () { if (a) /\\)/.test(b) })', 'eval($dy$e(function () { if (a) /\\)/.test(b) })/*$dy$*/)'],
		['eval(`${ f({}, `}`) }`)', 'eval($dy$e(`${ f({}, `}`) }`)/*$dy$*/)'],
		['eval(a++ / 2 + ")")', 'eval($dy$e(a++ / 2 + ")")/*$dy$*/)'],
		['window[a.map(y => { return /]/ })[0]]', 'window[$dy$k(a.map(y => { return /]/ })[0])/*$dy$k*/]'],
		['import(f(x, /,/), y)', 'import($dy$i(f(x, /,/))/*$dy$i*/, y)'],
	]);
});

test('class fields and methods after any heritage, with or without semicolons', () => {
	rewrites([
		['class A extends b.C { location = 1; top }', 'class A extends b.C { location = 1; top }'],
		['x = class extends mixin(B)(c) { top = 2 }', 'x = class extends mixin(B)(c) { top = 2 }'],
		['class A { x = 1\n eval(a) {} }', 'class A { x = 1\n eval(a) {} }'],
		['class A { x = y\n location() {} }', 'class A { x = y\n location() {} }'],
		['class A { x = 1\n postMessage(m) {} }', 'class A { x = 1\n postMessage(m) {} }'],
		['class A { postMessage = (m) => m }', 'class A { postMessage = (m) => m }'],
		// a function's body is no class's
		['function f(a) { location = a }', 'function f(a) { $dy$loc$ = a }'],
	]);
});

test('super.x is the parent class member', () => {
	// (renamed, the lookup would start over at this object and recurse)
	const src = `class A extends B {
		postMessage(m) { return super.postMessage(m) }
		get location() { return super.location }
		f() { return super.eval + super.top }
	}`;
	assert.equal(rewriteJs(src), src);
});

test('labels named top or location keep their name', () => {
	for (const src of [
		'x = 1\ntop: for (;;) break top',
		'x = "s"\ntop: for (;;) break top',
		'outer: top: for (;;) break top',
		'do top: break top; while (0)',
		'if (a) b(); else top: break top',
		'return\ntop: for (;;) continue top',
	])
		assert.equal(rewriteJs(src), src, src);
	// a ternary's branch is not a label, on its own line or nested
	assert.equal(rewriteJs('x = a ?\n top : b'), 'x = a ?\n $dy$top : b');
	assert.equal(rewriteJs('x = a ? b ? c : top : d'), 'x = a ? b ? c : $dy$top : d');
});

test('keys of parameter and assignment patterns are read through the new name', () => {
	rewrites([
		['({location: l} = window)', '({$dy$loc$: l} = window)'],
		['({location} = window)', '({$dy$loc$} = window)'],
		['function f({location: l}) {}', 'function f({$dy$loc$: l}) {}'],
		['function f({top})\n{}', 'function f({$dy$top})\n{}'],
		['x = ({location}, b) => location', 'x = ({$dy$loc$}, b) => $dy$loc$'],
		['x = ({a: {top: t = 1}}) => t', 'x = ({a: {$dy$top: t = 1}}) => t'],
		['try {} catch ({location: l}) {}', 'try {} catch ({$dy$loc$: l}) {}'],
		['[{location: l}] = x', '[{$dy$loc$: l}] = x'],
		['const [{top: t}] = x', 'const [{$dy$top: t}] = x'],
		['var a = 1, {location: l} = window', 'var a = 1, {$dy$loc$: l} = window'],
		['const {postMessage: send} = window', 'const {[$dy$pm]/*$dy$p*/: send} = window'],
		['const {postMessage} = port', 'const {[$dy$pm]/*$dy$s*/:$dy$post} = port'],
		// literals, calls and blocks are not patterns
		['f({location: 1}); if (a) ({top: 1})', 'f({location: 1}); if (a) ({top: 1})'],
		['x = [{top: 1}, {location: 2}].map(g)', 'x = [{top: 1}, {location: 2}].map(g)'],
		['if (f({top: 1})) { g() }', 'if (f({top: 1})) { g() }'],
		['f({location})\n{ }', 'f({location/*$dy$*/:$dy$loc$})\n{ }'],
	]);
});

test('absolute specifiers of imports and re-exports go to their proxy form', () => {
	const spec = (u) => `/p/${u.slice(8)}`;
	for (const [src, want] of [
		['import "https://a.test/x.js"', 'import "/p/a.test/x.js"'],
		["import x, { y } from 'https://a.test/x.js'", "import x, { y } from '/p/a.test/x.js'"],
		['export * from "https://a.test/x.js"', 'export * from "/p/a.test/x.js"'],
		['export { a as b } from/* c */"https://a.test/x.js"', 'export { a as b } from/* c */"/p/a.test/x.js"'],
		['x = Array.from("https://a.test/")', 'x = Array.from("https://a.test/")'],
		['const from = "https://a.test/"', 'const from = "https://a.test/"'],
	])
		assert.equal(rewriteJs(src, spec), want, src);
});

test('long arrays and objects with these keys stay linear', () => {
	const n = 20000;
	const src = `x = [${'{id: 1, top: 2},'.repeat(n)}{}]; y = {${'a: {top},'.repeat(n)}}`;
	const t = performance.now();
	rewriteJs(src);
	// (quadratic took over 10 s here)
	assert.ok(performance.now() - t < 2000);
});

test('a variable named of (a minifier\'s) is no keyword', () => {
	rewrites([
		['var of = 8; x = of / 2; y = "/"; location', 'var of = 8; x = of / 2; y = "/"; $dy$loc$'],
		['x = of[k]', 'x = of[$dy$k(k)/*$dy$k*/]'],
		['for (const a of /\'/.source) location', 'for (const a of /\'/.source) $dy$loc$'],
		['for (const [a] of [b]) ;', 'for (const [a] of [b]) ;'],
	]);
});

test('computed method names stay as written', () => {
	const src = 'x = {get [k](){ return 1 }, set [k](v){}, async [k](){}}; class A { static get [k](){} async [Symbol.asyncIterator](){} }';
	rewrites([[src, src]]);
});

test('a rest element does not take a key the pattern named', () => {
	rewrites([
		['const {location, ...r} = p', 'const {location/*$dy$*/:$dy$loc$, ...r} = p'],
		['f = ({top = 0, ...o}) => top', 'f = ({top/*$dy$*/:$dy$top = 0, ...o}) => $dy$top'],
		['const {location: l, ...r} = p', 'const {location: l, ...r} = p'],
		['var {postMessage, ...r} = port', 'var {postMessage/*$dy$*/:$dy$post, ...r} = port'],
	]);
});

test('a subscript ending in a number can still be a name', () => {
	const K = (x) => `a[$dy$k(${x})/*$dy$k*/]`;
	rewrites(['k || 0', 'k ?? -1', 'c ? k : n - 1', '++i && k'].map((x) => [`a[${x}]`, K(x)]));
});

test('labels, deletes and keywords used as names', () => {
	rewrites([
		['switch (a) { case 1: top: for (;;) break top }', 'switch (a) { case 1: top: for (;;) break top }'],
		['switch (a) { case "x": postMessage: { break postMessage } }', 'switch (a) { case "x": postMessage: { break postMessage } }'],
		['delete w.location.x', 'delete w.$dy$loc$.x'],
		['x = o.get\nlocation.href = x', 'x = o.get\n$dy$loc$.href = x'],
		['x = set\nlocation()', 'x = set\n$dy$loc$()'],
		['x = c ? async * top : 0', 'x = c ? async * $dy$top : 0'],
	]);
});

test('spacing inside import.meta and .postMessage survives the round trip', () => {
	for (const src of ['x = import . meta.url', 'a.\n\tpostMessage(1)', 'a?. postMessage(1)']) assert.equal(unrewriteJs(rewriteJs(src)), src);
});

test('top-level lines with no semicolons stay linear', () => {
	const src = 'a()\npostMessage(1)\n'.repeat(20000);
	const t = performance.now();
	rewriteJs(src);
	// (quadratic took 10 s here)
	assert.ok(performance.now() - t < 2000);
});
