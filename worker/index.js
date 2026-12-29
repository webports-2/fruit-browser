// Cloudflare Workers version of the relay in server/index.js
const BASE = '/dynamo/';
const DROP = new Set(['connection', 'keep-alive', 'proxy-connection', 'transfer-encoding', 'te', 'trailer', 'upgrade', 'host', 'content-length', 'accept-encoding']);
const PASS = ['content-type', 'cache-control', 'expires', 'etag', 'last-modified', 'age', 'date', 'content-range', 'accept-ranges', 'content-language', 'pragma'];

const fail = (status, message) =>
	new Response(message, { status, headers: { 'x-dy-error': message, 'cache-control': 'no-store' } });

function target(value, self, schemes) {
	try {
		const u = new URL(value);
		return schemes.includes(u.protocol) && u.host !== self.host ? u : null;
	} catch {
		return null;
	}
}

function meta(value) {
	try {
		const list = JSON.parse(decodeURIComponent(value || '[]'));
		return Array.isArray(list) ? list : [];
	} catch {
		return [];
	}
}

async function relay(req, self) {
	const url = target(self.searchParams.get('u'), self, ['http:', 'https:']);
	if (!url) return fail(400, 'bad url');

	const headers = new Headers();
	for (const [k, v] of [...meta(req.headers.get('x-dy')), ...meta(req.headers.get('x-dy-n'))]) {
		const name = String(k).toLowerCase();
		if (!DROP.has(name) && !name.startsWith('x-dy')) headers.append(name, v);
	}
	for (const name of ['user-agent', 'accept-language', 'content-type', 'if-none-match', 'if-modified-since'])
		if (!headers.has(name) && req.headers.has(name)) headers.set(name, req.headers.get(name));

	let r;
	try {
		const body = req.method === 'GET' || req.method === 'HEAD' ? undefined : await req.arrayBuffer();
		r = await fetch(url, { method: req.method, headers, body, redirect: 'manual' });
	} catch (e) {
		return fail(502, 'upstream failed');
	}

	// the runtime has already decompressed the body, so drop the size and encoding headers
	const raw = [...r.headers].filter(([k]) => !['set-cookie', 'content-encoding', 'content-length', 'transfer-encoding'].includes(k));
	for (const c of r.headers.getSetCookie()) raw.push(['set-cookie', c]);

	const out = new Headers({ vary: 'x-dy', 'x-dy-h': encodeURIComponent(JSON.stringify(raw)) });
	for (const name of PASS) if (r.headers.has(name)) out.set(name, r.headers.get(name));
	if (r.statusText) out.set('x-dy-st', encodeURIComponent(r.statusText));

	let status = r.status;
	const browserCache = status === 304 && (req.headers.has('if-none-match') || req.headers.has('if-modified-since'));
	if (status >= 300 && status < 400 && !browserCache) {
		out.set('x-dy-status', String(status));
		status = 200;
	}
	return new Response([204, 205, 304].includes(status) ? null : r.body, { status, headers: out });
}

function socket(req, self) {
	const url = target(self.searchParams.get('u'), self, ['ws:', 'wss:']);
	if (!url || req.headers.get('upgrade') !== 'websocket') return fail(400, 'bad websocket');
	const headers = new Headers(req.headers);
	for (const name of ['host', 'cookie', 'authorization', 'origin']) headers.delete(name);
	if (self.searchParams.get('o')) headers.set('origin', self.searchParams.get('o'));
	if (self.searchParams.get('c')) headers.set('cookie', self.searchParams.get('c'));
	return fetch(url.href.replace(/^ws/, 'http'), { headers });
}

function allowed(req, password) {
	if (!password) return true;
	try {
		const decoded = atob((req.headers.get('authorization') || '').replace(/^Basic /, ''));
		return decoded.slice(decoded.indexOf(':') + 1) === password;
	} catch {
		return false;
	}
}

export default {
	async fetch(req, env) {
		const self = new URL(req.url);
		if (!allowed(req, env.PASSWORD))
			return new Response('password required', { status: 401, headers: { 'www-authenticate': 'Basic realm="fruitbrowser"' } });

		const path = self.pathname;
		if (path === `${BASE}r`) return relay(req, self);
		if (path === `${BASE}w`) return socket(req, self);
		if (path === `${BASE}rtc`) return Response.json({ iceServers: [] });
		if (path.startsWith(`${BASE}~/`)) {
			// a proxied page opened before the service worker was ready
			if (req.headers.get('sec-fetch-mode') !== 'navigate') return new Response(null, { status: 404 });
			return new Response(
				`<!doctype html><meta charset="utf-8"><title>Loading</title><script>navigator.serviceWorker.register("${BASE}sw.js",{scope:"${BASE}~/"}).then(()=>navigator.serviceWorker.ready).then(()=>location.reload())</script>`,
				{ headers: { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' } },
			);
		}
		return env.ASSETS.fetch(req);
	},
};
