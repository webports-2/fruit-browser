// The host page's side: register the worker, make proxied URLs, drive frames.
//
//   <script src="/dynamo/host.js"></script>
//   const dy = new Dynamo();            // { base: '/dynamo/', codec: 'plain' }
//   await dy.ready;
//   dy.frame(document.querySelector('iframe')).go('https://example.com');
import { createCodec } from '../shared/url.js';
import { postForm } from '../shared/post.js';
import { conduitConfig, conduitPage } from '../conduit/page.js';

const SEARCH = 'https://duckduckgo.com/?q=%s';

export class Dynamo {
	/**
	 * @param {{ base?: string, codec?: 'plain' | 'xor', search?: string, debug?: boolean, transport?: 'conduit' | 'auto' | 'http' | 'mux', directWebSockets?: string[], webrtc?: { iceServers?: { urls: string | string[], username?: string, credential?: string }[], direct?: boolean }, conduit?: { client?: 'epoxy' | 'libcurl', wisp?: string, module?: string } }} [opts]
	 *   `transport`: 'conduit' (the default) does TLS in the browser, through Epoxy or
	 *   (`conduit: { client: 'libcurl' }`) libcurl.js, and reaches the server over Wisp;
	 *   it falls back to the relay (`'auto'`) where the server does not serve that client or the browser has no SharedWorker. 'auto' | 'http' | 'mux'
	 *   pick how the relay itself is spoken to.
	 */
	constructor(opts = {}) {
		this.base = opts.base ?? '/dynamo/';
		this.prefix = `${this.base}~/`;
		this.codec = createCodec({ prefix: this.prefix, origin: location.origin, codec: opts.codec ?? 'plain' });
		this.searchUrl = opts.search ?? SEARCH;
		const params = new URLSearchParams();
		if (opts.codec && opts.codec !== 'plain') params.set('codec', opts.codec);
		if (opts.debug) params.set('debug', '1');
		// hosts whose WebSockets the browser opens itself instead of the relay
		if (opts.directWebSockets?.length) params.set('dws', opts.directWebSockets.join(','));
		// the TURN servers WebRTC may relay through (relay-only, never anything else)
		// (direct: the browser makes WebRTC connections itself, with the page's own servers, and so shows its addresses to them)
		if (opts.webrtc?.iceServers?.length || opts.webrtc?.direct) params.set('rtc', JSON.stringify({ iceServers: opts.webrtc.iceServers ?? [], ...(opts.webrtc.direct ? { direct: true } : {}) }));
		const wanted = opts.transport ?? 'conduit';
		const config = conduitConfig(location.origin, this.base, opts.conduit);
		this.ready = (async () => {
			// Conduit needs a SharedWorker and its client's module (an optional
			// dependency, which the server serves when it is installed)
			const conduit = wanted === 'conduit' && typeof SharedWorker !== 'undefined' && (await Dynamo.reachable(config.module));
			if (wanted === 'conduit' && !conduit) console.warn(`dynamo: conduit is unavailable here (no SharedWorker, or no ${config.client} at`, config.module, '); using the relay');
			if (conduit) {
				params.set('conduit', opts.conduit ? JSON.stringify(opts.conduit) : '1');
				// answers the worker when it asks for a port, and starts the client now
				// (the SharedWorker lives as long as a page that started it)
				try {
					conduitPage(window, this.base, config).connect();
				} catch (err) {
					console.warn('dynamo: conduit setup failed, using the relay:', err);
				}
			} else if (wanted !== 'conduit' && wanted !== 'auto') params.set('transport', wanted);
			const q = params.size ? `?${params}` : '';
			return Dynamo.register(`${this.base}sw.js${q}`, this.prefix);
		})();
	}

	/** whether a URL answers (a conduit client a server may or may not serve) */
	static reachable(url) {
		return fetch(url, { method: 'HEAD' }).then((r) => r.ok, () => false);
	}

	/** register the worker; resolves once it controls new navigations under the prefix */
	static async register(script, scope) {
		if (!('serviceWorker' in navigator)) throw new Error('dynamo needs service workers (and a secure context)');
		const reg = await navigator.serviceWorker.register(script, { scope, updateViaCache: 'none' });
		const sw = reg.installing || reg.waiting || reg.active;
		if (sw && sw.state !== 'activated')
			await new Promise((resolve) => {
				const done = () => sw.state === 'activated' && resolve();
				sw.addEventListener('statechange', done);
				done();
			});
		return reg;
	}

	/** the proxied URL of a real one */
	encode(url) {
		return this.codec.encode(url);
	}

	/** the real URL of a proxied one (or null) */
	decode(url) {
		return this.codec.decode(url);
	}

	/** what an address bar's text means: a URL, or a search */
	resolve(input) {
		const s = String(input).trim();
		if (/^https?:\/\//i.test(s)) return s;
		if (/^[\w-]+(\.[\w-]+)+(:\d+)?(\/\S*)?$/.test(s) || /^localhost(:\d+)?(\/|$)/.test(s)) return `https://${s}`;
		return this.searchUrl.replace('%s', encodeURIComponent(s));
	}

	/** drive an iframe */
	frame(iframe) {
		const dy = this;
		const listeners = new Set();
		const f = {
			element: iframe,
			go(input) {
				iframe.src = dy.encode(dy.resolve(input));
			},
			get url() {
				try {
					return dy.decode(iframe.contentWindow.location.href);
				} catch {
					return null;
				}
			},
			back: () => iframe.contentWindow?.history.back(),
			forward: () => iframe.contentWindow?.history.forward(),
			reload: () => iframe.contentWindow?.location.reload(),
			/** called with the real URL whenever the frame navigates */
			onnavigate(fn) {
				listeners.add(fn);
				return () => listeners.delete(fn);
			},
		};
		iframe.addEventListener('load', () => {
			const u = f.url;
			if (u) for (const fn of listeners) fn(u);
		});
		window.addEventListener('message', (e) => {
			if (e.source === iframe.contentWindow && e.data?.dynamo === 'url') for (const fn of listeners) fn(e.data.url);
		});
		// a proxied page that navigates its "top" sends the host here: keep it
		// in the frame, a POST form with its body
		if (window.navigation) {
			window.navigation.addEventListener('navigate', (e) => {
				// with several tabs, only the visible frame takes it
				if (!iframe.isConnected || iframe.hidden) return;
				const dest = e.destination.url;
				if (dest.startsWith(dy.codec.full) && e.cancelable && !e.hashChange) {
					e.preventDefault();
					const doc = e.formData ? iframe.contentDocument : null;
					if (doc) postForm(doc, dy.codec.decode(dest) ?? dest, e.formData, e.sourceElement?.enctype);
					else iframe.src = dest;
				}
			});
		}
		return f;
	}
}

if (typeof window !== 'undefined') window.Dynamo = Dynamo;
