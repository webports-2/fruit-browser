// The glue between the codec and the rewriters, shared by the service worker
// and the page runtime: what a navigation URL becomes, and back.
import { HtmlRewriter, rewriteHtml, SANDBOX_MARK } from './html.js';
import { rewriteJs, unrewriteJs } from './js.js';

// browsers drop tabs and newlines anywhere in a URL, and leading/trailing
// C0 controls and spaces
const STRIP = /[\t\n\r]/g;
const TRIM = /^[\u0000- ]+|[\u0000- ]+$/g;
const SCHEME = /^([a-zA-Z][a-zA-Z0-9+.-]*):/;
const FRAMEISH = new Set(['iframe', 'frame', 'object', 'embed']);
// a document decoded byte for byte: U+F780-U+F7FF stand for its non-ASCII bytes
const BYTES = /[\uf780-\uf7ff]/;
const BYTE_RUNS = /[\uf780-\uf7ff]+/g;
// percent-decoding as the URL standard does it: a stray % stays
const percentDecode = (s) => s.replace(/(?:%[0-9a-fA-F]{2})+/g, safeDecode);
// a path segment that climbs: "..", with either dot possibly written %2e
const DOTDOT = /^(?:\.|%2e){2}$/i;
const safeDecode = (s) => {
	try {
		return decodeURIComponent(s);
	} catch {
		return s;
	}
};

/**
 * @param {ReturnType<import('./url.js').createCodec>} codec
 * @param {{ inject?: (url: string, extra?: object) => string, full?: boolean }} [opts]
 *   full: documents get every URL rewritten (subresources too), not only navigations
 */
export function createRewriter(codec, opts = {}) {
	const { prefix, origin, host } = codec;
	const protoRel = `//${host}${prefix}`;
	// an absolute URL on the proxy's own origin (not merely starting like it)
	const ours = (u) => u.startsWith(origin) && /^(?:$|[/\\?#])/.test(u.slice(origin.length, origin.length + 1));

	/** does this relative URL climb above the root of `base`? */
	function climbs(v, base) {
		let depth;
		try {
			depth = new URL(base).pathname.split('/').length - 2;
		} catch {
			return false;
		}
		const segments = v.split(/[?#]/, 1)[0].split(/[/\\]/);
		for (let i = 0; i < segments.length; i++) {
			if (DOTDOT.test(segments[i])) {
				if (--depth < 0) return true;
			} else if (i < segments.length - 1 && !/^(?:\.|%2e)$/i.test(segments[i])) depth++;
		}
		return false;
	}
	// a module specifier naming an absolute URL: the proxy form of it
	const spec = (u) => {
		if (ours(u)) return null;
		try {
			return codec.encode(new URL(u));
		} catch {
			return null;
		}
	};
	const js = (code) => rewriteJs(code, spec);

	/**
	 * a navigation URL as written in a document whose real base is `base`:
	 * its proxy form, or null when it can stay as it is
	 */
	function nav(value, base, kind) {
		const v = String(value).replace(TRIM, '').replace(STRIP, '');
		if (BYTES.test(v) && !/^(?:javascript|data):/i.test(v)) return navBytes(v, base, kind);
		// a frame's address: whoever answers its navigation has to know it is a
		// child's, not the page's own (opts.frame)
		if (opts.frame && (kind === 'iframe' || kind === 'frame') && /^https?:/.test(base)) {
			try {
				opts.frame(new URL(v, base).href);
			} catch {}
		}
		const m = SCHEME.exec(v);
		if (m) {
			const scheme = m[1].toLowerCase();
			if (scheme === 'javascript') {
				// (the browser percent-decodes the URL before running it)
				const code = percentDecode(v.slice(m[0].length));
				if (kind && FRAMEISH.has(kind)) {
					// a frame's javascript: URL makes a document of its result:
					// run it through the runtime so that document is rewritten too
					// (and # would end it)
					const json = JSON.stringify(js(code)).replace(/%/g, '%25').replace(/#/g, '%23');
					return `javascript:$dy$jsr(eval(${json}))`;
				}
				const r = js(code);
				return r === code ? null : `javascript:${r.replace(/%(?=[0-9a-fA-F]{2})/g, '%25')}`;
			}
			if (scheme === 'data' && kind && FRAMEISH.has(kind) && /^data:\s*text\/html/i.test(v)) {
				// a data: document, served (and rewritten) by the worker
				return `${codec.full}!/data?u=${encodeURIComponent(v)}`;
			}
			if (scheme !== 'http' && scheme !== 'https') return null;
			if (ours(v)) return null; // already ours
			try {
				return codec.encode(new URL(v, base));
			} catch {
				return null;
			}
		}
		const c0 = v.charCodeAt(0);
		const c1 = v.charCodeAt(1);
		if (c0 === 47 || c0 === 92) {
			if (v.startsWith(prefix) || v.startsWith(protoRel)) return null;
			let u;
			try {
				u = new URL(v, base);
			} catch {
				return null;
			}
			if (u.protocol !== 'http:' && u.protocol !== 'https:') return null;
			const p = codec.path(u);
			return c1 === 47 || c1 === 92 ? protoRel + p.slice(prefix.length) : p;
		}
		// relative: resolves under the proxy by itself, unless its ".." would eat
		// the origin segment (a real server stops at the root)
		if ((v.indexOf('..') !== -1 || v.indexOf('%2') !== -1) && /^https?:/.test(base) && climbs(v, base))
			return codec.path(new URL(v, base));
		return null;
	}

	// The URL parser would percent-encode the byte stand-ins as characters; the
	// browser has to get the bytes back, to read them in the document's own
	// charset. So they cross the parser as ASCII. (Not in the host, which has to
	// be read here.)
	function navBytes(v, base, kind) {
		const [, authority = '', rest] = /^((?:[a-z][a-z0-9+.-]*:)?[/\\]{2}[^/\\?#]*)?([\s\S]*)$/i.exec(v);
		const host = authority.replace(BYTE_RUNS, (run) => new TextDecoder().decode(Uint8Array.from(run, (c) => c.charCodeAt(0) & 0xff)));
		const r = nav(host + rest.replace(BYTE_RUNS, (run) => Array.from(run, (c) => `~dy${c.charCodeAt(0).toString(16)}~`).join('')), base, kind);
		return r === null ? null : r.replace(/~dy(f7[89a-f][0-9a-f])~/g, (m, hex) => String.fromCharCode(parseInt(hex, 16)));
	}

	/** a navigation attribute's value as the page wrote it, from its proxy form */
	function unnav(value, docOrigin) {
		if (typeof value !== 'string') return value;
		if (value.startsWith('javascript:$dy$jsr(eval(')) {
			try {
				return `javascript:${unrewriteJs(JSON.parse(safeDecode(value.slice(24, -2))))}`;
			} catch {}
		}
		if (value.startsWith('javascript:')) return `javascript:${unrewriteJs(value.slice(11))}`;
		if (value.startsWith(`${codec.full}!/data?u=`)) return safeDecode(value.slice(codec.full.length + 9));
		if (value.startsWith(codec.full)) return codec.decode(value) ?? value;
		if (value.startsWith(protoRel)) {
			const r = codec.decode(value.slice(2 + host.length));
			return r ? r.replace(/^https?:/, '') : value;
		}
		if (value.startsWith(prefix)) {
			const r = codec.decode(value);
			if (!r) return value;
			if (docOrigin && r.startsWith(docOrigin)) {
				const rest = r.slice(docOrigin.length);
				if (rest.charCodeAt(0) === 47) return rest;
			}
			return r;
		}
		return value;
	}

	/** real URL of an absolute URL string (proxied or not) */
	function real(url) {
		return codec.decode(url) ?? url;
	}

	function htmlContext(url, extra) {
		const ctx = {
			url,
			nav,
			js,
			full: extra?.full ?? !!opts.full,
			xml: !!extra?.xml,
			// a srcdoc document is never controlled by the worker: full mode
			srcdoc: (html, base) =>
				rewriteHtml(html, {
					url: base,
					nav,
					js,
					full: true,
					srcdoc: ctx.srcdoc,
					// (its referrer: the creator, cut to its origin as the default policy does for about:srcdoc)
					inject: opts.inject
						? opts.inject('about:srcdoc', { base, r: /^https?:/.test(url) ? `${new URL(url).origin}/` : '', ...extra, full: undefined, inject: undefined })
						: '',
				}),
			inject: extra?.inject ?? (opts.inject ? opts.inject(url, extra) : ''),
		};
		return ctx;
	}

	return {
		codec,
		nav,
		unnav,
		real,
		js,
		unjs: unrewriteJs,
		/** streaming rewriter for a document at `url` */
		document(url, extra) {
			return new HtmlRewriter(htmlContext(url, extra));
		},
		/** one-shot rewrite of a fragment (no injection); full: every URL */
		fragment(html, base, full) {
			return rewriteHtml(html, { ...htmlContext(base, { inject: '', full }), inject: '' });
		},
		/** a URL a document no worker controls asks for */
		sub(value, base) {
			return nav(value, base, 'sub');
		},
		SANDBOX_MARK,
	};
}
