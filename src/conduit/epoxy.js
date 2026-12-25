// Conduit over epoxy-tls (rustls and hyper). `./libcurl.js` gives the worker the
// same two methods.

// Epoxy 2 keeps an HTTP/1.1 connection pooled after the far end has closed it,
// and sends nothing for the next request it gives that connection, which then
// waits a minute and fails. The wisp socket says which host lost a connection:
// that host's next request gets a client of its own, with an empty pool.
const stale = new Set(); // host:port
const own = new Map(); // host:port -> client

function watchStreams() {
	const [CONNECT, CLOSE] = [1, 4];
	const view = (d) => (ArrayBuffer.isView(d) ? new DataView(d.buffer, d.byteOffset, d.byteLength) : new DataView(d));
	const utf8 = new TextDecoder();
	self.WebSocket = class extends self.WebSocket {
		#hosts = new Map(); // stream id -> host:port

		constructor(...args) {
			super(...args);
			this.addEventListener('message', ({ data }) => {
				if (!(data instanceof ArrayBuffer) || data.byteLength < 5 || view(data).getUint8(0) !== CLOSE) return;
				const id = view(data).getUint32(1, true);
				const host = this.#hosts.get(id);
				if (this.#hosts.delete(id)) stale.add(host);
			});
		}

		send(data) {
			if (typeof data !== 'string') {
				const v = view(data);
				const type = v.getUint8(0);
				// CONNECT: type, stream id, stream type, port, hostname
				if (type === CONNECT) this.#hosts.set(v.getUint32(1, true), `${utf8.decode(new Uint8Array(v.buffer, v.byteOffset + 8, v.byteLength - 8))}:${v.getUint16(6, true)}`);
				else if (type === CLOSE) this.#hosts.delete(v.getUint32(1, true));
			}
			super.send(data);
		}
	};
}

let watching = false;

export async function loadEpoxy({ module, wisp }) {
	const epoxy = await import(module || '@mercuryworkshop/epoxy-tls/epoxy-bundled');
	await epoxy.default();
	if (!watching) watchStreams();
	watching = true;
	const connect = () => {
		const opts = new epoxy.EpoxyClientOptions();
		opts.wisp_v2 = true;
		if (typeof navigator !== 'undefined') opts.user_agent = navigator.userAgent;
		return new epoxy.EpoxyClient(wisp, opts);
	};
	const client = connect();

	function clientFor(url) {
		const u = new URL(url);
		const host = `${u.hostname.replace(/^\[|\]$/g, '')}:${u.port || (u.protocol === 'http:' || u.protocol === 'ws:' ? 80 : 443)}`;
		if (stale.delete(host)) {
			// (the one it had is collected once nothing is running on it)
			own.delete(host);
			own.set(host, connect());
			// each holds a socket: the oldest goes, and its host starts over
			if (own.size > 32) {
				const [oldest] = own.keys();
				own.delete(oldest);
				stale.add(oldest);
			}
		}
		return own.get(host) ?? client;
	}

	return {
		async fetch(url, { method, headers, body }) {
			const res = await clientFor(url).fetch(url, { method, headers, body, redirect: 'manual' });
			// a Response built in JS drops Set-Cookie (a forbidden response
			// header); epoxy keeps every header, repeated ones as arrays, on
			// rawHeaders
			const list = [];
			if (res.rawHeaders) {
				for (const [k, v] of Object.entries(res.rawHeaders)) {
					if (Array.isArray(v)) for (const x of v) list.push([k, String(x)]);
					else list.push([k, String(v)]);
				}
			} else for (const [k, v] of res.headers) list.push([k, v]);
			return { status: res.status, statusText: res.statusText || '', headers: list, body: res.body };
		},
		socket(url, protocols, headers, on) {
			const handlers = new epoxy.EpoxyHandlers(on.open, on.close, on.error, on.message);
			return clientFor(url).connect_websocket(handlers, url, protocols, headers);
		},
	};
}
