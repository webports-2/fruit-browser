// Conduit over libcurl.js (curl and mbedTLS), with the same two methods as
// `./epoxy.js`. It leans on internals of libcurl.js 0.7
// (`create_response`, `stream_response`, `create_request`, `end_callback`), so
// that version is pinned.

const BODILESS = new Set([204, 205, 304]);

export async function loadLibcurl({ module, wisp }) {
	const { libcurl } = await import(module || 'libcurl.js/bundled');
	await libcurl.load_wasm();
	// libcurl.js appends host:port to this
	libcurl.set_websocket(wisp.endsWith('/') ? wisp : `${wisp}/`);

	class Session extends libcurl.HTTPSession {
		// what the server said, not a `Response`: one built in JS drops
		// Set-Cookie, and refuses a body with a 304
		static create_response(body, { status, headers }) {
			return { status, headers, body };
		}

		// Two gaps to fill. A transfer that dies part way ends its stream as if it
		// were whole, so the error is kept for the reader to raise. And aborting
		// through a signal leaves the request counted as running, which spins the
		// session's event loop for good: `cancel` ends it the way curl would.
		stream_response(url, onHead, onEnd) {
			const id = this.last_request_id;
			let code = 0;
			return super.stream_response(
				url,
				(stream) => {
					stream.failure = () => (code > 0 ? new Error(libcurl.get_error_string(code)) : null);
					stream.abort = () => this.request_callbacks[id] && this.end_callback(id, -1);
					onHead(stream);
				},
				(error) => {
					code = error;
					onEnd(error);
				},
			);
		}
	}

	// libcurl.js has no way to say "no body": for a HEAD, curl would wait for the
	// one content-length promises, so the request ends with its headers
	class HeadSession extends Session {
		stream_response(url, onHead, onEnd) {
			const id = this.last_request_id;
			const decoder = new TextDecoder();
			let status = 0;
			let complete = false;
			let answered = false;
			return this.create_request(
				url,
				() => {},
				(error) => {
					// over HTTP/2 the stream ends with the headers, which curl calls
					// a partial file
					if (complete) error = 0;
					if (!error && !answered) onHead(null);
					answered = true;
					onEnd(error);
				},
				(bytes) => {
					const line = decoder.decode(bytes);
					if (line.startsWith('HTTP/')) status = Number(line.split(' ')[1]);
					else if (line === '\r\n' && status >= 200) {
						complete = true;
						// (not from inside curl's own callback)
						setTimeout(() => this.request_callbacks[id] && this.end_callback(id, 0));
					}
				},
			);
		}
	}

	const session = new Session();
	session.set_connections(256, 128, 6);
	const heads = new HeadSession();

	return {
		async fetch(url, { method, headers, body }) {
			// curl sends no length for a request that has no body
			if (!body?.byteLength && (method === 'POST' || method === 'PUT' || method === 'PATCH')) headers['content-length'] = '0';
			// over plain http curl would ask for an h2c upgrade, which no browser does
			const version = url.startsWith('https:') ? 2 : 1.1;
			const res = await (method === 'HEAD' ? heads : session).fetch(url, { method, headers, body, redirect: 'manual', _libcurl_http_version: version });
			const head = { status: res.status, statusText: '', headers: res.headers };
			if (method === 'HEAD' || BODILESS.has(res.status)) return { ...head, body: null };
			const reader = res.body.getReader();
			return {
				...head,
				body: new ReadableStream({
					async pull(controller) {
						const { done, value } = await reader.read();
						if (!done) return controller.enqueue(value);
						const failed = res.body.failure();
						if (failed) controller.error(failed);
						else controller.close();
					},
					cancel() {
						res.body.abort();
					},
				}),
			};
		},

		async socket(url, protocols, headers, on) {
			let opened = false;
			let closing = null;
			class Socket extends libcurl.CurlWebSocket {
				// libcurl.js reports nothing when a socket fails to connect
				create_request(target, data, end, head) {
					return super.create_request(
						target,
						data,
						(error) => {
							end(error);
							if (!error || opened || closing) return;
							const why = libcurl.get_error_string(error);
							on.error(why);
							on.close(1006, why);
						},
						head,
					);
				}
			}
			const ws = new Socket(url, protocols, { headers: { ...headers } });
			ws.onopen = () => {
				opened = true;
				if (closing) ws.close();
				else on.open();
			};
			ws.onmessage = on.message;
			// curl gives no close code or reason: ours when we closed, else 1000
			ws.onclose = () => {
				if (!closing) on.close(1000, '');
			};
			ws.onerror = (error) => {
				const why = libcurl.get_error_string(error);
				on.error(why);
				on.close(1006, why);
			};
			return {
				send: (data) => ws.send(typeof data === 'string' ? data : new Uint8Array(data)),
				close(code, reason) {
					if (closing) return;
					closing = { code, reason };
					if (opened) ws.close();
					on.close(code, reason);
				},
			};
		},
	};
}
