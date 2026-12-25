// The DOM: URL reflection, navigation attributes, markup sinks, script text,
// documents and frames.
import { refresh, SANDBOX_MARK, srcset, css, dataScript } from '../shared/html.js';
import { CSS_URL_PROPS, KEY, accessor, construct, method, domException } from './core.js';

// navigation attributes (written in proxy form, read back as written)
const NAV = {
	a: ['href', 'xlink:href'],
	area: ['href'],
	base: ['href'],
	form: ['action'],
	button: ['formaction'],
	input: ['formaction'],
	iframe: ['src'],
	frame: ['src'],
	object: ['data'],
	embed: ['src'],
};
const FRAMES = new Set(['iframe', 'frame', 'object', 'embed']);
// subresource attributes, rewritten only where no service worker sees requests
const SUB = {
	img: ['src', 'srcset'],
	source: ['src', 'srcset'],
	script: ['src'],
	video: ['src', 'poster'],
	audio: ['src'],
	track: ['src'],
	input: ['src'],
	link: ['href', 'imagesrcset'],
	image: ['href', 'xlink:href'],
	use: ['href', 'xlink:href'],
	feImage: ['href', 'xlink:href'],
	body: ['background'],
	table: ['background'],
	thead: ['background'],
	tbody: ['background'],
	tfoot: ['background'],
	tr: ['background'],
	td: ['background'],
	th: ['background'],
};
// SVG presentation attributes that may name a url()
const PAINT = new Set(['fill', 'stroke', 'filter', 'clip-path', 'mask', 'marker', 'marker-start', 'marker-mid', 'marker-end', 'cursor']);
const SVG_NS = 'http://www.w3.org/2000/svg';

export function installDom(env) {
	const { win, h, rw, codec } = env;
	if (!env.isWindow) return;
	const E = win.Element.prototype;
	const N = win.Node.prototype;
	const D = win.Document.prototype;
	const nGetAttr = E.getAttribute;
	const nSetAttr = E.setAttribute;
	const origin = () => env.origin();
	const esc = (s) => s.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&');
	const formsRe = new RegExp(
		`(?:${esc(codec.full)}|//${esc(codec.host + codec.prefix)}|${esc(codec.prefix)})([^/?#\\s"'<>]+)`,
		'g',
	);
	const injectRe = /<script src="[^"]*\/client\.js(?:\?v=\w+)?" data-dy="[^"]*"><\/script>/g;

	/** markup as the page wrote it, from what the rewriters made of it */
	const unHtml = (s) => {
		if (typeof s !== 'string') return s;
		if (s.indexOf(codec.prefix) !== -1) {
			s = s.replace(injectRe, '').replace(formsRe, (m, t, off) => {
				const o = codec.untoken(t);
				if (o === null) return m;
				if (m.startsWith(codec.full)) return o;
				if (m.startsWith('//')) return o.replace(/^https?:/, '');
				return o === origin() ? '' : o;
			});
		}
		if (s.indexOf(SANDBOX_MARK) !== -1) s = s.split(SANDBOX_MARK).join('');
		if (env.blobOutAll) s = env.blobOutAll(s);
		return rw.unjs(s);
	};
	env.unHtml = unHtml;

	// the proxy form of a navigation URL set on element `el`
	const navValue = (el, value) => {
		const v = env.blobIn(String(value));
		const tag = el.localName;
		if (FRAMES.has(tag)) {
			const t = v.trim();
			if (/^data:/i.test(t)) return `${codec.full}!/data?u=${encodeURIComponent(t)}`;
			if (/^blob:/i.test(t)) return blobDocument(t);
		}
		return rw.nav(v, env.baseHref(), tag) ?? v;
	};
	// a blob: document would load with no runtime and no worker: read it,
	// rewrite it whole, and load that instead
	const blobs = new Map();
	const blobDocument = (url) => {
		const known = blobs.get(url);
		if (known) return known;
		try {
			const { type, text } = env.get(env.blobIn(url));
			if (!/html|xml/i.test(type)) return url;
			const r = rw.document(url, { inject: injectTag({ u: 'about:blank', base: env.baseHref(), r: env.href() }), full: true });
			const html = r.write(text) + r.end();
			const out = env.blobIn(win.URL.createObjectURL(new win.Blob([html], { type })));
			blobs.set(url, out);
			return out;
		} catch {
			return url;
		}
	};
	const injectTag = (extra) => {
		const cfg = JSON.stringify({ ...env.cfg, c: undefined, ...extra });
		return `<script src="${env.cfg.s ?? `${env.nativeOrigin}${env.base}client.js`}" data-dy="${cfg.replace(/&/g, '&amp;').replace(/"/g, '&quot;')}"></script>`;
	};
	env.injectTag = injectTag;
	// the document a frame's javascript: URL evaluates to
	Object.defineProperty(win, '$dy$jsr', {
		value: (v) => {
			if (typeof v !== 'string') return v;
			const r = rw.document('about:blank', { inject: injectTag({ u: 'about:blank', base: env.baseHref() }), full: true });
			return r.write(v) + r.end();
		},
		configurable: false,
		enumerable: false,
	});
	const fragment = (html) => rw.fragment(env.blobInAll(String(html)), env.baseHref(), true);
	// a srcdoc document: rewritten whole (no worker controls it), with the
	// runtime, its base and referrer the creator's
	const srcdocMarkup = (html) => {
		const r = rw.document('about:srcdoc', {
			inject: injectTag({ u: 'about:srcdoc', base: env.baseHref(), r: env.origin() === 'null' ? '' : `${env.origin()}/`, t: 0 }),
			full: true,
		});
		return r.write(String(html)) + r.end();
	};

	// A subresource URL leaves for the browser in proxy form, whoever answers
	// it: a request that names its real host reaches the browser's own
	// filters (content blockers, tracking protection, the network panel)
	// before the worker. Where the worker controls the document a relative URL
	// resolves under the proxy by itself and stays as written; elsewhere the
	// document's base is not ours and every URL is made absolute.
	const subUrl = (u) => (env.controlled ? (rw.nav(u, env.baseHref(), 'sub') ?? String(u)) : env.sub(u));
	const unSub = (u) => rw.unnav(u, origin());
	// (blob: URLs too, whose real origin the page never sees: blob.js)
	const subCss = (v) => (typeof v === 'string' ? css(env.blobInAll(v), subUrl) : v);
	const unCss = (v) => (typeof v === 'string' ? env.blobOutAll(v.indexOf(codec.prefix) !== -1 ? css(v, unSub) : v) : v);
	env.subCss = subCss;

	/** an attribute's value on the way in */
	const attrIn = (el, name, value) => {
		const tag = el.localName;
		const n = name.toLowerCase();
		if (typeof value === 'string' && value.indexOf('blob:') !== -1) {
			value = n === 'srcset' || n === 'style' ? env.blobInAll(value) : env.blobIn(value);
			if (tag === 'script' && n === 'src' && env.blobScript) value = env.blobScript(value);
		}
		if (n.charCodeAt(0) === 111 && n.charCodeAt(1) === 110 && n.length > 2) return rw.js(String(value));
		const nav = NAV[tag];
		if (nav && nav.includes(n)) return navValue(el, value);
		if (tag === 'iframe' || tag === 'frame') {
			if (n === 'srcdoc') return srcdocMarkup(value);
			if (n === 'sandbox' && !/(?:^|\s)allow-same-origin(?:\s|$)/i.test(String(value))) return String(value) + SANDBOX_MARK;
		}
		if (tag === 'a' && n === 'ping') return String(value).split(/\s+/).map((u) => (u ? navValue(el, u) : u)).join(' ');
		if (tag === 'meta' && n === 'content' && /^\s*refresh\s*$/i.test(nGetAttr.call(el, 'http-equiv') ?? ''))
			return refresh(String(value), (u) => rw.nav(u, env.baseHref()));
		if (tag === 'meta' && n === 'http-equiv' && /content-security-policy/i.test(String(value))) return 'x-dy-csp';
		if (tag === 'script' && n === 'integrity') return '';
		if (tag === 'script' && n === 'src') return dataScript(String(value), rw.js) ?? subUrl(value);
		if (SUB[tag]?.includes(n)) return n === 'srcset' || n === 'imagesrcset' ? srcset(String(value), subUrl) : subUrl(value);
		if (n === 'style' || (PAINT.has(n) && el.namespaceURI === SVG_NS)) return css(String(value), subUrl);
		if (tag === 'link' && n === 'integrity') return '';
		return value;
	};
	/** and on the way out */
	const attrOut = (el, name, value) => {
		if (value === null || typeof value !== 'string') return value;
		if (value.indexOf('blob:') !== -1) value = env.blobOutAll(value);
		const n = name.toLowerCase();
		if (value.indexOf('$dy$') !== -1 && n.startsWith('on')) return rw.unjs(value);
		const tag = el.localName;
		const nav = NAV[tag];
		if (nav && nav.includes(n)) {
			if (value.startsWith(`${codec.full}!/data?u=`)) return decodeURIComponent(value.slice(codec.full.length + 9));
			return rw.unnav(value, origin());
		}
		if (n === 'sandbox' || n === 'srcdoc' || n === 'ping') return unHtml(value);
		if (tag === 'meta' && n === 'content') return refresh(value, (u) => rw.unnav(u, origin()));
		if (tag === 'script' && n === 'src') return dataScript(value, rw.unjs) ?? unSub(value);
		if (SUB[tag]?.includes(n)) return n === 'srcset' || n === 'imagesrcset' ? srcset(value, unSub) : unSub(value);
		if (n === 'style' || (PAINT.has(n) && el.namespaceURI === SVG_NS)) return unCss(value);
		return value;
	};
	env.attrIn = attrIn;

	// iframe.sandbox, the property and its token list, write the attribute
	// natively, past attrIn: the frame would stay truly opaque (no worker
	// controls it, its window answers nothing). The property goes through
	// attrIn afterwards. The list can not: the browser re-serialises its tokens
	// and loses attrIn's marker, so its mutators work on the tokens the page
	// sees and write the attribute themselves.
	const IFR = win.HTMLIFrameElement?.prototype;
	const DTL = win.DOMTokenList?.prototype;
	if (IFR && DTL) {
		// token list -> its iframe. Shared with the realms of one page: code
		// takes the list from one realm's getter and calls add() from another's
		const owners = env.parent?.sandboxOwners ?? new WeakMap();
		env.sandboxOwners = owners;
		const tokens = (el) => {
			const v = nGetAttr.call(el, 'sandbox');
			return v === null ? [] : [...new Set(unHtml(v).split(/[ \t\n\f\r]+/).filter(Boolean))];
		};
		const store = (el, list) => nSetAttr.call(el, 'sandbox', attrIn(el, 'sandbox', list.join(' ')));
		const check = (t) => {
			// what no token list takes: one of the engine's own refuses it
			if (t === '' || /[ \t\n\f\r]/.test(t)) win.document.createElement('div').classList.add(t);
			return t;
		};
		accessor(
			h,
			IFR,
			'sandbox',
			function (g) {
				const list = g.call(this);
				owners.set(list, this);
				return list;
			},
			function (s, v) {
				s.call(this, v);
				const w = nGetAttr.call(this, 'sandbox');
				if (w !== null) store(this, [w]);
			},
		);
		method(h, DTL, 'add', function (n, ...a) {
			const el = owners.get(this);
			if (!el) return n.apply(this, a);
			const list = tokens(el);
			for (const t of a.map((x) => check(String(x)))) if (!list.includes(t)) list.push(t);
			store(el, list);
		});
		method(h, DTL, 'remove', function (n, ...a) {
			const el = owners.get(this);
			if (!el) return n.apply(this, a);
			const drop = a.map((x) => check(String(x)));
			store(el, tokens(el).filter((t) => !drop.includes(t)));
		});
		method(h, DTL, 'toggle', function (n, token, force) {
			const el = owners.get(this);
			if (!el) return n.call(this, token, force);
			const t = check(String(token));
			const list = tokens(el);
			const has = list.includes(t);
			if (has && force !== true) {
				store(el, list.filter((x) => x !== t));
				return false;
			}
			if (!has && force !== false) {
				list.push(t);
				store(el, list);
				return true;
			}
			return has;
		});
		method(h, DTL, 'replace', function (n, from, to) {
			const el = owners.get(this);
			if (!el) return n.call(this, from, to);
			const f = check(String(from));
			const t = check(String(to));
			const list = tokens(el);
			const i = list.indexOf(f);
			if (i === -1) return false;
			list[i] = t;
			store(el, [...new Set(list)]);
			return true;
		});
		accessor(
			h,
			DTL,
			'value',
			function (g) {
				const v = g.call(this);
				return owners.has(this) ? unHtml(v) : v;
			},
			function (s, v) {
				const el = owners.get(this);
				if (el) store(el, [String(v)]);
				else s.call(this, v);
			},
		);
		method(h, DTL, 'toString', function (n) {
			const v = n.call(this);
			return owners.has(this) ? unHtml(v) : v;
		});
	}

	method(h, E, 'setAttribute', function (n, name, value) {
		return n.call(this, name, attrIn(this, String(name), value));
	});
	method(h, E, 'setAttributeNS', function (n, ns, name, value) {
		const local = String(name).replace(/^.*:/, '');
		return n.call(this, ns, name, attrIn(this, local, value));
	});
	method(h, E, 'getAttribute', function (n, name) {
		return attrOut(this, String(name), n.call(this, name));
	});
	method(h, E, 'getAttributeNS', function (n, ns, name) {
		return attrOut(this, String(name), n.call(this, ns, name));
	});
	const A = win.Attr.prototype;
	const nOwner = Object.getOwnPropertyDescriptor(A, 'ownerElement').get;
	// an attribute node's text as the page wrote it / as the element takes it
	// (nodeValue and textContent are Node's, so those hooks below ask here too)
	const attrRead = (attr, v) => {
		const el = nOwner.call(attr);
		return el && typeof v === 'string' ? attrOut(el, attr.localName, v) : v;
	};
	const attrWrite = (attr, v) => {
		const el = nOwner.call(attr);
		return el ? attrIn(el, attr.localName, v) : v;
	};
	// (a policy of the page's would govern the proxy's own URLs: `upgrade-insecure-requests` turns an http deployment's into https)
	accessor(
		h,
		win.HTMLMetaElement.prototype,
		'httpEquiv',
		null,
		function (s, v) {
			s.call(this, attrIn(this, 'http-equiv', String(v)));
		},
	);
	accessor(
		h,
		A,
		'value',
		function (g) {
			return attrRead(this, g.call(this));
		},
		function (s, v) {
			s.call(this, attrWrite(this, v));
		},
	);
	for (const m of ['setAttributeNode', 'setAttributeNodeNS']) {
		method(h, E, m, function (n, attr) {
			try {
				const v = Object.getOwnPropertyDescriptor(A, 'value').get.call(attr);
				const r = attrIn(this, attr.localName, v);
				if (r !== v) Object.getOwnPropertyDescriptor(A, 'value').set.call(attr, r);
			} catch {}
			return n.call(this, attr);
		});
	}

	// --- URL-reflecting properties -------------------------------------------
	const unwrap = env.unwrap;
	const getters = [
		['HTMLImageElement', ['src', 'currentSrc']],
		['HTMLScriptElement', ['src']],
		['HTMLLinkElement', ['href']],
		['HTMLSourceElement', ['src']],
		['HTMLTrackElement', ['src']],
		['HTMLMediaElement', ['src', 'currentSrc']],
		['HTMLVideoElement', ['poster']],
		['HTMLInputElement', ['src']],
		['HTMLQuoteElement', ['cite']],
		['HTMLModElement', ['cite']],
		['StyleSheet', ['href']],
		['SVGImageElement', []],
	];
	for (const [iface, props] of getters) {
		const P = win[iface]?.prototype;
		if (!P) continue;
		for (const p of props)
			accessor(h, P, p, function (g) {
				return env.blobOut(unwrap(g.call(this)));
			});
	}
	// String(anchor) is its href
	for (const iface of ['HTMLAnchorElement', 'HTMLAreaElement']) {
		const P = win[iface]?.prototype;
		if (P && Object.getOwnPropertyDescriptor(P, 'toString'))
			method(h, P, 'toString', function (n) {
				n.call(this); // (throws for what is not a link, as natively)
				return this.href;
			});
	}
	// <svg:a href>, <svg:image href>: the URL behind an SVGAnimatedString
	const SAS = win.SVGAnimatedString?.prototype;
	if (SAS) {
		// whose href each string is: setting it loads that element's URL
		const hrefOf = new WeakMap();
		for (const iface of ['SVGAElement', 'SVGImageElement', 'SVGUseElement', 'SVGFEImageElement', 'SVGScriptElement', 'SVGGradientElement', 'SVGPatternElement', 'SVGTextPathElement', 'SVGMPathElement', 'SVGFilterElement']) {
			const P = win[iface]?.prototype;
			if (P)
				accessor(h, P, 'href', function (g) {
					const v = g.call(this);
					hrefOf.set(v, this);
					return v;
				});
		}
		// (as written: the rewriter's path form too, not only a full proxy URL)
		const read = function (g) {
			return env.blobOut(unSub(g.call(this)));
		};
		accessor(h, SAS, 'animVal', read);
		accessor(h, SAS, 'baseVal', read, function (s, v) {
			const el = hrefOf.get(this);
			s.call(this, el ? attrIn(el, 'href', String(v)) : v);
		});
	}
	const navProps = [
		['HTMLAnchorElement', 'href'],
		['HTMLAreaElement', 'href'],
		['HTMLBaseElement', 'href'],
		['HTMLFormElement', 'action'],
		['HTMLIFrameElement', 'src'],
		['HTMLFrameElement', 'src'],
		['HTMLEmbedElement', 'src'],
		['HTMLObjectElement', 'data'],
		['HTMLInputElement', 'formAction'],
		['HTMLButtonElement', 'formAction'],
	];
	for (const [iface, p] of navProps) {
		const P = win[iface]?.prototype;
		if (!P) continue;
		accessor(
			h,
			P,
			p,
			function (g) {
				const v = g.call(this);
				if (v.startsWith(`${codec.full}!/data?u=`)) return decodeURIComponent(v.slice(codec.full.length + 9));
				return env.blobOut(unwrap(v));
			},
			function (s, v) {
				s.call(this, navValue(this, v));
			},
		);
	}
	{
		for (const [iface, props] of [
			['HTMLImageElement', ['src', 'srcset']],
			['HTMLSourceElement', ['src', 'srcset']],
			['HTMLScriptElement', ['src']],
			['HTMLLinkElement', ['href', 'imageSrcset']],
			['HTMLMediaElement', ['src']],
			['HTMLVideoElement', ['poster']],
			['HTMLTrackElement', ['src']],
			['HTMLInputElement', ['src']],
		]) {
			const P = win[iface]?.prototype;
			if (!P) continue;
			for (const p of props)
				accessor(
					h,
					P,
					p,
					function (g) {
						const v = g.call(this);
						return p === 'srcset' || p === 'imageSrcset' ? srcset(v, unSub) : unwrap(v);
					},
					function (s, v) {
						s.call(this, p === 'srcset' || p === 'imageSrcset' ? srcset(String(v), subUrl) : subUrl(v));
					},
				);
		}
	}

	// --- CSS from script: url() and @import leave in proxy form too ----------------
	// (what comes back out is unwrapped on the read side, misc.js)
	{
		const CSD = win.CSSStyleDeclaration?.prototype;
		if (CSD) {
			method(h, CSD, 'setProperty', function (n, p, v, ...rest) {
				return n.call(this, p, subCss(typeof v === 'string' ? v : v === null || v === undefined ? v : String(v)), ...rest);
			});
			for (const P of new Set([CSD, win.CSSStyleProperties?.prototype, win.CSS2Properties?.prototype])) {
				if (!P) continue;
				accessor(
					h,
					P,
					'cssText',
					function (g) {
						return g.call(this);
					},
					function (s, v) {
						s.call(this, subCss(String(v)));
					},
				);
				for (const p of CSS_URL_PROPS)
					accessor(
						h,
						P,
						p,
						function (g) {
							return g.call(this);
						},
						function (s, v) {
							s.call(this, typeof v === 'string' ? subCss(v) : v);
						},
					);
			}
		}
		const SS = win.CSSStyleSheet?.prototype;
		if (SS) {
			method(h, SS, 'insertRule', function (n, rule, ...rest) {
				return n.call(this, subCss(String(rule)), ...rest);
			});
			for (const m of ['replace', 'replaceSync'])
				method(h, SS, m, function (n, text) {
					return n.call(this, subCss(String(text)));
				});
			if (SS.addRule)
				method(h, SS, 'addRule', function (n, sel, style, ...rest) {
					return n.call(this, sel, subCss(String(style)), ...rest);
				});
		}
		// Web Animations: keyframes are style values too
		const values = (v) => (typeof v === 'string' ? (v.indexOf('url(') === -1 ? v : subCss(v)) : Array.isArray(v) ? v.map(values) : v);
		const namesUrl = (f) => f !== null && typeof f === 'object' && Object.values(f).some((v) => (Array.isArray(v) ? v.join() : String(v)).indexOf('url(') !== -1);
		const frame = (f) => (namesUrl(f) ? Object.fromEntries(Object.entries(f).map(([k, v]) => [k, values(v)])) : f);
		const keyframes = (k) => {
			if (k === null || typeof k !== 'object') return k;
			// a list of frames (any iterable), or one object of value lists
			if (typeof k[Symbol.iterator] !== 'function') return frame(k);
			return Array.from(k, frame);
		};
		method(h, E, 'animate', function (n, frames, ...rest) {
			return n.call(this, keyframes(frames), ...rest);
		});
		if (win.KeyframeEffect) {
			method(h, win.KeyframeEffect.prototype, 'setKeyframes', function (n, frames) {
				return n.call(this, keyframes(frames));
			});
			const NKE = win.KeyframeEffect;
			construct(h, win, 'KeyframeEffect', (args, nt) => Reflect.construct(NKE, args.length > 1 ? [args[0], keyframes(args[1]), ...args.slice(2)] : args, nt));
		}
		// Typed OM: el.attributeStyleMap.set('background-image', 'url(...)')
		const SPM = win.StylePropertyMap?.prototype;
		if (SPM)
			for (const m of ['set', 'append'])
				method(h, SPM, m, function (n, prop, ...values) {
					return n.call(this, prop, ...values.map((v) => (typeof v === 'string' ? subCss(v) : v)));
				});
		const GR = win.CSSGroupingRule?.prototype;
		if (GR)
			method(h, GR, 'insertRule', function (n, rule, ...rest) {
				return n.call(this, subCss(String(rule)), ...rest);
			});
		const CR = win.CSSRule?.prototype;
		if (CR)
			accessor(h, CR, 'cssText', function (g) {
				return env.unwrapAll(g.call(this));
			});
		const IR = win.CSSImportRule?.prototype;
		if (IR)
			accessor(h, IR, 'href', function (g) {
				return unwrap(g.call(this));
			});
	}

	// a.hostname, a.pathname, ... of the real URL
	for (const iface of ['HTMLAnchorElement', 'HTMLAreaElement']) {
		const P = win[iface]?.prototype;
		if (!P) continue;
		const hrefD = Object.getOwnPropertyDescriptor(P, 'href');
		const realUrl = (el) => {
			try {
				return new URL(hrefD.get.call(el));
			} catch {
				return null;
			}
		};
		for (const part of ['origin', 'protocol', 'username', 'password', 'host', 'hostname', 'port', 'pathname', 'search', 'hash']) {
			accessor(
				h,
				P,
				part,
				function (g) {
					const u = realUrl(this);
					if (u === null) return g.call(this);
					return u[part];
				},
				function (s, v) {
					const u = realUrl(this);
					if (u === null) return s.call(this, v);
					u[part] = v;
					hrefD.set.call(this, u.href);
				},
			);
		}
	}

	// --- documents ---------------------------------------------------------------
	accessor(h, D, 'URL', function (g) {
		return docUrl(this, g.call(this));
	});
	accessor(h, D, 'documentURI', function (g) {
		return docUrl(this, g.call(this));
	});
	function docUrl(doc, v) {
		if (doc === win.document) return env.href();
		return unwrap(v);
	}
	accessor(h, N, 'baseURI', function (g) {
		const v = g.call(this);
		if (v.startsWith('about:') && this.ownerDocument === win.document) return env.baseHref();
		return unwrap(v);
	});
	accessor(h, D, 'referrer', function (g) {
		const referrer = env.cfg.r;
		if (this === win.document && referrer !== undefined) return referrer;
		return unwrap(g.call(this));
	});
	let domain = null;
	env.onreboot = () => {
		domain = null;
	};
	accessor(
		h,
		D,
		'domain',
		function (g) {
			if (this !== win.document) return g.call(this);
			if (domain !== null) return domain;
			try {
				return new URL(env.href()).hostname;
			} catch {
				return '';
			}
		},
		function (s, v) {
			if (this !== win.document) return s.call(this, v);
			const host = new URL(env.href()).hostname;
			const d = String(v).toLowerCase();
			if (d !== host && !host.endsWith(`.${d}`)) {
				if (env.gecko) s.call(this, 'cross.invalid'); // (Gecko's refusal names neither host)
				throw new win.DOMException(`Failed to set the 'domain' property on 'Document': '${v}' is not a suffix of '${host}'.`, 'SecurityError');
			}
			domain = d;
		},
	);

	// --- markup sinks ----------------------------------------------------------------
	const isScript = (el) => el && el.localName === 'script';
	const isStyle = (el) => el && el.localName === 'style';
	for (const P of [E, win.ShadowRoot?.prototype]) {
		if (!P) continue;
		accessor(
			h,
			P,
			'innerHTML',
			function (g) {
				const v = g.call(this);
				return isScript(this) ? rw.unjs(v) : isStyle(this) ? unCss(v) : unHtml(v);
			},
			function (s, v) {
				if (isScript(this)) return s.call(this, rw.js(String(v)));
				if (isStyle(this)) return s.call(this, subCss(String(v)));
				s.call(this, this.localName === 'template' || !(this instanceof win.HTMLElement || this instanceof win.ShadowRoot) ? fragment(v) : fragment(v));
				adoptFrames(this);
			},
		);
		if (P.setHTMLUnsafe)
			method(h, P, 'setHTMLUnsafe', function (n, html, ...rest) {
				return n.call(this, fragment(html), ...rest);
			});
	}
	accessor(
		h,
		E,
		'outerHTML',
		function (g) {
			return unHtml(g.call(this));
		},
		function (s, v) {
			s.call(this, fragment(v));
		},
	);
	method(h, E, 'insertAdjacentHTML', function (n, pos, html) {
		const r = n.call(this, pos, fragment(html));
		adoptFrames(this.parentNode || this);
		return r;
	});
	if (win.Range)
		method(h, win.Range.prototype, 'createContextualFragment', function (n, html) {
			return n.call(this, fragment(html));
		});
	if (win.DOMParser)
		method(h, win.DOMParser.prototype, 'parseFromString', function (n, str, type) {
			return n.call(this, /html/i.test(String(type)) ? fragment(str) : str, type);
		});
	if (D.parseHTMLUnsafe)
		method(h, win.Document, 'parseHTMLUnsafe', function (n, html, ...rest) {
			return n.call(this, fragment(html), ...rest);
		});

	// document.write: one streaming rewriter per document, so markup split
	// over several calls is still seen whole
	const writers = new WeakMap();
	const writer = (doc) => {
		let w = writers.get(doc);
		if (!w) {
			w = rw.document(env.baseHref(), { inject: '', full: true });
			writers.set(doc, w);
		}
		return w;
	};
	for (const m of ['write', 'writeln']) {
		method(h, D, m, function (n, ...parts) {
			let s = env.blobInAll(parts.join(''));
			if (m === 'writeln') s += '\n';
			const out = writer(this).write(s);
			const r = n.call(this, out);
			adoptFrames(this);
			return r;
		});
	}
	method(h, D, 'open', function (n, ...a) {
		writers.delete(this);
		return n.apply(this, a);
	});
	method(h, D, 'close', function (n, ...a) {
		const w = writers.get(this);
		if (w) {
			const rest = w.end();
			writers.delete(this);
			if (rest) Document.prototype.write.call(this, rest);
		}
		return n.apply(this, a);
	});
	const Document = win.Document;

	// iframe.srcdoc
	if (win.HTMLIFrameElement) {
		const IF = win.HTMLIFrameElement.prototype;
		accessor(
			h,
			IF,
			'srcdoc',
			function (g) {
				return unHtml(g.call(this));
			},
			function (s, v) {
				s.call(this, srcdocMarkup(v));
			},
		);
	}

	// integrity: rewritten scripts would never match it; keep what was set
	const integrity = new WeakMap();
	for (const iface of ['HTMLScriptElement', 'HTMLLinkElement']) {
		const P = win[iface]?.prototype;
		if (P)
			accessor(
				h,
				P,
				'integrity',
				function (g) {
					return integrity.get(this) ?? g.call(this);
				},
				function (s, v) {
					if (iface === 'HTMLLinkElement' && !/(?:^|\s)(?:modulepreload|preload)(?:\s|$)/i.test(nGetAttr.call(this, 'rel') ?? '')) return s.call(this, v);
					integrity.set(this, String(v));
				},
			);
	}

	// script text
	const S = win.HTMLScriptElement.prototype;
	accessor(
		h,
		S,
		'text',
		function (g) {
			return rw.unjs(g.call(this));
		},
		function (s, v) {
			s.call(this, rw.js(String(v)));
		},
	);
	accessor(
		h,
		N,
		'textContent',
		function (g) {
			const v = g.call(this);
			if (this.nodeType === 2) return attrRead(this, v);
			if (isStyle(this)) return unCss(v);
			return typeof v === 'string' && v.indexOf('$dy$') !== -1 ? rw.unjs(v) : v;
		},
		function (s, v) {
			if (this.nodeType === 2) return s.call(this, attrWrite(this, v));
			if (isStyle(this) && v !== null) return s.call(this, subCss(String(v)));
			s.call(this, isScript(this) && v !== null ? rw.js(String(v)) : v);
		},
	);
	// Chrome gives scripts their own textContent/innerText (Trusted Types)
	for (const p of ['textContent', 'innerText'])
		accessor(
			h,
			S,
			p,
			function (g) {
				return rw.unjs(g.call(this));
			},
			function (s, v) {
				s.call(this, v === null ? v : rw.js(String(v)));
			},
		);
	accessor(
		h,
		win.HTMLElement.prototype,
		'innerText',
		function (g) {
			const v = g.call(this);
			return isScript(this) ? rw.unjs(v) : isStyle(this) ? unCss(v) : v;
		},
		function (s, v) {
			s.call(this, isScript(this) ? rw.js(String(v)) : isStyle(this) ? subCss(String(v)) : v);
		},
	);
	accessor(
		h,
		N,
		'nodeValue',
		function (g) {
			const v = g.call(this);
			if (this.nodeType === 2) return attrRead(this, v);
			if (isStyle(this.parentNode)) return unCss(v);
			return typeof v === 'string' && v.indexOf('$dy$') !== -1 && isScript(this.parentNode) ? rw.unjs(v) : v;
		},
		function (s, v) {
			s.call(this, this.nodeType === 2 ? attrWrite(this, v) : v === null ? v : textFor(this.parentNode, v));
		},
	);
	accessor(
		h,
		win.CharacterData.prototype,
		'data',
		function (g) {
			const v = g.call(this);
			if (isStyle(this.parentNode)) return unCss(v);
			return v.indexOf('$dy$') !== -1 && isScript(this.parentNode) ? rw.unjs(v) : v;
		},
		function (s, v) {
			s.call(this, v === null ? v : textFor(this.parentNode, v));
		},
	);
	// (a script's or style's text edited in place: the page's offsets are into what it reads)
	for (const [name, edit] of [
		['appendData', (s, [data]) => s + data],
		['insertData', (s, [at, data]) => (at >>> 0 > s.length ? null : s.slice(0, at >>> 0) + data + s.slice(at >>> 0))],
		['replaceData', (s, [at, count, data]) => (at >>> 0 > s.length ? null : s.slice(0, at >>> 0) + data + s.slice((at >>> 0) + (count >>> 0)))],
		['deleteData', (s, [at, count]) => (at >>> 0 > s.length ? null : s.slice(0, at >>> 0) + s.slice((at >>> 0) + (count >>> 0)))],
	])
		method(h, win.CharacterData.prototype, name, function (n, ...args) {
			// (too few arguments, or an offset past the end: the native's own error)
			const p = this.parentNode;
			if ((!isStyle(p) && !isScript(p)) || args.length < n.length) return n.apply(this, args);
			const raw = nDataGet.call(this);
			const next = edit(isStyle(p) ? unCss(raw) : rw.unjs(raw), args);
			if (next === null) return n.apply(this, args);
			nDataSet.call(this, textFor(p, next));
		});

	// --- insertion: text into scripts, frames into the tree ---------------------------
	const nDataSet = Object.getOwnPropertyDescriptor(win.CharacterData.prototype, 'data').set;
	const nDataGet = Object.getOwnPropertyDescriptor(win.CharacterData.prototype, 'data').get;
	/** `v` as the text of a child of `parent`: rewritten inside a script or a style */
	const textFor = (parent, v) => (isScript(parent) ? rw.js(String(v)) : isStyle(parent) ? subCss(String(v)) : v);
	const scriptText = (parent, node) => {
		if (node && node.nodeType === 3 && (isScript(parent) || isStyle(parent))) {
			const v = nDataGet.call(node);
			const r = textFor(parent, v);
			if (r !== v) nDataSet.call(node, r);
		}
	};
	const nCW = Object.getOwnPropertyDescriptor(win.HTMLIFrameElement.prototype, 'contentWindow').get;
	const nFCW = win.HTMLFrameElement && Object.getOwnPropertyDescriptor(win.HTMLFrameElement.prototype, 'contentWindow').get;
	const adoptFrame = (f) => {
		try {
			const w = f.localName === 'frame' ? nFCW?.call(f) : nCW.call(f);
			if (w) env.adopt(w);
		} catch {}
	};
	const nGetByTag = E.getElementsByTagName;
	const adoptFrames = (node) => {
		if (!node || (node.nodeType !== 1 && node.nodeType !== 11 && node.nodeType !== 9)) return;
		if (node.localName === 'iframe' || node.localName === 'frame') return adoptFrame(node);
		if (node.nodeType === 1 && node.firstElementChild === null) return;
		const list = node.nodeType === 1 ? nGetByTag.call(node, 'iframe') : node.querySelectorAll('iframe');
		for (let i = 0; i < list.length; i++) adoptFrame(list[i]);
	};
	env.adoptFrames = adoptFrames;
	const ins = (P, name, which) => {
		// (these put their arguments beside the node, not into it)
		const beside = name === 'after' || name === 'before' || name === 'replaceWith';
		return method(h, P, name, function (n, ...args) {
			const parent = beside ? this.parentNode : this;
			if (isScript(parent) || isStyle(parent))
				for (let i = 0; i < args.length; i++) {
					// (append() and the like take strings too)
					if (typeof args[i]?.nodeType === 'number') scriptText(parent, args[i]);
					else args[i] = textFor(parent, args[i]);
				}
			const r = n.apply(this, args);
			for (const i of which) {
				const a = args[i];
				if (a && typeof a === 'object') adoptFrames(a);
			}
			return r;
		});
	};
	ins(N, 'appendChild', [0]);
	ins(N, 'insertBefore', [0]);
	ins(N, 'replaceChild', [0]);
	for (const m of ['append', 'prepend', 'after', 'before', 'replaceWith', 'replaceChildren']) {
		for (const P of [E, win.DocumentFragment.prototype, win.CharacterData.prototype, D]) {
			if (Object.getOwnPropertyDescriptor(P, m)) ins(P, m, [0, 1, 2, 3]);
		}
	}
	ins(E, 'insertAdjacentElement', [1]);
	method(h, E, 'insertAdjacentText', function (n, where, text) {
		if (arguments.length < 3) return n.apply(this, [...arguments].slice(1));
		return n.call(this, where, textFor(/^(?:afterbegin|beforeend)$/i.test(where) ? this : this.parentNode, text));
	});
	if (win.Range)
		method(h, win.Range.prototype, 'insertNode', function (n, node) {
			const at = this.startContainer;
			scriptText(at.nodeType === 3 ? at.parentNode : at, node);
			return n.call(this, node);
		});

	// contentWindow / contentDocument: reach a child through the membrane
	for (const iface of ['HTMLIFrameElement', 'HTMLFrameElement', 'HTMLObjectElement']) {
		const P = win[iface]?.prototype;
		if (!P) continue;
		accessor(h, P, 'contentWindow', function (g) {
			const w = g.call(this);
			if (!w) return w;
			env.adopt(w);
			return env.view(w, env);
		});
		accessor(h, P, 'contentDocument', function (g) {
			const d = g.call(this);
			if (!d) return d;
			const w = d.defaultView;
			if (w) {
				env.adopt(w);
				const te = w[KEY];
				if (te && te.origin() !== env.origin()) return null;
			}
			return d;
		});
	}

	// --- the last line: links and forms that still point outside --------------------
	const nAction = Object.getOwnPropertyDescriptor(win.HTMLFormElement.prototype, 'action');
	const fix = (el, attr) => {
		const v = nGetAttr.call(el, attr);
		if (v === null) return;
		const r = navValue(el, v);
		if (r !== v) nSetAttr.call(el, attr, r);
	};
	const onClick = (e) => {
		let t = e.target;
		for (let i = 0; t && i < 32; i++, t = t.parentNode) {
			const n = t.localName;
			if (n === 'a' || n === 'area') {
				fix(t, 'href');
				break;
			}
		}
	};
	win.addEventListener('click', onClick, true);
	win.addEventListener('auxclick', onClick, true);
	win.addEventListener(
		'submit',
		(e) => {
			const f = e.target;
			if (f && f.localName === 'form') fix(f, 'action');
			if (e.submitter) fix(e.submitter, 'formaction');
		},
		true,
	);
	void nAction;
}
