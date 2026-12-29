// dynamo's streaming HTML rewriter.
//
// Subresource URLs are never touched (the service worker sees those requests
// as they are). What changes:
//
//   * navigation targets (a/area href, form action, formaction, iframe/frame
//     src, object data, embed src, meta refresh, a ping) that are absolute,
//     root-relative or protocol-relative get the proxy form; relative ones
//     already resolve under the proxy and are left as written
//   * inline classic/module scripts and on* handlers go through the JS
//     rewriter; srcdoc documents through this one
//   * integrity on rewritten script kinds, CSP <meta>, speculation rules
//   * in full mode, every URL the document can fetch: element attributes,
//     SVG/MathML references, style sheets, style attributes, import maps
//   * one parser-blocking <script> is injected before the first element that
//     needs it, and removes itself when it runs
//
// The rewriter works on strings decoded either as UTF-8 or byte-for-byte
// (x-user-defined), so a page's own encoding survives untouched.

const ATTR_NAV = {
	base: 'href',
	a: 'href',
	area: 'href',
	form: 'action',
	iframe: 'src',
	frame: 'src',
	object: 'data',
	embed: 'src',
};
const RAW = new Set([
	'script',
	'style',
	'textarea',
	'title',
	'xmp',
	'iframe',
	'noembed',
	'noframes',
	'noscript',
	'plaintext',
]);
// elements that may come before the injected runtime
const BEFORE_INJECT = new Set([
	'html',
	'head',
	'meta',
	'title',
	'base',
	'link',
	'style',
]);
// start tags that end foreign (SVG, MathML) content
const BREAKOUT = new Set(
	'b big blockquote body br center code dd div dl dt em embed h1 h2 h3 h4 h5 h6 head hr i img li listing menu meta nobr ol p pre ruby s small span strong strike sub sup table tt u ul var'.split(' '),
);
// foreign elements whose children are HTML again
const INTEGRATION = new Set(['foreignobject', 'desc', 'title', 'mi', 'mo', 'mn', 'ms', 'mtext']);
// SVG presentation attributes that take url()
const PAINT = new Set(['fill', 'stroke', 'filter', 'mask', 'clip-path', 'marker', 'marker-start', 'marker-mid', 'marker-end', 'cursor']);
const JS_TYPE =
	/^\s*(?:module|(?:text|application)\/(?:x-)?(?:java|ecma)script|text\/(?:jscript|livescript|javascript1\.[0-5]))\s*$/i;

// every named reference for an ASCII character (any could be part of a URL
// or a script), and the no-break space; names are case-sensitive
const NAMED = new Map(
	Object.entries({
		amp: '&', AMP: '&', lt: '<', LT: '<', gt: '>', GT: '>', quot: '"', QUOT: '"', apos: "'",
		nbsp: '\u00a0', NonBreakingSpace: '\u00a0', Tab: '\t', NewLine: '\n',
		excl: '!', num: '#', dollar: '$', percnt: '%', lpar: '(', rpar: ')', ast: '*', midast: '*',
		plus: '+', comma: ',', period: '.', sol: '/', colon: ':', semi: ';', equals: '=', quest: '?',
		commat: '@', lsqb: '[', lbrack: '[', bsol: '\\', rsqb: ']', rbrack: ']', Hat: '^',
		lowbar: '_', UnderBar: '_', grave: '`', DiacriticalGrave: '`', lbrace: '{', lcub: '{',
		verbar: '|', vert: '|', VerticalLine: '|', rbrace: '}', rcub: '}',
	}),
);
// the ones read without a ';' (in an attribute: unless '=' or a letter or digit follows)
const LEGACY = new Set(['amp', 'AMP', 'lt', 'LT', 'gt', 'GT', 'quot', 'QUOT', 'nbsp']);
// what numeric references 0x80-0x9F stand for (windows-1252)
const C1 = '\u20ac\x81\u201a\u0192\u201e\u2026\u2020\u2021\u02c6\u2030\u0160\u2039\u0152\x8d\u017d\x8f\x90\u2018\u2019\u201c\u201d\u2022\u2013\u2014\u02dc\u2122\u0161\u203a\u0153\x9d\u017e\u0178';

/** decode character references in an attribute value */
export function decodeAttr(v) {
	if (v.indexOf('&') === -1) return v;
	return v.replace(
		/&(?:#(\d+);?|#[xX]([0-9a-fA-F]+);?|([a-zA-Z][a-zA-Z0-9]*)(;?))/g,
		(m, dec, hex, name, semi, at) => {
			if (dec || hex) {
				const cp = dec ? parseInt(dec, 10) : parseInt(hex, 16);
				if (cp > 0x10ffff || cp === 0 || (cp >= 0xd800 && cp <= 0xdfff)) return '\ufffd';
				return cp >= 0x80 && cp <= 0x9f ? C1[cp - 0x80] : String.fromCodePoint(cp);
			}
			if (!semi && (!LEGACY.has(name) || v[at + m.length] === '=')) return m;
			return NAMED.get(name) ?? m;
		},
	);
}

/**
 * escape a value for a double-quoted attribute; characters outside ASCII
 * that are not byte stand-ins (U+F780-U+F7FF) become references, so the
 * output is right in any encoding. `raw` is the source the value was decoded
 * from: references in it that decodeAttr() does not know are still in `v`
 * and stay references.
 */
export function escapeAttr(v, raw) {
	let kept = null;
	if (raw !== undefined && raw.indexOf('&') !== -1)
		kept = raw
			.match(/&[a-zA-Z][a-zA-Z0-9]*(?:;|(?![=a-zA-Z0-9]))/g)
			?.filter((r) => !NAMED.has(r.slice(1, r.endsWith(';') ? -1 : r.length)));
	return v.replace(/[&"\u0080-\uf77f\uf800-\u{10ffff}]/gu, (c, at) => {
		if (c === '&') return kept?.some((r) => v.startsWith(r, at)) ? '&' : '&amp;';
		return c === '"' ? '&quot;' : `&#${c.codePointAt(0)};`;
	});
}

/**
 * the text of a <script> or <style> in SVG, MathML or XML, where it is ordinary
 * character data: references are decoded, CDATA sections taken as they are
 */
function decodeText(text) {
	const parts = text.split(/<!\[CDATA\[([\s\S]*?)(?:\]\]>|$)/);
	for (let i = 0; i < parts.length; i += 2) parts[i] = decodeAttr(parts[i]);
	return parts.join('');
}

const isAlpha = (c) => (c >= 97 && c <= 122) || (c >= 65 && c <= 90);
const isSpace = (c) =>
	c === 32 || c === 9 || c === 10 || c === 12 || c === 13;

/**
 * parse a start tag at s[lt] === '<'. Returns null when the tag is not
 * complete in s.
 */
function parseTag(s, lt) {
	const n = s.length;
	let i = lt + 1;
	const ns = i;
	while (i < n) {
		const c = s.charCodeAt(i);
		if (isSpace(c) || c === 47 || c === 62) break;
		i++;
	}
	if (i >= n) return null;
	const name = s.slice(ns, i).toLowerCase();
	const attrs = [];
	for (;;) {
		while (i < n) {
			const c = s.charCodeAt(i);
			if (isSpace(c) || c === 47) i++;
			else break;
		}
		if (i >= n) return null;
		if (s.charCodeAt(i) === 62) {
			// (a '/' that ends an unquoted value is part of the value)
			const selfClose = s.charCodeAt(i - 1) === 47 && attrs[attrs.length - 1]?.end !== i;
			return { name, attrs, end: i + 1, selfClose };
		}
		const as = i;
		i++; // the first char may be '='
		while (i < n) {
			const c = s.charCodeAt(i);
			if (isSpace(c) || c === 47 || c === 62 || c === 61) break;
			i++;
		}
		const ae = i;
		let j = i;
		while (j < n && isSpace(s.charCodeAt(j))) j++;
		if (j >= n) return null;
		let vs = -1;
		let ve = -1;
		let q = 0;
		if (s.charCodeAt(j) === 61) {
			j++;
			while (j < n && isSpace(s.charCodeAt(j))) j++;
			if (j >= n) return null;
			const c = s.charCodeAt(j);
			if (c === 34 || c === 39) {
				q = c;
				const e = s.indexOf(c === 34 ? '"' : "'", j + 1);
				if (e === -1) return null;
				vs = j + 1;
				ve = e;
				i = e + 1;
			} else {
				vs = j;
				while (j < n) {
					const d = s.charCodeAt(j);
					if (isSpace(d) || d === 62) break;
					j++;
				}
				if (j >= n) return null;
				ve = j;
				i = j;
			}
		} else i = ae;
		attrs.push({
			name: s.slice(as, ae).toLowerCase(),
			start: as,
			end: i,
			vs,
			ve,
			q,
		});
	}
}

function attrValue(s, a) {
	return a.vs < 0 ? '' : decodeAttr(s.slice(a.vs, a.ve));
}

/**
 * @typedef {object} HtmlContext
 * @property {string} url the document's real URL (its base until a <base>)
 * @property {(url: string, base: string, kind?: string) => string | null} nav
 *   the proxy form of a navigation URL as written, or null to leave it
 * @property {(code: string) => string} js the script rewriter
 * @property {boolean} [xml] an XHTML document: <x/> closes any element
 * @property {string} [inject] markup to put before the first element that needs it
 * @property {(html: string, base: string) => string} [srcdoc] rewrite a srcdoc document
 */

export class HtmlRewriter {
	/** @param {HtmlContext} ctx */
	constructor(ctx) {
		this.ctx = ctx;
		this.base = ctx.url;
		this.baseSet = false; // only the first <base href> counts
		this.ns = []; // open foreign roots and integration points: [name, foreign]
		this.foreign = false; // the tag being rewritten is SVG or MathML
		this.buf = '';
		this.raw = null; // inside this raw text element
		this.rawJs = false; // ... and it is a script to rewrite
		this.rawCss = false; // ... a style sheet
		this.rawMap = false; // ... an import map
		this.rawForeign = false; // ... in SVG or MathML
		this.injected = !ctx.inject;
		this.plain = false; // after <plaintext>
	}

	write(chunk) {
		this.buf = this.buf ? this.buf + chunk : chunk;
		return this.run(false);
	}

	end() {
		let out = this.run(true);
		// (at the end: what came before is already on its way, and may be a doctype)
		if (!this.injected) out += (this.raw === null ? '' : `</${this.raw}>`) + this.inject();
		return out;
	}

	inject() {
		if (this.injected) return '';
		this.injected = true;
		return this.ctx.inject;
	}

	run(final) {
		const s = this.buf;
		const n = s.length;
		let i = 0;
		let out = '';
		let eq = 0; // the next '=', looked up only once passed
		if (this.plain) {
			this.buf = '';
			return s;
		}
		while (i < n) {
			if (this.raw !== null) {
				const close = this.raw === 'script' ? findScriptClose(s, i) : findClose(s, i, this.raw);
				if (close === -1) {
					if (!final) {
						if (this.rawJs || this.rawCss || this.rawMap) break; // rewritten whole
						// (where a script ends depends on all that follows a '<!--')
						if (this.raw === 'script' && s.indexOf('<!--', i) !== -1) break;
						// keep a tail that could start the end tag
						const keep = Math.max(i, n - this.raw.length - 2);
						out += s.slice(i, keep);
						i = keep;
						break;
					}
					out += this.rawText(s.slice(i));
					i = n;
					break;
				}
				out += this.rawText(s.slice(i, close));
				i = close;
				this.raw = null;
				this.rawJs = false;
				this.rawCss = false;
				this.rawMap = false;
				continue;
			}
			const lt = s.indexOf('<', i);
			if (lt === -1) {
				out += s.slice(i);
				i = n;
				break;
			}
			if (lt > i) out += s.slice(i, lt);
			i = lt;
			if (lt + 1 >= n) {
				if (final) {
					out += '<';
					i = n;
				}
				break;
			}
			const c = s.charCodeAt(lt + 1);
			if (c === 33 || c === 63 || (c === 47 && !isAlpha(s.charCodeAt(lt + 2)))) {
				// <!-- comment -->, <!doctype>, <![CDATA[, <? and </? bogus comments
				let e;
				if (s.startsWith('<!--', lt)) {
					e = commentEnd(s, lt);
				} else if (s.startsWith('<![CDATA[', lt) && this.isForeign()) {
					e = s.indexOf(']]>', lt + 9);
					if (e !== -1) e += 3;
				} else {
					e = s.indexOf('>', lt + 2);
					if (e !== -1) e += 1;
				}
				if (e === -1) {
					if (final) {
						out += this.inject() + s.slice(lt);
						i = n;
					}
					break;
				}
				out += s.slice(lt, e);
				i = e;
				continue;
			}
			if (c === 47) {
				// an end tag
				let e = s.indexOf('>', lt + 2);
				if (eq !== -1 && eq < lt + 2) eq = s.indexOf('=', lt + 2);
				// (its attributes are ignored, but a quoted '>' in one does not end it)
				if (e !== -1 && eq !== -1 && eq < e) e = (parseTag(s, lt + 1)?.end ?? 0) - 1;
				if (e < 0) {
					if (final) {
						out += this.inject() + s.slice(lt);
						i = n;
					}
					break;
				}
				if (!this.injected && /^<\/(?:head|body|html)[\s>/]/i.test(s.slice(lt, e + 1)))
					out += this.inject();
				if (this.ns.length) this.leave(s.slice(lt + 2, e));
				out += s.slice(lt, e + 1);
				i = e + 1;
				continue;
			}
			if (!isAlpha(c)) {
				out += '<';
				i = lt + 1;
				continue;
			}
			const tag = parseTag(s, lt);
			if (tag === null) {
				if (final) {
					out += this.inject() + s.slice(lt);
					i = n;
				}
				break;
			}
			if (!this.injected && !BEFORE_INJECT.has(tag.name)) out += this.inject();
			this.foreign = this.enter(s, tag);
			out += this.tag(s, lt, tag);
			i = tag.end;
			// in foreign content only scripts and style sheets are taken whole, and
			// <x/> closes itself; in HTML the '/' means nothing
			if (
				RAW.has(tag.name) &&
				((!this.foreign && !this.ctx.xml) ||
					(!tag.selfClose && (tag.name === 'script' || tag.name === 'style')))
			) {
				if (tag.name === 'plaintext') {
					this.plain = true;
					out += s.slice(i);
					i = n;
					break;
				}
				this.raw = tag.name;
				this.rawJs = tag.name === 'script' && this.scriptIsJs;
				this.rawCss = tag.name === 'style' && !!this.ctx.full;
				this.rawMap = tag.name === 'script' && this.scriptIsMap && !!this.ctx.full;
				this.rawForeign = this.foreign;
			}
		}
		this.buf = i < n ? s.slice(i) : '';
		return out;
	}

	/** the text of a raw element, rewritten */
	rawText(text) {
		if (!this.rawJs && !this.rawCss && !this.rawMap) return text;
		const map = (u) => this.ctx.nav(u, this.base, 'sub');
		if (this.rawMap) return importMap(text, map);
		const fn = this.rawJs ? this.ctx.js : (v) => css(v, map);
		if (!(this.rawForeign || this.ctx.xml) || (text.indexOf('&') === -1 && text.indexOf('<![CDATA[') === -1))
			return fn(text);
		const v = decodeText(text);
		const r = fn(v);
		return r === v ? text : escapeAttr(r, text).replace(/</g, '&lt;').replace(/>/g, '&gt;');
	}

	isForeign() {
		return this.ns.length !== 0 && this.ns[this.ns.length - 1][1];
	}

	/** track SVG/MathML nesting at a start tag; is the element foreign? */
	enter(s, tag) {
		const { name, attrs } = tag;
		let foreign = this.isForeign();
		if (
			foreign &&
			(BREAKOUT.has(name) ||
				(name === 'font' && attrs.some((a) => a.name === 'color' || a.name === 'face' || a.name === 'size')))
		) {
			while (this.isForeign()) this.ns.pop();
			foreign = false;
		}
		if (name === 'svg' || name === 'math') {
			if (!tag.selfClose) this.ns.push([name, true]);
			return true;
		}
		if (
			foreign &&
			!tag.selfClose &&
			(INTEGRATION.has(name) ||
				(name === 'annotation-xml' &&
					attrs.some((a) => a.name === 'encoding' && /html/i.test(attrValue(s, a)))))
		)
			this.ns.push([name, false]);
		return foreign;
	}

	/** an end tag closes the foreign root or integration point it names */
	leave(text) {
		const name = /^[^\s/>]*/.exec(text)[0].toLowerCase();
		// (</p> and </br> end foreign content, as their start tags do)
		if (name === 'p' || name === 'br') while (this.isForeign()) this.ns.pop();
		for (let k = this.ns.length - 1; k >= 0; k--)
			if (this.ns[k][0] === name) {
				this.ns.length = k;
				break;
			}
	}

	/** a start tag, rewritten */
	tag(s, lt, tag) {
		const { name, attrs } = tag;
		const ctx = this.ctx;
		let edits = null; // [attr, newRawAttributeText]
		const set = (a, text) => {
			(edits ||= []).push([a, text]);
		};
		// the attribute with a new value
		const put = (a, value) =>
			set(a, `${s.slice(a.start, a.start + a.name.length)}="${escapeAttr(value, s.slice(a.vs, a.ve))}"`);
		const navAttr = ATTR_NAV[name];
		this.scriptIsJs = false;
		this.scriptIsMap = false;

		let scriptType = null;
		let metaEquiv = null;
		let linkRel = null;
		for (const a of attrs) {
			const an = a.name;
			if (an.charCodeAt(0) === 111 && an.charCodeAt(1) === 110 && an.length > 2) {
				// on* handler
				if (a.vs >= 0) {
					const v = attrValue(s, a);
					const r = ctx.js(v);
					if (r !== v) put(a, r);
				}
				continue;
			}
			if (an === navAttr || an === 'formaction' || (an === 'xlink:href' && name === 'a')) {
				if (a.vs >= 0) {
					const v = attrValue(s, a);
					const r = ctx.nav(v, this.base, name);
					if (r !== null && r !== v) put(a, r);
				}
				continue;
			}
			switch (an) {
				case 'ping':
					if (name === 'a' || name === 'area') {
						const v = attrValue(s, a);
						const r = v
							.split(/\s+/)
							.filter(Boolean)
							.map((u) => ctx.nav(u, this.base, 'ping') ?? u)
							.join(' ');
						if (r !== v) put(a, r);
					}
					break;
				case 'srcdoc':
					if ((name === 'iframe' || name === 'frame') && ctx.srcdoc) {
						const v = attrValue(s, a);
						put(a, ctx.srcdoc(v, this.base));
					}
					break;
				case 'sandbox':
					if (name === 'iframe' || name === 'frame') {
						const v = attrValue(s, a);
						if (!/(?:^|\s)allow-same-origin(?:\s|$)/i.test(v))
							put(a, `${v}${SANDBOX_MARK}`);
					}
					break;
				case 'type':
					if (name === 'script') scriptType ??= attrValue(s, a);
					break;
				case 'http-equiv':
					if (name === 'meta') metaEquiv ??= attrValue(s, a).trim().toLowerCase();
					break;
				case 'rel':
					if (name === 'link') linkRel ??= attrValue(s, a).toLowerCase();
					break;
			}
		}

		if (ctx.full) {
			const sub = ATTR_SUB[name];
			const map = (u) => ctx.nav(u, this.base, 'sub');
			const animates =
				this.foreign &&
				(name === 'set' || name === 'animate') &&
				attrs.some((a) => a.name === 'attributename' && /^\s*(?:xlink:)?href\s*$/i.test(attrValue(s, a)));
			for (const a of attrs) {
				const an = a.name;
				if (a.vs < 0 || an === navAttr || (an === 'xlink:href' && name === 'a')) continue;
				const href = this.foreign && (an === 'href' || an === 'xlink:href');
				const list = animates && (an === 'to' || an === 'from' || an === 'by' || an === 'values');
				const url = href || (sub && sub.includes(an));
				if (!url && !list && an !== 'style' && !(this.foreign && PAINT.has(an))) continue;
				const v = attrValue(s, a);
				let r;
				if (list) r = v.split(';').map((u) => map(u) ?? u).join(';');
				else if (!url) r = css(v, map);
				else r = an === 'srcset' || an === 'imagesrcset' ? srcset(v, map) : map(v);
				if (r !== null && r !== v) put(a, r);
			}
		}

		if (name === 'script') {
			const js = scriptType === null || scriptType === '' || JS_TYPE.test(scriptType);
			this.scriptIsJs = js;
			if (js) {
				for (const a of attrs) {
					if (a.name === 'integrity') set(a, '');
					else if (a.name === 'src' && a.vs >= 0) {
						// a data: script runs code no worker sees
						const r = dataScript(attrValue(s, a), ctx.js);
						if (r !== null) put(a, r);
					}
				}
			} else if (scriptType && /^\s*importmap\s*$/i.test(scriptType)) {
				this.scriptIsMap = true;
			} else if (scriptType && /^\s*speculationrules\s*$/i.test(scriptType)) {
				for (const a of attrs) if (a.name === 'type') set(a, 'type="text/dy-speculationrules"');
			}
		} else if (name === 'meta' && metaEquiv) {
			for (const a of attrs)
				if (a.name === 'content') {
					const v = attrValue(s, a);
					if (metaEquiv === 'refresh') {
						const r = refresh(v, (u) => ctx.nav(u, this.base, 'refresh'));
						if (r !== v) put(a, r);
					} else if (
						metaEquiv === 'content-security-policy' ||
						metaEquiv === 'content-security-policy-report-only'
					) {
						set(a, 'content=""');
					}
				}
		} else if (name === 'link' && linkRel) {
			const proxy = /(?:^|\s)(?:prefetch|prerender|dns-prefetch|preconnect)(?:\s|$)/.test(
				linkRel,
			);
			// (a stylesheet's URLs are rewritten on its way through, so its hash no longer holds)
			const integ = /(?:^|\s)(?:modulepreload|preload|stylesheet)(?:\s|$)/.test(linkRel);
			for (const a of attrs) {
				// (full mode has rewritten every <link href> already)
				if (proxy && !ctx.full && a.name === 'href' && a.vs >= 0) {
					const v = attrValue(s, a);
					const r = ctx.nav(v, this.base, 'prefetch');
					if (r !== null && r !== v) put(a, r);
				} else if (integ && a.name === 'integrity') set(a, '');
			}
		}

		// (after the tag's own attributes: <base href> resolves against the document)
		if (name === 'base' && !this.baseSet) {
			const a = attrs.find((x) => x.name === 'href');
			if (a) {
				this.baseSet = true;
				try {
					const u = new URL(attrValue(s, a).trim(), this.base);
					if (u.protocol !== 'data:' && u.protocol !== 'javascript:') this.base = u.href;
				} catch {}
			}
		}

		if (edits === null) return s.slice(lt, tag.end);
		let out = '';
		let last = lt;
		edits.sort((x, y) => x[0].start - y[0].start);
		for (const [a, text] of edits) {
			out += s.slice(last, a.start) + text;
			last = a.end;
		}
		return out + s.slice(last, tag.end);
	}
}

export const SANDBOX_MARK = '\t allow-same-origin';

// in full mode (documents no service worker controls) subresource URLs are
// rewritten too
const ATTR_SUB = {
	img: ['src', 'srcset'],
	image: ['src', 'srcset', 'href', 'xlink:href'], // <image> in HTML is <img>
	feimage: ['href', 'xlink:href'],
	source: ['src', 'srcset'],
	script: ['src'],
	video: ['src', 'poster'],
	audio: ['src'],
	track: ['src'],
	input: ['src'],
	link: ['href', 'imagesrcset'],
	use: ['href', 'xlink:href'],
	body: ['background'],
	table: ['background'],
	thead: ['background'],
	tbody: ['background'],
	tfoot: ['background'],
	tr: ['background'],
	th: ['background'],
	td: ['background'],
};

/**
 * a <script src="data:…"> runs code no worker sees: its URL with the source
 * mapped by `fn`, or null when it is no data: URL or `fn` leaves the source be
 */
export function dataScript(url, fn) {
	const m = /^\s*data:([^,]*),/i.exec(url);
	if (!m) return null;
	const base64 = /;\s*base64\s*$/i.test(m[1]);
	const hash = url.indexOf('#', m[0].length);
	let code = url.slice(m[0].length, hash === -1 ? url.length : hash).replace(/(?:%[0-9a-f]{2})+/gi, (s) => {
		try {
			return decodeURIComponent(s);
		} catch {
			return s;
		}
	});
	if (base64) {
		try {
			code = new TextDecoder().decode(Uint8Array.from(atob(code), (c) => c.charCodeAt(0)));
		} catch {
			return null;
		}
	}
	const out = fn(code);
	if (out === code) return null;
	if (!base64) return `data:${m[1]},${encodeURIComponent(out)}`;
	let bytes = '';
	for (const b of new TextEncoder().encode(out)) bytes += String.fromCharCode(b);
	return `data:${m[1]},${btoa(bytes)}`;
}

/** map the URLs of a srcset value */
export function srcset(v, map) {
	// a candidate is a run of non-space (commas at its end separate) and, unless
	// it ended in one, descriptors up to the next comma outside parentheses
	return v.replace(
		/([ \t\n\f\r,]*)([^ \t\n\f\r]*[^ \t\n\f\r,])(,+|(?:[ \t\n\f\r](?:[^,(]|\([^)]*\)?)*)?)/g,
		(m, sep, url, rest) => {
			const r = map(url);
			return r === null ? m : sep + r + rest;
		},
	);
}

/**
 * map the URLs of an import map (JSON): what its `imports` and `scopes` send
 * modules to, and the scopes' own prefixes. Text that is not an import map
 * comes back as it is.
 */
export function importMap(text, map) {
	let m;
	try {
		m = JSON.parse(text);
	} catch {
		return text;
	}
	if (m === null || typeof m !== 'object') return text;
	const url = (u) => (typeof u === 'string' ? (map(u) ?? u) : u);
	const specifiers = (o) => {
		if (o === null || typeof o !== 'object') return o;
		const r = {};
		// (keys that are URLs must match the rewritten specifiers)
		for (const [k, v] of Object.entries(o)) r[url(k)] = url(v);
		return r;
	};
	if (m.imports) m.imports = specifiers(m.imports);
	if (m.scopes && typeof m.scopes === 'object') {
		const r = {};
		for (const [k, v] of Object.entries(m.scopes)) r[url(k)] = specifiers(v);
		m.scopes = r;
	}
	// (integrity metadata is keyed by URL; the scripts it covered are rewritten, so it no longer holds)
	delete m.integrity;
	// (ASCII but for byte stand-ins: right in whatever encoding the page is)
	return JSON.stringify(m).replace(/[<\u0080-\uf77f\uf800-\uffff]/g, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`);
}

// what bounds or hides a URL: comments, strings, escapes, at-rules and the
// punctuation (names are only read where a '(' or '@' calls for it)
const CSS_TOKEN = /\/\*[\s\S]*?(?:\*\/|$)|"(?:[^"\\\n\r\f]|\\(?:\r\n|[\s\S]))*"?|'(?:[^'\\\n\r\f]|\\(?:\r\n|[\s\S]))*'?|\\[\s\S]|[@(){};]/g;
const CSS_NAME = /(?:[-\w\u0080-\uffff]|\\(?:[0-9a-fA-F]{1,6}(?:\r\n|[ \t\n\r\f])?|[^0-9a-fA-F\n\r\f]))*/y;
// the functions whose arguments are URLs, as the name before a '('
const CSS_FUNCTION = /(?:^|[^-\w\u0080-\uffff])(url|(?:-webkit-)?image-set)$/i;
const CSS_LAST_NAME = /(?:[-\w\u0080-\uffff]|\\(?:[0-9a-fA-F]{1,6}(?:\r\n|[ \t\n\r\f])?|[^0-9a-fA-F\n\r\f]))+$/;
// the rest of an unquoted url( ... )
const CSS_URL =
	/([ \t\n\r\f]*)((?:[^"'()\\ \t\n\r\f]|\\(?:[0-9a-fA-F]{1,6}(?:\r\n|[ \t\n\r\f])?|[^0-9a-fA-F\n\r\f]))*)([ \t\n\r\f]*(?:\)|$))/y;

function cssUnescape(v) {
	if (v.indexOf('\\') === -1) return v;
	return v.replace(
		/\\(?:([0-9a-fA-F]{1,6})(?:\r\n|[ \t\n\r\f])?|(\r\n|[\n\r\f])|([\s\S]))/g,
		(m, hex, newline, char) => {
			if (newline) return '';
			if (!hex) return char;
			const cp = parseInt(hex, 16);
			return cp === 0 || cp > 0x10ffff || (cp >= 0xd800 && cp <= 0xdfff) ? '\ufffd' : String.fromCodePoint(cp);
		},
	);
}

/**
 * map the URLs in CSS text: url(), @import and image-set() strings. What is
 * not rewritten stays as written; @namespace names are not URLs to fetch.
 */
export function css(text, map) {
	if (!/url\(|@import|image-set\(|\\/i.test(text)) return text;
	let out = '';
	let done = 0;
	const stack = []; // open parentheses: 'url', 'set' or ''
	let imports = false; // just after @import
	let namespace = false;
	let escaped = -1; // the last escape outside comments and strings
	const edit = (start, end, escape) => {
		const value = cssUnescape(text.slice(start, end));
		const r = map(value);
		if (r === null || r === value) return;
		out += text.slice(done, start) + r.replace(escape, (c) => (c < ' ' ? `\\${c.charCodeAt(0).toString(16)} ` : `\\${c}`));
		done = end;
	};
	CSS_TOKEN.lastIndex = 0;
	for (let m; (m = CSS_TOKEN.exec(text)); ) {
		const t = m[0];
		const c = t.charCodeAt(0);
		if (c === 47 /* comment */) continue;
		const wasImport = imports;
		imports = false;
		if (c === 34 || c === 39) {
			const top = stack[stack.length - 1];
			if (!namespace && (wasImport || top === 'url' || top === 'set')) {
				const closed = t.length > 1 && t.charCodeAt(t.length - 1) === c;
				edit(m.index + 1, m.index + t.length - (closed ? 1 : 0), c === 34 ? /["\\\n\r\f]/g : /['\\\n\r\f]/g);
			}
		} else if (c === 40 /* ( */) {
			// (url and image-set end in l or t, unless the end is an escape)
			const p = m.index;
			const last = text.charCodeAt(p - 1) | 32;
			let name = '';
			// an escape is at most "\hhhhhh " long
			if (escaped !== -1 && p - escaped <= 20)
				name = cssUnescape(CSS_LAST_NAME.exec(text.slice(Math.max(0, p - 80), p))?.[0] ?? '');
			else if (last === 108 || last === 116)
				name = CSS_FUNCTION.exec(text.slice(Math.max(0, p - 20), p))?.[1] ?? '';
			name = name.toLowerCase();
			if (name === 'url') {
				CSS_URL.lastIndex = CSS_TOKEN.lastIndex;
				const u = CSS_URL.exec(text);
				if (u) {
					const start = CSS_TOKEN.lastIndex + u[1].length;
					if (!namespace && u[2]) edit(start, start + u[2].length, /["'()\\ \x00-\x1f]/g);
					CSS_TOKEN.lastIndex = CSS_URL.lastIndex;
					continue;
				}
				stack.push('url');
			} else stack.push(name === 'image-set' || name === '-webkit-image-set' ? 'set' : '');
		} else if (c === 64 /* @ */) {
			CSS_NAME.lastIndex = CSS_TOKEN.lastIndex;
			const name = cssUnescape(CSS_NAME.exec(text)[0]).toLowerCase();
			CSS_TOKEN.lastIndex = CSS_NAME.lastIndex;
			imports = name === 'import';
			namespace = name === 'namespace';
		} else if (c === 41 /* ) */) stack.pop();
		else if (c === 92 /* an escape */) escaped = m.index;
		else {
			stack.length = 0;
			namespace = false;
		}
	}
	return done === 0 ? text : out + text.slice(done);
}

/** where the comment at s[lt] ends (past its '>'), or -1 */
function commentEnd(s, lt) {
	// <!--> and <!---> are whole comments; --!> ends one too
	if (s.charCodeAt(lt + 4) === 62) return lt + 5;
	if (s.startsWith('->', lt + 4)) return lt + 6;
	for (let j = lt + 4; ; j += 1) {
		j = s.indexOf('--', j);
		if (j === -1) return -1;
		if (s.charCodeAt(j + 2) === 62) return j + 3;
		if (s.charCodeAt(j + 2) === 33 && s.charCodeAt(j + 3) === 62) return j + 4;
	}
}

/**
 * the index of the </script that ends the script data at i, or -1. After
 * "<!--", a "<script" makes the next "</script" part of the text.
 */
function findScriptClose(s, i) {
	const close = findClose(s, i, 'script');
	// (a "<!--" past that changes nothing: do not search the whole rest for it)
	const at = s.slice(i, close === -1 ? s.length : close).indexOf('<!--');
	if (at === -1) return close;
	const open = i + at;
	const re = /<!--|-->|<\/?script[\t\n\f\r />]/gi;
	re.lastIndex = open;
	let state = 0; // 0 data, 1 escaped, 2 double escaped
	for (let m; (m = re.exec(s)); ) {
		const t = m[0];
		if (t === '<!--') {
			if (state === 0) state = 1;
			re.lastIndex = m.index + 2; // its dashes may begin a "-->"
		} else if (t === '-->') state = 0;
		else if (t[1] !== '/') {
			if (state === 1) state = 2;
		} else if (state === 2) state = 1;
		else return m.index;
	}
	return -1;
}

// the index of `</name` (followed by space, / or >) at or after i, or -1
function findClose(s, i, name) {
	const n = s.length;
	const len = name.length;
	for (;;) {
		const j = s.indexOf('</', i);
		if (j === -1 || j + 2 + len >= n) return -1;
		if (s.substr(j + 2, len).toLowerCase() === name) {
			const c = s.charCodeAt(j + 2 + len);
			if (isSpace(c) || c === 47 || c === 62) return j;
		}
		i = j + 2;
	}
}

/** rewrite the URL of a refresh value ("5; url=...") */
export function refresh(v, nav) {
	// (a quoted URL ends at its quote; what follows is dropped)
	const m = /^(\s*\d*(?:\.\d*)?\s*[;,]?\s*(?:url\s*=\s*)?)(?:(["'])((?:(?!\2).)*)|(.*?)(?=\s*$))/is.exec(v);
	const url = m && (m[3] ?? m[4]);
	if (!url) return v;
	const r = nav(url);
	return r === null ? v : m[1] + (m[2] ?? '') + r + v.slice(m[0].length);
}

/** one-shot rewrite (innerHTML, document.write, srcdoc) */
export function rewriteHtml(html, ctx) {
	const r = new HtmlRewriter(ctx);
	return r.write(html) + r.end();
}
