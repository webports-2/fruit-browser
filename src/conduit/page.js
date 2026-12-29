// A page's end of conduit: it gives the service worker a port to the
// SharedWorker whenever the worker asks for one, and carries the page's
// WebSockets. Used by the host page and by the runtime in proxied pages.
//
// The service worker asks (`{ dy: 'conduit?' }`) instead of being handed a
// port once, because it has no other way to get one: it cannot start a
// SharedWorker itself, a restart forgets its ports, and a SharedWorker dies
// with the last page that started it.

const VERSION = typeof __CONDUIT_VERSION__ === 'string' ? __CONDUIT_VERSION__ : 'dev';

/**
 * @param {Window & typeof globalThis} win  the realm, before anything in it is hooked
 * @param {string} base  the URL directory dynamo is served from, absolute
 * @param {{ wisp: string, module: string }} config
 */
export function conduitPage(win, base, config) {
	const { SharedWorker, MessageChannel, ArrayBuffer } = win;
	if (!SharedWorker) return null;
	const container = win.navigator.serviceWorker;
	const sockets = new Map();
	let port = null;
	let nextId = 1;

	const connect = () => {
		if (port) return port;
		const worker = new SharedWorker(`${base}conduit-worker.js?v=${VERSION}`, { type: 'module', name: `dynamo-conduit-${config.client}-${VERSION}` });
		port = worker.port;
		port.onmessage = (e) => {
			const msg = e.data;
			if (msg.type === 'error') return console.warn('dynamo: conduit failed to start:', msg.error);
			if (msg.type !== 'ws-event') return;
			const on = sockets.get(msg.id);
			if (!on) return;
			if (msg.event === 'close') sockets.delete(msg.id);
			on(msg);
		};
		port.postMessage({ type: 'init', config });
		return port;
	};

	container?.addEventListener('message', (e) => {
		if (e.data?.dy !== 'conduit?') return;
		const channel = new MessageChannel();
		try {
			connect().postMessage({ type: 'port', port: channel.port2 }, [channel.port2]);
		} catch {
			return; // no SharedWorker for this document (sandboxed): another page answers
		}
		e.source.postMessage({ dy: 'conduit', port: channel.port1 }, [channel.port1]);
	});
	container?.startMessages();

	// Attach now, not when first asked: a SharedWorker is frozen with the last
	// page that holds it, and this page's requests are already on their way to
	// it when the one it replaces goes. Attaching wakes it.
	try {
		connect();
	} catch {}

	return {
		connect,
		/** open a WebSocket; `on` receives its { event, data, code, reason } */
		open(url, protocols, headers, on) {
			const p = connect();
			const id = nextId++;
			sockets.set(id, on);
			p.postMessage({ type: 'ws-open', id, url, protocols, headers });
			return {
				send: (data) => p.postMessage({ type: 'ws-send', id, data }, data instanceof ArrayBuffer ? [data] : []),
				close: (code, reason) => p.postMessage({ type: 'ws-close', id, code, reason }),
			};
		},
	};
}

/**
 * the SharedWorker's configuration: the server's own Wisp endpoint and the chosen
 * client ('epoxy', the default, or 'libcurl'), unless the host page names others
 */
export function conduitConfig(origin, base, custom) {
	const client = custom?.client ?? 'epoxy';
	return { wisp: `${origin.replace(/^http/, 'ws')}${base}c`, module: `${origin}${base}${client}.js`, ...custom, client };
}
