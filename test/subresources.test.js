import assert from 'node:assert/strict';
import { dataScript } from '../src/shared/html.js';
import { test } from 'node:test';
import { createCodec } from '../src/shared/url.js';
import { createRewriter } from '../src/shared/rewrite.js';
import { rewriteJs, unrewriteJs } from '../src/shared/js.js';

const codec = createCodec({ prefix: '/dynamo/~/', origin: 'http://localhost:8080' });
const rw = createRewriter(codec, { inject: () => '', full: true });
const P = 'http://localhost:8080/dynamo/~/';
const page = (html) => {
	const d = rw.document('https://site.example/app/', {});
	return d.write(html) + d.end();
};

test('an import map sends modules through the proxy', () => {
	const out = page(
		`<script type="importmap">{"imports":{"react":"https://cdn.example/react.js","local":"./local.js","pre/":"https://cdn.example/pre/"},"scopes":{"https://cdn.example/":{"dep":"https://other.example/dep.js"}},"integrity":{"https://cdn.example/react.js":"sha384-x"}}</script>`,
	);
	const map = JSON.parse(/<script type="importmap">(.*)<\/script>/s.exec(out)[1]);
	assert.equal(map.imports.react, `${P}https:cdn.example/react.js`);
	assert.equal(map.imports['pre/'], `${P}https:cdn.example/pre/`);
	assert.equal(map.imports.local, './local.js', 'a relative target resolves under the proxy by itself');
	assert.deepEqual(map.scopes, { [`${P}https:cdn.example/`]: { dep: `${P}https:other.example/dep.js` } });
	assert.equal(map.integrity, undefined, 'a hash of the original files, which no longer are what is served');
});

test('a malformed import map is left alone, and other JSON scripts are not touched', () => {
	const bad = `<script type="importmap">{"imports": nope}</script>`;
	assert.equal(page(bad), bad);
	const json = `<script type="application/json">{"u":"https://cdn.example/x.js"}</script>`;
	assert.equal(page(json), json);
});

test('subresources and stylesheets of a document name the proxy', () => {
	const out = page(
		`<link rel="stylesheet" href="https://cdn.example/a.css" integrity="sha256-x"><link rel="preload" as="image" imagesrcset="https://cdn.example/i1.png 1x, https://cdn.example/i2.png 2x"><img src="https://cdn.example/p.png" srcset="https://cdn.example/p2.png 2x"><div style="background:url(https://cdn.example/b.png)"></div><style>@import "https://cdn.example/c.css"; .x{background:url(//cdn.example/d.png)}</style>`,
	);
	assert.match(out, new RegExp(`href="${P}https:cdn.example/a.css"`));
	assert.doesNotMatch(out, /integrity="sha256-x"/);
	assert.match(out, new RegExp(`imagesrcset="${P}https:cdn.example/i1.png 1x, ${P}https:cdn.example/i2.png 2x"`));
	assert.match(out, new RegExp(`src="${P}https:cdn.example/p.png"`));
	assert.match(out, new RegExp(`url\\(${P}https:cdn.example/b.png\\)`));
	assert.match(out, new RegExp(`@import "${P}https:cdn.example/c.css"`));
	assert.match(out, /url\(\/\/localhost:8080\/dynamo\/~\/https:cdn.example\/d.png\)/);
	assert.doesNotMatch(out, /https:\/\/cdn\.example/);
});

test('import() of an absolute URL goes through the runtime, a relative one stays', () => {
	assert.match(rewriteJs(`import("https://cdn.example/m.js")`), /\$dy\$i\(/);
	assert.match(rewriteJs(`import("//cdn.example/m.js")`), /\$dy\$i\(/);
	assert.equal(rewriteJs(`import("./m.js")`), `import("./m.js")`);
});

test('static import specifiers name the same URL import() and the import map do', () => {
	const inline = (code) => page(`<script type="module">${code}</script>`).replace(/^<script type="module">|<\/script>$/g, '');
	const to = `${P}https:cdn.example/`;
	assert.equal(inline(`import "https://cdn.example/a.js";`), `import "${to}a.js";`);
	assert.equal(inline(`import * as r from 'https://cdn.example/b.js';`), `import * as r from '${to}b.js';`);
	assert.equal(
		inline(`import d, {\n x as y,\n z\n} from "https://cdn.example/c.js?q=1";\nimport("https://cdn.example/d.js");`),
		`import d, {\n x as y,\n z\n} from "${to}c.js?q=1";\nimport($dy$i("https://cdn.example/d.js")/*$dy$i*/);`,
	);
	// what stays: relative specifiers (they resolve under the proxy), and text that only looks like an import
	const same = `import a from "./a.js"; import { b } from "../b.js"; const s = 'import "https://cdn.example/x.js"'; obj.import = "https://cdn.example/y.js";`;
	assert.equal(inline(same), same);
});

test('a static import with a long clause is still found', () => {
	const names = Array.from({ length: 400 }, (_, i) => `export${i} as e${i}`).join(',');
	const out = page(`<script type="module">import{${names}}from"https://cdn.example/big.js";</script>`);
	assert.match(out, new RegExp(`from"${P}https:cdn.example/big.js"`));
});

const sheet = (text) => page(`<style>${text}</style>`).slice('<style>'.length, -'</style>'.length);

test('every CSS spelling of a URL is rewritten', () => {
	for (const css of [
		'a{b:URL(https://cdn.example/x)}',
		'@IMPORT "https://cdn.example/x";',
		'@import"https://cdn.example/x";',
		'@import/**/url(https://cdn.example/x);',
		'@\\69mport "https://cdn.example/x";',
		'a{b:u\\72l(https://cdn.example/x)}',
		'a{b:\\75 rl("https://cdn.example/x")}',
		'a{b:url("https://cdn.example/a)b\'")}',
		'a{b:url(https\\3a \\2f/cdn.example/x)}',
		'a{b:url("https:\\2f\\2f cdn.example/x")}',
		'a{b:url(\\/\\/cdn.example/x)}',
		'a{b:image-set("https://cdn.example/1" 1x, url(https://cdn.example/2) 2x)}',
		'a{b:-webkit-image-set("//cdn.example/1" type("image/png") 1x, "//cdn.example/2" 2x)}',
		'a{b:url( https://cdn.example/x',
	]) {
		const out = sheet(css).replaceAll('//localhost:8080/dynamo/~/', '/dynamo/~/');
		assert.doesNotMatch(out, /\/\/ ?cdn\.example|\\2f/, `${css} -> ${out}`);
		assert.match(out, /dynamo\/~\/https:cdn\.example/, `${css} -> ${out}`);
	}
});

test('CSS that names no URL to fetch stays as written', () => {
	for (const css of [
		'@namespace svg url(http://www.w3.org/2000/svg); svg|a{}',
		'@namespace "http://www.w3.org/1999/xhtml";',
		'a::after{content:"url(https://cdn.example/x)"}',
		'/* url(https://cdn.example/x) */ a{}',
		'a{b:myurl(https://cdn.example/x)}',
		'a{b:image-set(url("x.png") type("image/png") 1x)}',
		'a{content:"\\f101"; b:url(x\\ y.png) url(#f)}',
	])
		assert.equal(sheet(css), css);
	assert.equal(sheet('a{b:url("https://cdn.example/a\\"b")}'), `a{b:url("${P}https:cdn.example/a%22b")}`);
});

test('srcset candidates split as the browser splits them', () => {
	const out = page('<img srcset="https://cdn.example, https://cdn.example/b,c 2x,//cdn.example/d 3x">');
	assert.equal(
		out,
		`<img srcset="${P}https:cdn.example/, ${P}https:cdn.example/b,c 2x,//localhost:8080/dynamo/~/https:cdn.example/d 3x">`,
	);
});

test('a link that is also a prefetch hint is rewritten once', () => {
	for (const rel of ['preconnect', 'dns-prefetch', 'prefetch', 'prerender'])
		assert.equal(
			page(`<link rel=${rel} href="https://cdn.example/">`),
			`<link rel=${rel} href="${P}https:cdn.example/">`,
		);
});

test('the other elements that fetch', () => {
	const out = page(
		'<image src="https://cdn.example/1"><tr background="https://cdn.example/2"><th background="https://cdn.example/3">' +
			'<tbody background="https://cdn.example/4"><input type=image src="https://cdn.example/5">' +
			'<video poster="https://cdn.example/6"><track src="https://cdn.example/7"></video>',
	);
	assert.equal([...out.matchAll(new RegExp(`"${P}https:cdn.example/\\d"`, 'g'))].length, 7, out);
});

test('quoted refresh URLs end at their quote', () => {
	const out = page(`<meta http-equiv=refresh content="0; url='https://cdn.example/x' extra">`);
	assert.match(out, /content="0; url='http:\/\/localhost:8080\/dynamo\/~\/https:cdn\.example\/x' extra"/);
});

test('import map keys that are URLs match the rewritten specifiers', () => {
	const out = page('<script type="importmap">{"imports":{"https://cdn.example/a.js":"/b.js","react":"//cdn.example/r"},"scopes":{"/s/":{"https://cdn.example/a.js":"./c.js"}}}</script>');
	const map = JSON.parse(out.slice(out.indexOf('>') + 1, out.lastIndexOf('<')));
	assert.equal(Object.keys(map.imports)[0], `${P}https:cdn.example/a.js`);
	assert.equal(Object.keys(map.imports)[1], 'react');
	assert.deepEqual(Object.keys(Object.values(map.scopes)[0]), [`${P}https:cdn.example/a.js`]);
});

// no worker sees a data: script, so its source is rewritten in the URL itself
test('a data: script is rewritten, percent-encoded or base64, and read back', () => {
	const src = 'location.href; "€ %"';
	for (const url of [`data:text/javascript,${encodeURIComponent(src)}`, `data:text/javascript;base64,${Buffer.from(src).toString('base64')}`]) {
		const attr = /src="([^"]*)"/.exec(page(`<script src="${url}"></script>`))[1];
		assert.notEqual(attr, url);
		assert.equal(dataScript(attr, unrewriteJs), url);
		const body = attr.slice(attr.indexOf(',') + 1);
		const code = url.includes(';base64') ? Buffer.from(body, 'base64').toString() : decodeURIComponent(body);
		assert.equal(code, rewriteJs(src));
	}
	const plain = `<script src="data:text/javascript,1%2B1"></script>`;
	assert.equal(page(plain), plain);
});
