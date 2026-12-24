import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createRewriter } from '../src/shared/rewrite.js';
import { createCodec } from '../src/shared/url.js';

const codec = createCodec({ prefix: '/dy/~/', origin: 'http://proxy.test' });
const rw = createRewriter(codec, {
	inject: (url) => `<script src="/dy/c.js" data-u="${url}"></script>`,
});
const doc = (html, url = 'https://ex.com/a/b.html') => {
	const r = rw.document(url);
	return r.write(html) + r.end();
};
// the same document fed one character at a time
const trickle = (html, url = 'https://ex.com/a/b.html') => {
	const r = rw.document(url);
	let out = '';
	for (const ch of html) out += r.write(ch);
	return out + r.end();
};

test('codec', () => {
	assert.equal(codec.encode('https://ex.com/a?b#c'), 'http://proxy.test/dy/~/https:ex.com/a?b#c');
	assert.equal(codec.decode('http://proxy.test/dy/~/http:a.b:81/x?y'), 'http://a.b:81/x?y');
	assert.equal(codec.decode('/dy/~/https:ex.com'), 'https://ex.com/');
	assert.equal(codec.decode('/dy/~/images/x.png'), null);
	assert.equal(codec.encode('data:text/plain,hi'), 'data:text/plain,hi');
	const x = createCodec({ prefix: '/p/', origin: 'http://h', codec: 'xor' });
	const e = x.encode('https://secret.example/path');
	assert.ok(!e.includes('secret'));
	assert.equal(x.decode(e), 'https://secret.example/path');
});

test('navigation attributes', () => {
	const out = doc(
		'<!doctype html><html><head><title>t</title></head><body>' +
			'<a href="https://other.com/x?y=1&amp;z=2">a</a>' +
			'<a href="/root">b</a><a href="rel">c</a><a href="#f">d</a>' +
			"<a href='//cdn.com/p'>e</a><form action=/go method=get></form>" +
			'<iframe src="https://yt.com/embed"></iframe><img src="https://img.com/i.png">' +
			'<a href="javascript:location.href=1">j</a></body></html>',
	);
	assert.match(out, /<a href="http:\/\/proxy\.test\/dy\/~\/https:other\.com\/x\?y=1&amp;z=2">a/);
	assert.match(out, /<a href="\/dy\/~\/https:ex\.com\/root">b/);
	assert.match(out, /<a href="rel">c/);
	assert.match(out, /<a href="#f">d/);
	assert.match(out, /<a href="\/\/proxy\.test\/dy\/~\/https:cdn\.com\/p">e/);
	assert.match(out, /<form action="\/dy\/~\/https:ex\.com\/go" method=get>/);
	assert.match(out, /<iframe src="http:\/\/proxy\.test\/dy\/~\/https:yt\.com\/embed">/);
	assert.match(out, /<img src="https:\/\/img\.com\/i\.png">/); // untouched
	assert.match(out, /href="javascript:\$dy\$loc\$\.href=1"/);
});

test('injection point and scripts', () => {
	const out = doc(
		'<!DOCTYPE html><html><head><meta charset="utf-8"><title>x</title>' +
			'<script integrity="sha-1" src="a.js"></script><script>location.href</script>' +
			'<script type="application/json">{"location":1}</script></head></html>',
	);
	assert.ok(
		out.startsWith(
			'<!DOCTYPE html><html><head><meta charset="utf-8"><title>x</title><script src="/dy/c.js"',
		),
		out,
	);
	assert.match(out, /<script  src="a.js"><\/script><script>\$dy\$loc\$\.href<\/script>/);
	assert.match(out, /\{"location":1\}/);
});

test('handlers, refresh, csp, base', () => {
	const out = doc(
		'<head><base href="https://ex.com/sub/"><meta http-equiv="refresh" content="0; url=/next">' +
			'<meta http-equiv="Content-Security-Policy" content="default-src \'self\'"></head>' +
			'<body onload="if(top!=self)top.location=self.location"><a href="x">x</a></body>',
	);
	assert.match(out, /<base href="http:\/\/proxy\.test\/dy\/~\/https:ex\.com\/sub\/">/);
	assert.match(out, /content="0; url=\/dy\/~\/https:ex\.com\/next"/);
	assert.match(out, /http-equiv="Content-Security-Policy" content="">/);
	assert.match(out, /onload="if\(\$dy\$top!=self\)\$dy\$top\.\$dy\$loc\$=self\.\$dy\$loc\$"/);
});

test('streaming matches one-shot', () => {
	const html =
		'<!doctype html><head><script>var a = "</scr" + "ipt>"; location.href</script><style>a{}</style>' +
		'<!-- <a href="/c"> --></head><body><a href="/x" onclick="location=1">t</a>' +
		'<textarea><a href="/no"></textarea><iframe srcdoc="<a href=\'/s\'>s</a>"></iframe></body>';
	assert.equal(trickle(html), doc(html));
	const out = doc(html);
	assert.match(out, /<!-- <a href="\/c"> -->/); // comments untouched
	assert.match(out, /<textarea><a href="\/no"><\/textarea>/); // raw text untouched
	assert.match(out, /srcdoc="&lt;script|srcdoc="<script/);
});

test('unnav round trip', () => {
	const docOrigin = 'https://ex.com';
	for (const v of ['https://other.com/x', '/root?q', '//cdn.com/p', 'javascript:location.href=1']) {
		const n = rw.nav(v, 'https://ex.com/a/b.html');
		assert.equal(rw.unnav(n, docOrigin), v, v);
	}
});

const P = 'http://proxy.test/dy/~/https:';
const full = createRewriter(codec, { inject: () => '<script src="/dy/c.js"></script>', full: true });
const all = (html, url = 'https://ex.com/a/b.html') => {
	const r = full.document(url);
	return r.write(html) + r.end();
};
// no absolute or protocol-relative URL of a real host is left
const noLeak = (html) => {
	const out = all(html);
	assert.doesNotMatch(out.replaceAll('//proxy.test', ''), /\/\/real\.test/, `${html}\n -> ${out}`);
	return out;
};

test('every split of a document gives the one-shot output', () => {
	const tail =
		'<!--><a href=//real.test/1><!-- x --!><a href="//real.test/2"><!DOCTYPE x>' +
		'</p x=">"></ bogus><svg><![CDATA[ > ]]><style>a{fill:url(&quot;//real.test/3&quot;)}</style><a xlink:href="//real.test/4"/></svg>' +
		'<script><!--\ndocument.write("<script></script>");location\n--></script><style>@import"//real.test/5";</style>' +
		'<textarea/></textarea><a href="/x?&amp;y">&';
	for (const html of [
		`<!doctype html><html><head><meta charset=utf-8></head><body>${tail}`,
		'<meta charset=utf-8>',
		'<!doctype html><!-- only -->text',
		'<title>unclosed',
		'<!-- unclosed',
		'<p></',
		'<a href="//real.test/',
	]) {
		const want = all(html);
		for (let at = 0; at <= html.length; at++) {
			const r = full.document('https://ex.com/a/b.html');
			assert.equal(r.write(html.slice(0, at)) + r.write(html.slice(at)) + r.end(), want, `split at ${at} of ${html}`);
		}
		const r = full.document('https://ex.com/a/b.html');
		let out = '';
		for (const ch of html) out += r.write(ch);
		assert.equal(out + r.end(), want, html);
	}
});

test('a late injection goes after the doctype and outside unclosed constructs', () => {
	assert.match(all('<!doctype html>'), /^<!doctype html><script/);
	assert.match(all('<title>t'), /^<title>t<\/title><script/);
	assert.match(all('<!-- c'), /^<script [^>]*><\/script><!-- c$/);
});

test('comments, CDATA, bogus comments and end tags end where the browser ends them', () => {
	noLeak('<!--><a href=//real.test/>-->');
	noLeak('<!---><a href=//real.test/>-->');
	noLeak('<!-- a --!><a href=//real.test/>');
	noLeak('<![CDATA[><a href=//real.test/>]]>');
	noLeak('</ <!--><a href=//real.test/>');
	noLeak('</p x="><!--"><a href=//real.test/>');
	const kept = '<svg><![CDATA[><a href=//real.test/>]]></svg><!--!><a href=//real.test/>-->';
	assert.ok(all(kept).endsWith(kept));
});

test("self-closing syntax means nothing on HTML elements", () => {
	assert.match(all('<script src=x />location.href</script>'), /\$dy\$loc\$\.href/);
	const text = '<textarea/><a href=//real.test/></textarea>';
	assert.ok(all(text).endsWith(text));
	const slash = '<svg><style a=b/>a{}</style></svg>';
	assert.ok(all(slash).endsWith(slash)); // the / is the value's
	noLeak('<svg><style/><a href=//real.test/></svg>');
});

test('SVG and MathML: no raw title/textarea, references and paint URLs rewritten', () => {
	noLeak('<svg><title><a href=//real.test/>x</a></title></svg>');
	noLeak('<svg><a xlink:href="//real.test/a">x</a></svg>');
	noLeak('<svg><use xlink:href="//real.test/s.svg#i"/><feImage href="//real.test/f.png"/></svg>');
	noLeak('<svg><script href="//real.test/s.js"/><textPath href="//real.test/p#a"/></svg>');
	noLeak('<svg><rect fill="url(//real.test/g.svg#a)" mask="url(//real.test/m.svg#m)"/></svg>');
	noLeak('<svg><style>rect{fill:url(&quot;//real.test/g.svg#a&quot;)}</style></svg>');
	noLeak('<svg><a><set attributeName="href" to="//real.test/"/><animate attributeName=xlink:href values="//real.test/1;//real.test/2"/></a></svg>');
	noLeak('<math><mi href="//real.test/">x</mi></math>');
	noLeak('<svg><foreignObject><img src=//real.test/i><a href=//real.test/></a></foreignObject></svg>');
	// outside SVG an unknown element's href is the page's own business
	const custom = '<svg></svg><x-link href="/p"></x-link>';
	assert.ok(all(custom).endsWith(custom));
	// inside foreignObject HTML rules are back
	const inner = '<svg><foreignObject><textarea><a href=//real.test/></textarea></foreignObject></svg>';
	assert.ok(all(inner).endsWith(inner));
});

test('a script holding "<!--<script>" does not end at the next </script>', () => {
	const out = all('<script><!--\nw("<script></script>");location.href\n--></script><a href=//real.test/>');
	assert.match(out, /\$dy\$loc\$\.href/);
	assert.match(out, /<a href="\/\/proxy\.test/);
	const json = '<script type="text/template"><!--<script></script><a href=//real.test/>--></script>';
	assert.ok(all(json).endsWith(json));
	assert.match(all('<script><!--\nx()</script><a href=//real.test/>'), /<a href="\/\/proxy\.test/);
});

test('character references are read as a browser reads them', () => {
	// without ';', followed by '=' or more letters: the query as written
	assert.match(all('<a href="/s?q=1&tab=a&lt=2&num=3&quot=4&copyx">'), /ex\.com\/s\?q=1&amp;tab=a&amp;lt=2&amp;num=3&amp;quot=4&copyx"/);
	// references we have no table for stay references
	assert.match(all('<a href="/s?&hellip;&constructor;&toString;">'), /ex\.com\/s\?&hellip;&constructor;&toString;"/);
	assert.match(all('<a href="/s" style="font-family:&eacute;;b:url(/x)">'), /font-family:&eacute;;/);
	assert.match(all('<b onclick="f(\'&rsaquo; &copy 1\',location)">'), /'&rsaquo; &copy 1'/);
	assert.match(all('<b onclick="f(&apos;&amp;hellip;&apos;,location)">'), /'&amp;hellip;'/);
	// astral and windows-1252 references survive re-escaping
	assert.match(all('<b onclick="f(\'😀&#x1F600;&#151;\',location)">'), /'&#128512;&#128512;&#8212;'/);
	noLeak('<a href="&#000000000047;/real.test/">');
	noLeak('<a href="&sol;&sol;real&period;test/">');
});

test('duplicate attributes and bases: the first one counts', () => {
	assert.match(all('<script type="" type="application/json">location.href</script>'), /\$dy\$loc\$/);
	const out = all('<base href="//real.test/d/" href="//other.test/"><base href="//other.test/"><a href="/r">');
	assert.match(out, /<a href="\/dy\/~\/https:real\.test\/r">/);
});

test('javascript: URLs are percent-decoded before rewriting', () => {
	assert.match(all('<a href="javascript:%6Cocation.href=1">'), /javascript:\$dy\$loc\$\.href=1"/);
	assert.match(all('<a href="javascript:location.href=\'%2541%zz\'">'), /\.href='%2541%zz'/);
});

test('URLs that only look like ours, and relative ones that climb out', () => {
	assert.match(all('<a href="http://proxy.test.real.test/">'), /href="http:\/\/proxy\.test\/dy\/~\/http:proxy\.test\.real\.test\/"/);
	assert.match(all('<a href="//proxy.test/dy/~/https:real.test/">'), /href="\/\/proxy\.test\/dy\/~\/https:real\.test\/"/);
	assert.match(all('<img src="../../x.png?a">'), /src="\/dy\/~\/https:ex\.com\/x\.png\?a"/);
	assert.match(all('<a href=".%2e/%2E./x">'), /href="\/dy\/~\/https:ex\.com\/x"/);
	const fine = '<img src="../x.png"><img src="c/../../y.png"><a href="?u=../../..">';
	assert.ok(all(fine).endsWith(fine));
});

test('an XHTML document closes elements with "/>"', () => {
	const r = full.document('https://ex.com/', { xml: true });
	const out = r.write('<script src="a.js"/><title/><a href="//real.test/">x</a>') + r.end();
	assert.match(out, /<a href="\/\/proxy\.test/);
});

// a page in a legacy (or undeclared) charset is decoded byte for byte, its
// non-ASCII bytes standing in U+F780-U+F7FF
const bytes = (s) => new TextDecoder('x-user-defined').decode(new TextEncoder().encode(s));

test('a rewritten URL keeps the bytes of a byte-for-byte document', () => {
	const e = bytes('é');
	const out = all(`<a href="/caf${e}?q=${e}#${e}">x</a><img srcset="//real.test/${e}.png 1x"><p style="background:url('/${e}')">`);
	assert.ok(out.includes(`href="/dy/~/https:ex.com/caf${e}?q=${e}#${e}"`), out);
	assert.ok(out.includes(`srcset="//proxy.test/dy/~/https:real.test/${e}.png 1x"`), out);
	assert.ok(out.includes(`url('/dy/~/https:ex.com/${e}')`), out);
	// a host has to be read to be proxied
	assert.match(all(`<a href="https://m${bytes('ü')}nchen.test/">`), /https:xn--mnchen-3ya\.test\//);
});

test('an import map comes out right whatever the encoding', () => {
	const out = all('<script type="importmap">{"imports":{"é":"/a.js"}}</script>');
	assert.doesNotMatch(out, /[^\x00-\x7f]/);
	assert.ok(out.includes('"\\u00e9":"/dy/~/https:ex.com/a.js"'), out);
});

test('scripts and styles in SVG and XML are character data', () => {
	const script = (out) => /<script>(.*)<\/script>/s.exec(out)[1];
	// the script is what the references and CDATA sections say, and stays so
	const js = script(all('<svg><script>if (1 &lt; 2 &amp;&amp; location.href) f(&quot;&#233;&quot;)</script></svg>'));
	assert.equal(js, 'if (1 &lt; 2 &amp;&amp; $dy$loc$.href) f(&quot;&#233;&quot;)');
	const cdata = script(all('<svg><script><![CDATA[ a(); location.href = "]" ]]></script></svg>'));
	assert.equal(cdata, ' a(); $dy$loc$.href = &quot;]&quot; ');
	const r = full.document('https://ex.com/', { xml: true });
	const out = r.write('<script>//<![CDATA[\na(); location.href = 1\n//]]></script>') + r.end();
	assert.equal(script(out), '//\na(); $dy$loc$.href = 1\n//');
	// </p> and </br> end the drawing: what follows is HTML again
	for (const end of ['</p>', '</br>']) {
		const html = `<svg><g>${end}<style>a::after{content:"&apos;";background:url(/x.png)}</style>`;
		assert.ok(all(html).includes('content:"&apos;";background:url(/dy/~/https:ex.com/x.png)'), end);
	}
});
