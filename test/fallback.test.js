import assert from 'node:assert/strict';
import { test } from 'node:test';
import { withFallback } from '../src/conduit/index.js';

const make = (fn) => {
	const calls = [];
	return { calls, request: async (url, init) => (calls.push(`${init.method} ${url}`), fn(url, init)) };
};
const ok = (who) => async () => ({ status: 200, who });
const broken = async () => {
	throw new Error('Hyper client: PROTOCOL_ERROR');
};

test('a GET the primary fails is answered by the fallback, and its origin stays there', async () => {
	const primary = make(async (url) => (url.startsWith('https://bad.test') ? broken() : { status: 200, who: 'primary' }));
	const fallback = make(ok('fallback'));
	const t = withFallback(primary, fallback);
	assert.equal((await t.request('https://bad.test/a', { method: 'GET' })).who, 'fallback');
	// the origin is remembered: no second try on the primary, whatever the method
	assert.equal((await t.request('https://bad.test/b', { method: 'POST', body: new ArrayBuffer(1) })).who, 'fallback');
	assert.equal(primary.calls.length, 1);
	// other origins keep the primary
	assert.equal((await t.request('https://good.test/', { method: 'GET' })).who, 'primary');
});

test('a POST that failed on the primary is not sent again', async () => {
	const primary = make(broken);
	const fallback = make(ok('fallback'));
	const t = withFallback(primary, fallback);
	await assert.rejects(t.request('https://x.test/', { method: 'POST', body: new ArrayBuffer(1) }), /PROTOCOL_ERROR/);
	assert.equal(fallback.calls.length, 0);
});

test('a cancelled request is not a failure of the origin', async () => {
	const ctl = new AbortController();
	const primary = make(async () => {
		ctl.abort();
		throw new DOMException('aborted', 'AbortError');
	});
	const fallback = make(ok('fallback'));
	const t = withFallback(primary, fallback);
	await assert.rejects(t.request('https://x.test/', { method: 'GET', signal: ctl.signal }), { name: 'AbortError' });
	assert.equal(fallback.calls.length, 0);
	primary.request = async () => ({ status: 200, who: 'primary' });
	assert.equal((await t.request('https://x.test/', { method: 'GET' })).who, 'primary');
});

test('a Cloudflare challenge is asked again through the fallback, and its origin stays there', async () => {
	const challenge = async (url) => ({ status: 403, headers: url.startsWith('https://cf.test') ? [['CF-Mitigated', 'challenge']] : [], who: 'primary' });
	const primary = make(challenge);
	const fallback = make(ok('fallback'));
	const t = withFallback(primary, fallback);
	assert.equal((await t.request('https://cf.test/', { method: 'GET' })).who, 'fallback');
	assert.equal((await t.request('https://cf.test/submit', { method: 'POST' })).who, 'fallback');
	assert.equal((await t.request('https://challenges.cloudflare.com/turnstile/v0/api.js', { method: 'GET' })).who, 'fallback');
	// read off the request, so a restarted worker (an empty memory) agrees
	const fresh = withFallback(primary, fallback);
	const flow = 'https://site.test/cdn-cgi/challenge-platform/h/g/fo/x';
	assert.equal((await fresh.request(flow, { method: 'POST' })).who, 'fallback');
	assert.equal((await fresh.request('https://site.test/', { method: 'POST', keyed: [['cookie', 'a=1; cf_clearance=x']] })).who, 'fallback');
	// an ordinary 403 is the site's own answer
	assert.equal((await t.request('https://other.test/', { method: 'GET' })).who, 'primary');
	assert.equal(primary.calls.length, 2);
});

test('a page the primary is refused is asked of the fallback, and moves there only if served', async () => {
	const primary = make(async () => ({ status: 403, who: 'primary', headers: [] }));
	let status = 403;
	const fallback = make(async () => ({ status, who: 'fallback', headers: [] }));
	const t = withFallback(primary, fallback);
	const page = { method: 'GET', loose: [['sec-fetch-mode', 'navigate']] };
	assert.equal((await t.request('https://x.test/', page)).who, 'primary', 'refused by both: the first answer');
	// an XHR's 403 is the application's own
	assert.equal((await t.request('https://x.test/api', { method: 'GET', loose: [['sec-fetch-mode', 'cors']] })).who, 'primary');
	assert.equal(fallback.calls.length, 1);
	status = 200;
	assert.equal((await t.request('https://x.test/', page)).who, 'fallback');
	assert.equal((await t.request('https://x.test/img', { method: 'GET' })).who, 'fallback', 'the origin moved');
	assert.equal(primary.calls.length, 3);
});

test('the fallback is only avoided for the time given', async () => {
	let bad = true;
	const primary = make(async () => (bad ? broken() : { status: 200, who: 'primary' }));
	const fallback = make(ok('fallback'));
	const t = withFallback(primary, fallback, { ttl: 20 });
	assert.equal((await t.request('https://x.test/', { method: 'GET' })).who, 'fallback');
	bad = false;
	await new Promise((r) => setTimeout(r, 40));
	assert.equal((await t.request('https://x.test/', { method: 'GET' })).who, 'primary');
});
