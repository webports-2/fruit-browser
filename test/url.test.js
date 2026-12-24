import assert from 'node:assert/strict';
import { test } from 'node:test';
import { postForm } from '../src/shared/post.js';
import { createCodec } from '../src/shared/url.js';
import { createRewriter } from '../src/shared/rewrite.js';

const codec = createCodec({ prefix: '/dynamo/~/', origin: 'http://localhost:8080' });
const proxied = 'http://localhost:8080/dynamo/~/https:support.google.com/youtube?p=videoError&hl=en';

test('a proxied URL a page moved to the other scheme is still the same proxied URL', () => {
	// scripts that see http: in an https: page "fix" it before using it
	const upgraded = proxied.replace('http:', 'https:');
	assert.equal(codec.encode(upgraded), proxied, 'not encoded a second time');
	assert.equal(codec.decode(upgraded), 'https://support.google.com/youtube?p=videoError&hl=en');
	assert.equal(codec.isProxied(upgraded), true);
});

test('a real site is still encoded, even on the proxy host', () => {
	assert.equal(codec.encode('https://example.com/a?b#c'), 'http://localhost:8080/dynamo/~/https:example.com/a?b#c');
	assert.equal(codec.encode('https://localhost:8080/other'), 'http://localhost:8080/dynamo/~/https:localhost:8080/other');
	assert.equal(codec.decode('https://localhost:8080/other'), null);
});

test('a re-submitted form survives fields named like form members', () => {
	const calls = [];
	class Element {
		children = [];
		style = {};
		setAttribute(k, v) {
			this[`@${k}`] = v;
		}
		appendChild(c) {
			this.children.push(c);
			// named property access: a control hides the member of its name
			if (c.name) this[c.name] = c;
		}
		remove() {
			calls.push('remove');
		}
	}
	class Form extends Element {
		submit() {
			calls.push(['submit', this['@enctype']]);
		}
	}
	const doc = {
		defaultView: { Element, HTMLFormElement: Form },
		createElement: (t) => (t === 'form' ? new Form() : new Element()),
		documentElement: new Element(),
	};
	postForm(doc, '/a', [['submit', '1'], ['remove', '2'], ['enctype', '3'], ['style', '4']], 'text/plain');
	assert.deepEqual(calls, [['submit', 'text/plain'], 'remove']);
});

test('an empty query or fragment is part of the URL', () => {
	for (const real of ['https://ex.com/echo?', 'https://ex.com/a#', 'https://ex.com/a.eot?#iefix', 'https://ex.com/?#']) {
		const out = codec.encode(real);
		assert.ok(out.endsWith(real.slice('https://ex.com'.length)), out);
		assert.equal(codec.decode(out), real);
		assert.equal(codec.encode(out.replace('http:', 'https:')), out);
	}
	const rw = createRewriter(codec);
	for (const [value, want] of [
		['/echo?', '/dynamo/~/https:ex.com/echo?'],
		['//ex.com/a#', '//localhost:8080/dynamo/~/https:ex.com/a#'],
		['https://ex.com/f.eot?#iefix', 'http://localhost:8080/dynamo/~/https:ex.com/f.eot?#iefix'],
	])
		assert.equal(rw.nav(value, 'https://ex.com/', 'a'), want);
});
