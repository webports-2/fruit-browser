// Conduit SharedWorker: holds the TLS client (Epoxy or libcurl.js, both WASM) and
// proxies fetch and WebSocket requests from the service worker and page bridge.
//
// Started as: new SharedWorker('conduit-worker.js', { type: 'module', name: 'dynamo-conduit-…' })
// All pages and the SW share one client instance through this worker.
import { loadEpoxy } from './epoxy.js';
import { loadLibcurl } from './libcurl.js';

let client = null;
// resolves once the client is loaded; a failed start is tried again by the next init
let starting = null;

async function init(config) {
	client = await (config.client === 'libcurl' ? loadLibcurl : loadEpoxy)(config);
}

// what a browser's network stack adds to every request, and a service worker
// therefore never sees: a request without it is nobody's browser
const acceptLanguage = (() => {
	const list = typeof navigator !== 'undefined' ? (navigator.languages ?? []) : [];
	const firefox = typeof navigator !== 'undefined' && /\bFirefox\//.test(navigator.userAgent);
	const step = firefox ? 1 / list.length : 0.1;
	return list.map((l, i) => (i === 0 ? l : `${l};q=${Math.max(0.1, 1 - i * step).toFixed(1)}`)).join(',');
})();

// response bodies being streamed to a port, by request id: cancel() them
const portFetches = new WeakMap();
function getFetches(port) {
	let m = portFetches.get(port);
	if (!m) { m = new Map(); portFetches.set(port, m); }
	return m;
}

const portSockets = new WeakMap();
function getSockets(port) {
	let m = portSockets.get(port);
	if (!m) { m = new Map(); portSockets.set(port, m); }
	return m;
}

function handleMessage(port, msg) {
	if (msg.type === 'init') {
		if (!starting) {
			starting = init(msg.config);
			starting.catch((e) => {
				starting = null;
				port.postMessage({ type: 'error', error: String(e) });
			});
		}
		return;
	}

	if (msg.type === 'ping') {
		port.postMessage({ type: 'pong' });
		return;
	}

	if (msg.type === 'port') {
		const incoming = msg.port;
		incoming.onmessage = (ev) => handleMessage(incoming, ev.data);
		incoming.start?.();
		return;
	}

	if (msg.type === 'fetch') {
		(async () => {
			const id = msg.id;
			const fetches = getFetches(port);
			let sent = false;
			try {
				await starting;
				const headers = {};
				if (msg.headers) for (const [k, v] of msg.headers) headers[k] = v;
				if (acceptLanguage) headers['accept-language'] ??= acceptLanguage;
				const res = await client.fetch(msg.url, { method: msg.method || 'GET', headers, body: msg.body ?? undefined });
				// the head goes out now and the body as it arrives: a stream
				// (server-sent events, a chat reply) is usable while it runs
				const reader = res.body ? res.body.getReader() : null;
				if (reader) fetches.set(id, reader);
				port.postMessage({ type: 'fetch-res', id, status: res.status, statusText: res.statusText, headers: res.headers });
				sent = true;
				while (reader) {
					const { done, value } = await reader.read();
					if (done) break;
					// a view onto a bigger buffer is copied, a whole one moves
					const whole = value.byteOffset === 0 && value.byteLength === value.buffer.byteLength;
					const chunk = whole ? value.buffer : value.slice().buffer;
					port.postMessage({ type: 'fetch-chunk', id, chunk }, [chunk]);
				}
				fetches.delete(id);
				port.postMessage({ type: 'fetch-end', id });
			} catch (e) {
				// a cancelled stream is not an error anyone is waiting on
				if (fetches.delete(id) || !sent) port.postMessage({ type: sent ? 'fetch-error' : 'fetch-res', id, error: String(e) });
			}
		})();
		return;
	}

	if (msg.type === 'fetch-cancel') {
		const reader = getFetches(port).get(msg.id);
		getFetches(port).delete(msg.id);
		reader?.cancel().catch(() => {});
		return;
	}

	if (msg.type === 'ws-open') {
		(async () => {
			const id = msg.id;
			try {
				await starting;
				const headers = {};
				if (msg.headers) for (const [k, v] of Object.entries(msg.headers)) headers[k] = v;
				const ws = await client.socket(msg.url, msg.protocols || [], headers, {
					open: () => port.postMessage({ type: 'ws-event', id, event: 'open' }),
					close: (code, reason) => {
						getSockets(port).delete(id);
						port.postMessage({ type: 'ws-event', id, event: 'close', code, reason });
					},
					error: (err) => port.postMessage({ type: 'ws-event', id, event: 'error', error: String(err) }),
					message: (data) => {
						// binary frames arrive as a Uint8Array: a page gets bytes, as a
						// WebSocket gives them, not a view onto WASM memory
						if (ArrayBuffer.isView(data)) {
							const whole = data.byteOffset === 0 && data.byteLength === data.buffer.byteLength;
							const buf = whole ? data.buffer : data.slice().buffer;
							port.postMessage({ type: 'ws-event', id, event: 'message', data: buf }, [buf]);
						} else if (data instanceof ArrayBuffer) port.postMessage({ type: 'ws-event', id, event: 'message', data }, [data]);
						else port.postMessage({ type: 'ws-event', id, event: 'message', data });
					},
				});
				getSockets(port).set(id, ws);
			} catch (e) {
				port.postMessage({ type: 'ws-event', id, event: 'error', error: String(e) });
				port.postMessage({ type: 'ws-event', id, event: 'close', code: 1006, reason: String(e) });
			}
		})();
		return;
	}

	if (msg.type === 'ws-send') {
		const ws = getSockets(port).get(msg.id);
		if (ws) ws.send(msg.data);
		return;
	}

	if (msg.type === 'ws-close') {
		const ws = getSockets(port).get(msg.id);
		if (ws) ws.close(msg.code ?? 1000, msg.reason ?? '');
		return;
	}
}

self.onconnect = (e) => {
	const port = e.ports[0];
	port.onmessage = (ev) => handleMessage(port, ev.data);
	port.start();
};
