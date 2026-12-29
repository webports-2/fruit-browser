// dynamo's JavaScript rewriter.
//
// Every other proxy parses scripts into an AST and rewrites URLs, member
// accesses and imports. dynamo doesn't have to: its service worker sees every
// request a page makes, so URLs stay exactly as the page wrote them. What is
// left is the handful of names a page cannot be lied to about any other way:
//
//   location        (unforgeable on window and document)   -> $dy$loc$
//   top             (unforgeable on window)                -> $dy$top
//   eval(x)         (direct eval has to stay syntactic)    -> eval($dy$e(x))
//   eval / .eval    (indirect references)                  -> $dy$eval
//   import.meta     (module URL of a proxied module)       -> $dy$m(import.meta)
//   x.postMessage   (the sender must be the caller's realm) -> x[$dy$pm]
//   postMessage     (the global function)                  -> $dy$post
//   x[k]            (a computed name could be one of the above, and x any
//                    alias of a window or a document)      -> x[$dy$k(k)]
//
// A function or class named location/top/eval is renamed like every other
// binding; `$dy$n=` in front of it (a setter the runtime answers) puts its
// .name back.
//
// The scanner never walks the script char by char. V8's regex engine jumps
// straight to the next quote, slash, `[` or one of the trigger words; strings,
// comments, templates and regex literals are skipped with indexOf and their
// spans recorded, and the few decisions that need context (is this `/` a
// regex? is this `location` an object key?) look backwards from the spot,
// stepping over the recorded spans. A script with no trigger words is handed
// back as the very same string.
//
// Every edit is reversible (unrewriteJs), so a script reading its own text
// gets back what the server sent.

export const NAMES = {
	location: '$dy$loc$',
	top: '$dy$top',
	eval: '$dy$eval',
	evalCall: '$dy$e',
	meta: '$dy$m',
	pm: '$dy$pm',
	key: '$dy$k',
	post: '$dy$post',
	imp: '$dy$i',
	name: '$dy$n',
};

// where a line comment ends: any line terminator, not only \n (a CRLF file's
// comment would otherwise swallow its \r, and the scan back over the
// whitespace after it would stop inside the comment)
const LT = /[\n\r\u2028\u2029]/g;
const lineEnd = (s, from) => {
	LT.lastIndex = from;
	const m = LT.exec(s);
	return m === null ? -1 : m.index;
};

const SHORT = '/*$dy$*/:';
const EVAL_CLOSE = ')/*$dy$*/';

// identifier part / whitespace tables
const IDP = new Uint8Array(128);
const WS = new Uint8Array(128);
for (let c = 0; c < 128; c++) {
	const ch = String.fromCharCode(c);
	IDP[c] = /[A-Za-z0-9_$\\]/.test(ch) ? 1 : 0;
	WS[c] = /[ \t\n\r\v\f]/.test(ch) ? 1 : 0;
}
const wide = (c) =>
	c === 0xa0 ||
	c === 0xfeff ||
	c === 0x2028 ||
	c === 0x2029 ||
	c === 0x1680 ||
	(c >= 0x2000 && c <= 0x200a) ||
	c === 0x202f ||
	c === 0x205f ||
	c === 0x3000;
const isId = (c) => (c < 128 ? IDP[c] === 1 : c === c && !wide(c));
const isWs = (c) => (c < 128 ? WS[c] === 1 : wide(c));

// span kinds
const R_COMMENT = 1;
const R_VALUE = 2; // string, regex, whole template
const R_HEAD = 3; // `...${
const R_MID = 4; // }...${
const R_TAIL = 5; // }...`

// quotes, slashes, brackets, backslashes (outside strings, comments and regex
// literals one only spells an identifier with \u escapes) and the trigger words
const WORDS = String.raw`\b(?:location|top|eval|import|postMessage)\b`;
// (an empty or numeric subscript needs no look at all)
const jumper = (chars, comments = '') => new RegExp(`[${chars}]|\\[(?!\\d*\\])|${comments}${WORDS}`, 'gm');
// outside a template expression we never need braces
const PLAIN = '"\'`/\\\\';
const JUMP = jumper(PLAIN);
const JUMP_TPL = jumper(`${PLAIN}{}`);
// a classic script's HTML comments: `<!--` anywhere, `-->` at the start of a
// line (only scripts with one opening a line pay for looking)
const HTML_COMMENTS = String.raw`<!--|^[ \t]*-->|`;
const JUMP_HTML = jumper(PLAIN, HTML_COMMENTS);
const JUMP_HTML_TPL = jumper(`${PLAIN}{}`, HTML_COMMENTS);
const ESCAPE = /\\u(?:([0-9a-fA-F]{4})|\{([0-9a-fA-F]+)\})/y;
const TRIGGERS = new Map([
	['location', 1],
	['top', 2],
	['eval', 3],
	['postMessage', 5],
]);
// words a `[` after which opens an array or a pattern, never a member access
// (REGEX_WORDS are the others: an expression starts after them)
const NOT_OBJECTS = new Set(['let', 'const', 'var', 'static', 'break', 'continue', 'debugger', 'super']);
// a string that is none of the names; `Symbol.x`
const OTHER_STRING = /^(["'])(?!(?:location|top|eval|postMessage)\1)(?:(?!\1)[^\\\r\n])*\1$/;
const SYMBOL = /^Symbol\.\w+$/;
// the two commonest subscripts, told apart without matching brackets
const INDEX = /\d+\]/y;
const PATH = /[A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*)*\]/y;
const KEY_CLOSE = ')/*$dy$k*/';
const IMPORT_CLOSE = ')/*$dy$i*/';
// `{[$dy$pm]: send} = w` and `{[$dy$pm]:$dy$post} = w`: postMessage as a key
// of a destructuring pattern, and as its shorthand
const PM_KEY = '[$dy$pm]/*$dy$p*/';
const PM_SHORT = '[$dy$pm]/*$dy$s*/:$dy$post';
const REGEX_WORDS = new Set([
	'return',
	'typeof',
	'instanceof',
	'in',
	'of',
	'new',
	'delete',
	'void',
	'throw',
	'case',
	'do',
	'else',
	'yield',
	'await',
	'extends',
	'default',
]);
// what .top is plainly a coordinate of: a style, a rect
const GEOMETRY = /(?:rect|style)s?$/i;
const GEOMETRY_CALLS = new Set(['getBoundingClientRect', 'getClientRects', 'offset', 'position']);
const NUMBER_METHOD = /to(?:Fixed|Precision|Exponential)\b/y;

/** cheap test: could this source need rewriting at all? */
export const mayNeedRewrite = (src) => /\b(?:location|top|eval|import|postMessage)|[\w$\])]\s*(?:\?\.\s*)?\[(?!\s*\d+\s*\])|\\u/.test(src);

// a `<!--` or `-->` with only blanks before it on its line: where scripts
// that carry HTML comments have them (not in the middle of "<!--" strings)
const startsLine = (s, mark) => {
	for (let p = s.indexOf(mark); p !== -1; p = s.indexOf(mark, p + 3)) {
		let q = p - 1;
		while (q >= 0 && (s.charCodeAt(q) === 32 || s.charCodeAt(q) === 9)) q--;
		if (q < 0 || s.charCodeAt(q) === 10 || s.charCodeAt(q) === 13) return true;
	}
	return false;
};

let rS = new Int32Array(1024);
let rE = new Int32Array(1024);
let rK = new Uint8Array(1024);

/**
 * Rewrite a script. Returns the input string itself when nothing changed.
 * @param {string} src
 * @param {(url: string) => string | null} [spec] where an absolute http(s)
 *   module specifier (`import x from "https://…"`) goes instead: its proxy
 *   form, or null to leave it. A module is one instance per URL, so every way
 *   of naming it (static import, import(), import map, script tag) has to
 *   agree on the URL.
 * @returns {string}
 */
export function rewriteJs(src, spec) {
	const s = src;
	const n = s.length;
	let rn = 0; // recorded spans
	const push = (a, b, k) => {
		if (rn === rS.length) {
			const m = rn * 2;
			const s2 = new Int32Array(m);
			s2.set(rS);
			rS = s2;
			const e2 = new Int32Array(m);
			e2.set(rE);
			rE = e2;
			const k2 = new Uint8Array(m);
			k2.set(rK);
			rK = k2;
		}
		rS[rn] = a;
		rE[rn] = b;
		rK[rn] = k;
		rn++;
	};

	// edits: replace [pos, end) with str, in source order
	let ePos = null;
	let eEnd;
	let eStr;
	// ) / ] positions of wrappers still to be closed (innermost last)
	const closes = [];
	const closeKinds = [];
	// set while the word at hand is spelled with escapes: the replacement
	// then carries the original spelling, for unrewriteJs to put back
	let spelled = false;
	const edit = (a, b, str) => {
		if (spelled && b > a) {
			const written = s.slice(a, b);
			if (!written.includes('*')) str += `/*$dy$=${written}*/`;
		}
		while (closes.length && closes[closes.length - 1] <= a) {
			const c = closes.pop();
			ePos.push(c);
			eEnd.push(c);
			eStr.push(closeKinds.pop());
		}
		if (ePos === null) {
			ePos = [];
			eEnd = [];
			eStr = [];
		}
		ePos.push(a);
		eEnd.push(b);
		eStr.push(str);
	};

	// --- looking backwards -------------------------------------------------
	// the last recorded span ending at or before `limit` (spans are sorted)
	const spansEnding = (limit) => {
		let hi = rn - 1;
		if (hi < 0 || rE[hi] <= limit) return hi;
		let lo = 0;
		while (lo < hi) {
			const m = (lo + hi) >> 1;
			if (rE[m] > limit) hi = m;
			else lo = m + 1;
		}
		return lo - 1;
	};
	// the last significant position before p (skipping whitespace and
	// comments); backKind is the kind of span it ends, if it ends one
	let backKind = 0;
	const back = (p) => {
		let j = p - 1;
		let k = spansEnding(p);
		for (;;) {
			while (j >= 0 && isWs(s.charCodeAt(j))) j--;
			while (k >= 0 && rE[k] > j + 1) k--;
			if (k >= 0 && rE[k] === j + 1) {
				if (rK[k] === R_COMMENT) {
					j = rS[k] - 1;
					k--;
					continue;
				}
				backKind = rK[k];
				return j;
			}
			backKind = 0;
			return j;
		}
	};
	// the start of the identifier ending at j (inclusive)
	const wordStart = (j) => {
		while (j > 0 && isId(s.charCodeAt(j - 1))) j--;
		return j;
	};
	const wordAt = (j) => s.slice(wordStart(j), j + 1);
	// the bracket that encloses p: its index, -2 for a template expression,
	// -1 for none. Every comma passed on the way shares the answer, and is
	// remembered: a long array or object is walked once, not once per item.
	let enclosing = null;
	// (and so does everything after the last name asked about, up to it: lines
	// with no semicolons or commas at top level are walked once too)
	let askedAt = -1;
	let askedFound = -1;
	const opener = (p) => {
		let depth = 0;
		let k = spansEnding(p);
		let commas = null;
		let found = -1;
		for (let j = p - 1; j >= 0; j--) {
			while (k >= 0 && rS[k] > j) k--;
			if (k >= 0 && rE[k] > j) {
				// inside a span: step over it
				const kind = rK[k];
				if (kind === R_HEAD || kind === R_MID) {
					if (depth === 0) {
						found = -2;
						break;
					}
					depth--;
				}
				if (kind === R_MID || kind === R_TAIL) depth++;
				j = rS[k];
				k--;
				continue;
			}
			const c = s.charCodeAt(j);
			if (c === 41 || c === 93 || c === 125) depth++;
			else if (c === 40 || c === 91 || c === 123) {
				if (depth === 0) {
					found = j;
					break;
				}
				depth--;
			} else if (j === askedAt && depth === 0) {
				found = askedFound;
				break;
			} else if (c === 44 && depth === 0) {
				const known = enclosing?.get(j);
				if (known !== undefined) {
					found = known;
					break;
				}
				(commas ??= []).push(j);
			}
		}
		if (commas !== null) {
			enclosing ??= new Map();
			for (const c of commas) enclosing.set(c, found);
		}
		if (isId(s.charCodeAt(p))) {
			askedAt = p;
			askedFound = found;
		}
		return found;
	};

	// is a `/` at p the start of a regex literal?
	const regexAt = (p) => {
		const j = back(p);
		if (j < 0) return true;
		if (backKind === R_VALUE || backKind === R_TAIL) return false;
		if (backKind === R_HEAD || backKind === R_MID) return true;
		const c = s.charCodeAt(j);
		if (isId(c)) {
			const a = wordStart(j);
			const d = s.charCodeAt(a);
			if (d >= 48 && d <= 57) return false; // a number
			const w = s.slice(a, j + 1);
			// x.in / 2, of / 2
			return REGEX_WORDS.has(w) && !propertyName(a) && (w !== 'of' || forOf(a));
		}
		if (c === 41) {
			// ) : a regex only after if (...) / while (...) / for (...) / with (...)
			const o = opener(j);
			if (o < 0 || s.charCodeAt(o) !== 40) return false;
			const b = back(o);
			if (b < 0 || backKind !== 0 || !isId(s.charCodeAt(b))) return false;
			const a = wordStart(b);
			const w = s.slice(a, b + 1);
			if (w === 'await') {
				const f = back(a); // for await (...) /re/
				return f >= 0 && backKind === 0 && isId(s.charCodeAt(f)) && wordAt(f) === 'for';
			}
			return (w === 'if' || w === 'while' || w === 'for' || w === 'with') && !propertyName(a);
		}
		if (c === 93) return false;
		if (c === 125) {
			// after a block a regex; after an object literal ({a: 1} / 2) not
			const o = opener(j);
			if (o < 0 || s.charCodeAt(o) !== 123) return true;
			const b = back(o);
			if (b < 0 || backKind !== 0) return true;
			const d = s.charCodeAt(b);
			return !(d === 61 || d === 40 || d === 91 || d === 44);
		}
		if (c === 46) return s.charCodeAt(j - 1) === 46; // ...re, but 1. / 2
		if ((c === 43 || c === 45) && s.charCodeAt(j - 1) === c) {
			// a++ / b
			const b = back(j - 1);
			if (b < 0) return true;
			const d = s.charCodeAt(b);
			return !(backKind === R_VALUE || isId(d) || d === 41 || d === 93);
		}
		return true;
	};

	// is the `of` at a the keyword of for (x of y)? Anywhere else it is a name
	// (a minifier's, often)
	const forOf = (a) => {
		const j = back(a);
		if (j < 0 || backKind !== 0) return false;
		const c = s.charCodeAt(j);
		if (isId(c)) {
			const ws = wordStart(j);
			const w = s.slice(ws, j + 1);
			if (w === 'var' || w === 'let' || w === 'const' || (REGEX_WORDS.has(w) && !propertyName(ws))) return false;
		} else if (c !== 93 && c !== 125) return false;
		const o = opener(a);
		if (o < 0 || s.charCodeAt(o) !== 40) return false;
		const b = back(o);
		if (b < 0 || backKind !== 0 || !isId(s.charCodeAt(b))) return false;
		const w = wordAt(b);
		return w === 'for' || w === 'await';
	};

	// is the word starting at a a property's or a private name (x.in, #of)?
	const propertyName = (a) => {
		const b = back(a);
		if (b < 0 || backKind !== 0) return false;
		const c = s.charCodeAt(b);
		return c === 35 || (c === 46 && s.charCodeAt(b - 1) !== 46);
	};

	// --- looking forwards --------------------------------------------------
	const nextSig = (j) => {
		for (;;) {
			while (j < n && isWs(s.charCodeAt(j))) j++;
			if (s.charCodeAt(j) === 47) {
				const d = s.charCodeAt(j + 1);
				if (d === 47) {
					const e = lineEnd(s, j + 2);
					j = e === -1 ? n : e + 1;
					continue;
				}
				if (d === 42) {
					const e = s.indexOf('*/', j + 2);
					j = e === -1 ? n : e + 2;
					continue;
				}
			}
			return j;
		}
	};

	// --- lexing --------------------------------------------------------------
	let nextBs = -2; // the first backslash at or after some string start
	let nextBsFrom = 0;
	// the string opened by the quote c at p: record it, return where it ends
	const string = (p, c) => {
		let j = s.indexOf(c === 34 ? '"' : "'", p + 1);
		if (j === -1) j = n;
		if (p < nextBsFrom || (nextBs !== -1 && nextBs <= p)) {
			nextBsFrom = p;
			nextBs = s.indexOf('\\', p + 1);
		}
		const bs = nextBs;
		if (bs !== -1 && bs < j) {
			j = bs;
			while (j < n) {
				const d = s.charCodeAt(j);
				// (a line continuation may be a CRLF pair)
				if (d === 92) j += s.charCodeAt(j + 1) === 13 && s.charCodeAt(j + 2) === 10 ? 3 : 2;
				else if (d === c || d === 10) break;
				else j++;
			}
			if (j > n) j = n;
		}
		push(p, j + 1, R_VALUE);
		return j + 1;
	};
	// a `/` at p: a comment or a regex literal is recorded and stepped over,
	// a division is just stepped over
	const slash = (p) => {
		const d = s.charCodeAt(p + 1);
		if (d === 47) return comment(p);
		if (d === 42) {
			let e = s.indexOf('*/', p + 2);
			e = e === -1 ? n : e + 2;
			push(p, e, R_COMMENT);
			return e;
		}
		if (!regexAt(p)) return p + 1;
		let j = p + 1;
		let cls = false;
		while (j < n) {
			const e = s.charCodeAt(j);
			if (e === 92) j += 2;
			else if (e === 10 || e === 13) break;
			else if (cls) {
				if (e === 93) cls = false;
				j++;
			} else if (e === 91) {
				cls = true;
				j++;
			} else if (e === 47) {
				j++;
				while (j < n && isId(s.charCodeAt(j))) j++;
				push(p, j, R_VALUE);
				return j;
			} else j++;
		}
		return p + 1; // a division after all
	};
	// a comment running to the end of its line, from p
	const comment = (p) => {
		let e = lineEnd(s, p + 2);
		if (e === -1) e = n;
		push(p, e, R_COMMENT);
		return e;
	};
	// a template literal body from j; p is the ` or } it started at. Returns
	// where it ends, negated when it stopped at a ${
	const template = (p, j, endKind, openKind) => {
		while (j < n) {
			const d = s.charCodeAt(j);
			if (d === 96) {
				push(p, j + 1, endKind);
				return j + 1;
			}
			if (d === 92) j += 2;
			else if (d === 36 && s.charCodeAt(j + 1) === 123) {
				push(p, j + 2, openKind);
				return -(j + 2);
			} else j++;
		}
		push(p, n, endKind);
		return n;
	};

	// the bracket closing the one at o, or -1. A local lexer over the region
	// (for eval, import(), x[k], method names and patterns); every pair it
	// passes is remembered, and so is the first comma directly inside each
	// ( and [
	let closers = null;
	let firstComma = null;
	const closing = (o) => {
		const known = closers?.get(o);
		if (known !== undefined) return known;
		closers ??= new Map();
		// lex with the spans before o in view, then put the scan's own back
		const saved = rn;
		const base = spansEnding(o) + 1;
		// (nothing lies after o when the main scan asks, the common case)
		const keepS = base < saved ? rS.slice(base, saved) : null;
		const keepE = keepS && rE.slice(base, saved);
		const keepK = keepS && rK.slice(base, saved);
		rn = base;
		const open = [o]; // -1 for a template expression
		let found = -1;
		let j = o + 1;
		while (j < n) {
			const d = s.charCodeAt(j);
			if (d === 34 || d === 39) j = string(j, d);
			else if (d === 47) j = slash(j);
			else if (d === 96 || (d === 125 && open[open.length - 1] === -1)) {
				if (d === 125) open.pop();
				const e = d === 96 ? template(j, j + 1, R_VALUE, R_HEAD) : template(j, j + 1, R_TAIL, R_MID);
				if (e < 0) open.push(-1);
				j = Math.abs(e);
			} else if (d === 40 || d === 91 || d === 123) {
				open.push(j);
				j++;
			} else if (d === 41 || d === 93 || d === 125) {
				closers.set(open.pop(), j);
				if (open.length === 0) {
					found = j;
					break;
				}
				j++;
			} else if (d === 44) {
				const t = open[open.length - 1];
				if (t >= 0 && (s.charCodeAt(t) === 40 || s.charCodeAt(t) === 91)) {
					firstComma ??= new Map();
					if (!firstComma.has(t)) firstComma.set(t, j);
				}
				j++;
			} else if (html && d === 60 && s.startsWith('<!--', j)) j = comment(j);
			else j++;
		}
		closers.set(o, found);
		rn = saved;
		if (keepS) {
			rS.set(keepS, base);
			rE.set(keepE, base);
			rK.set(keepK, base);
		}
		return found;
	};

	// --- the scan -----------------------------------------------------------
	let i = 0;
	if (s.charCodeAt(0) === 35 && s.charCodeAt(1) === 33) {
		const nl = lineEnd(s, 0);
		i = nl === -1 ? n : nl;
	}
	const html = startsLine(s, '<!--') || startsLine(s, '-->');
	const plain = html ? JUMP_HTML : JUMP;
	const braces = html ? JUMP_HTML_TPL : JUMP_TPL;
	// open template expressions: brace depth inside each
	const tpl = [];
	let re = plain;

	while (i < n) {
		re.lastIndex = i;
		if (!re.test(s)) break;
		const end = re.lastIndex;
		const c = s.charCodeAt(end - 1);

		if (c === 34 || c === 39) {
			i = string(end - 1, c);
			// (an absolute specifier starts with an h)
			if (spec !== undefined && s.charCodeAt(end) === 104) specifier(end - 1, i - 1);
			continue;
		}

		if (c === 47) {
			i = slash(end - 1);
			continue;
		}

		if (c === 96 || c === 125) {
			let e;
			if (c === 96) e = template(end - 1, end, R_VALUE, R_HEAD);
			else {
				if (tpl[tpl.length - 1] > 0) {
					tpl[tpl.length - 1]--;
					i = end;
					continue;
				}
				// the end of a template expression
				tpl.pop();
				if (tpl.length === 0) re = plain;
				e = template(end - 1, end, R_TAIL, R_MID);
			}
			if (e < 0) {
				tpl.push(0);
				re = braces;
			}
			i = Math.abs(e);
			continue;
		}

		if (c === 123) {
			tpl[tpl.length - 1]++;
			i = end;
			continue;
		}

		if (c === 92) {
			i = escaped(end - 1);
			continue;
		}

		if (c === 91) {
			computed(end - 1);
			i = end;
			continue;
		}

		// `<!--` ends in a -, `-->` in a >; no trigger word does
		if (c === 45 || c === 62) {
			i = comment(end - (c === 45 ? 4 : 3));
			continue;
		}

		// a trigger word ending at `end`
		let a;
		let w;
		switch (c) {
			case 110: // locatio(n)
				a = end - 8;
				w = 1;
				break;
			case 112: // to(p)
				a = end - 3;
				w = 2;
				break;
			case 108: // eva(l)
				a = end - 4;
				w = 3;
				break;
			case 101: // postMessag(e)
				a = end - 11;
				w = 5;
				break;
			default: // impor(t)
				a = end - 6;
				w = 4;
		}
		i = end;
		// \b treats $ and \ (and non-ASCII letters) as boundaries; identifiers do not
		if (a > 0) {
			const d = s.charCodeAt(a - 1);
			if (d === 36 || d === 92 || d === 35 || (d > 127 && !wide(d))) continue;
		}
		const after = s.charCodeAt(end);
		if (after === 36 || after === 92 || (after > 127 && !wide(after))) continue;
		word(a, end, w);
	}

	if (ePos === null) return src;
	while (closes.length) {
		const c = closes.pop();
		ePos.push(c);
		eEnd.push(c);
		eStr.push(closeKinds.pop());
	}
	let out = '';
	let last = 0;
	for (let k = 0; k < ePos.length; k++) {
		out += s.slice(last, ePos[k]) + eStr[k];
		last = eEnd[k];
	}
	return out + s.slice(last);

	// an identifier with a \u escape in it, at the backslash p: loc\u0061tion
	// is location. Returns where the identifier ends.
	function escaped(p) {
		let a = p;
		while (a > 0 && isId(s.charCodeAt(a - 1))) a--;
		let b = a;
		let name = '';
		while (b < n) {
			const d = s.charCodeAt(b);
			if (d === 92) {
				ESCAPE.lastIndex = b;
				const m = ESCAPE.exec(s);
				const cp = m === null ? Infinity : parseInt(m[1] ?? m[2], 16);
				if (cp > 0x10ffff) break;
				name += String.fromCodePoint(cp);
				b = ESCAPE.lastIndex;
			} else if (isId(d)) {
				name += s[b];
				b++;
			} else break;
		}
		const w = TRIGGERS.get(name);
		if (w !== undefined && s.charCodeAt(a - 1) !== 35) {
			spelled = true;
			word(a, b, w);
			spelled = false;
		}
		return Math.max(b, p + 1);
	}

	// the string at [p, q] is an absolute URL: if it is a module specifier
	// (import "u", import x from "u", export * from "u"), map it
	function specifier(p, q) {
		const j = back(p);
		if (j < 0 || backKind !== 0 || !isId(s.charCodeAt(j)) || s.charCodeAt(q) !== s.charCodeAt(p)) return;
		const a = wordStart(j);
		const w = s.slice(a, j + 1);
		if ((w !== 'from' && w !== 'import') || propertyName(a)) return;
		const url = s.slice(p + 1, q);
		if (!/^https?:\/\/[^\\\n\r]*$/.test(url)) return;
		const to = spec(url);
		if (to !== null && to !== url) edit(p + 1, q, to);
	}

	// the `[` at p: x[k] may read or write location, top, eval or postMessage of
	// a window or a document however x got hold of it (minified and obfuscated
	// code reaches them no other way), so k is mapped to the rewritten names,
	// which every object answers. Anywhere else a `[` opens an array, a pattern
	// or a computed key, and stays as written. (Where the two can not be told
	// apart, mapping is harmless: it only touches those four strings.)
	function computed(p) {
		const k = nextSig(p + 1);
		const d = s.charCodeAt(k);
		if (d === 93 || (d === 46 && s.charCodeAt(k + 1) === 46)) return; // [] [...x]
		if (d >= 48 && d <= 57) {
			INDEX.lastIndex = k;
			if (INDEX.test(s)) return;
		}
		let q = p;
		let j = back(p);
		if (j < 0) return;
		let c = s.charCodeAt(j);
		if (backKind === 0 && c === 46) {
			if (s.charCodeAt(j - 1) !== 63) return; // only a?.[k]
			q = j - 1;
			j = back(q);
			if (j < 0) return;
			c = s.charCodeAt(j);
		}
		if (backKind === 0) {
			if (isId(c)) {
				const a = wordStart(j);
				const first = s.charCodeAt(a);
				if (first >= 48 && first <= 57) return;
				const word = s.slice(a, j + 1);
				if (!propertyName(a)) {
					if (NOT_OBJECTS.has(word) || (REGEX_WORDS.has(word) && (word !== 'of' || forOf(a)))) return;
					// get [k]() {}: a method's computed name, not get[k]
					if ((word === 'get' || word === 'set' || word === 'async') && methodName(p)) return;
				}
			} else if (c === 41 || c === 125) {
				// if (x) [a] = b, and } [a] after a block
				if (regexAt(q)) return;
			} else if (c !== 93) return;
		} else if (backKind !== R_VALUE && backKind !== R_TAIL) return;
		PATH.lastIndex = k;
		let close;
		if (PATH.test(s)) {
			close = PATH.lastIndex - 1;
			if (d === 83 && SYMBOL.test(s.slice(k, close))) return;
		} else {
			close = closing(p);
			// (a top-level comma: an array literal or a pattern taken for a member)
			if (close < 0 || s.charCodeAt(close) !== 93 || firstComma?.has(p)) return;
			// what is a number whatever its operands are: i++, a - 1, x | 0
			// (unless a looser operator lets a name through: x || 0, c ? x : n - 1)
			let number = (d === 43 || d === 45) && s.charCodeAt(k + 1) === d;
			let e = back(close);
			const last = s.charCodeAt(e);
			if (!number && backKind === 0) {
				if (last >= 48 && last <= 57) {
					while (s.charCodeAt(e - 1) >= 48 && s.charCodeAt(e - 1) <= 57) e--;
					const op = s.charCodeAt(back(e));
					number = op === 43 || op === 45 || op === 42 || op === 47 || op === 37 || op === 38 || op === 124 || op === 94 || op === 62 || op === 60;
				} else number = (last === 43 || last === 45) && s.charCodeAt(e - 1) === last;
			}
			if (number && !branches(k, close)) return;
			if ((d === 34 || d === 39) && OTHER_STRING.test(s.slice(k, close).trimEnd())) return;
		}
		// delete x[k] removes x's own property: the name as written
		const next = s.charCodeAt(nextSig(close + 1));
		if (next !== 46 && next !== 91 && next !== 40 && next !== 63 && deleted(q)) return;
		edit(p + 1, p + 1, `${NAMES.key}(`);
		closes.push(close);
		closeKinds.push(KEY_CLOSE);
	}

	// is there a ?, ??, || or && in [from, to), which can yield an operand
	// other than the last?
	function branches(from, to) {
		for (let m = from; m < to; m++) {
			const c = s.charCodeAt(m);
			if (c === 63 || ((c === 124 || c === 38) && s.charCodeAt(m + 1) === c)) return true;
		}
		return false;
	}

	// is the [ at p a computed method name: [k](...) {
	function methodName(p) {
		const close = closing(p);
		if (close < 0) return false;
		const o = nextSig(close + 1);
		if (s.charCodeAt(o) !== 40) return false;
		const end = closing(o);
		return end >= 0 && s.charCodeAt(nextSig(end + 1)) === 123;
	}

	// does the object pattern at o end in a rest element (...r)? The rest takes
	// every key not named before it, so those keys have to stay as written
	function hasRest(o) {
		const close = closing(o);
		if (close < 0) return false;
		let j = back(close);
		while (j >= 0 && backKind === 0 && isId(s.charCodeAt(j))) {
			j = back(wordStart(j));
			if (j < 0 || backKind !== 0 || s.charCodeAt(j) !== 46) return false;
			if (s.charCodeAt(j - 1) === 46) return true;
			j = back(j); // ...this.rest
		}
		return false;
	}

	// a trigger identifier at [a, b): 1 location, 2 top, 3 eval, 4 import,
	// 5 postMessage
	function word(a, b, w) {
		const j = back(a);
		const pk = backKind;
		const pc = j >= 0 ? s.charCodeAt(j) : -1;

		// a member: x.location, x?.location (but not ...spread)
		if (pc === 46 && pk === 0 && s.charCodeAt(j - 1) !== 46) {
			// super.location is the parent class's member, never a window's
			// (and renamed, it would find this object's own again)
			const sup = back(j);
			if (sup >= 0 && backKind === 0 && s.charCodeAt(sup) === 114 && wordAt(sup) === 'super') return;
			// delete x.location removes x's own property: the name as written
			// (delete x.location.y only reads it)
			const next = s.charCodeAt(nextSig(b));
			if (next !== 46 && next !== 91 && next !== 40 && next !== 63 && deleted(j)) return;
			if (w === 5) {
				const opt = s.charCodeAt(j - 1) === 63;
				const from = opt ? j - 1 : j;
				let to = opt ? `?.[${NAMES.pm}]` : `[${NAMES.pm}]`;
				// a.\n  postMessage: the spacing, for unrewriteJs to put back
				const written = s.slice(from, b);
				if (!spelled && written.length !== (opt ? 13 : 12) && !written.includes('*')) to += `/*$dy$=${written}*/`;
				edit(from, b, to);
				return;
			}
			if (w === 1) edit(a, b, NAMES.location);
			else if (w === 3) edit(a, b, NAMES.eval);
			// every .top that could be a window's: a miss leaks the real top (and
			// a loop up to it never ends), a false hit only costs a getter call,
			// which answers this.top for anything but a window
			else if (w === 2 && mayBeWindow(j, b)) edit(a, b, NAMES.top);
			return;
		}

		if (w === 4) {
			// import.meta
			const k = nextSig(b);
			if (s.charCodeAt(k) === 46 && s.charCodeAt(k + 1) !== 46) {
				const m = nextSig(k + 1);
				if (s.startsWith('meta', m) && !isId(s.charCodeAt(m + 4))) {
					let to = `${NAMES.meta}(import.meta)`;
					const written = s.slice(a, m + 4);
					if (written !== 'import.meta' && !written.includes('*')) to += `/*$dy$=${written}*/`;
					edit(a, m + 4, to);
				}
			}
			// import(specifier[, options]): blob: specifiers need the page's
			// blob URL mapped to the real (and rewritten) one
			if (s.charCodeAt(k) === 40) {
				const close = closing(k);
				if (close < 0 || s.charCodeAt(close) !== 41) return;
				if (s.charCodeAt(nextSig(close + 1)) === 123) return; // import() { : a method
				const arg = firstComma?.get(k) ?? close;
				if (nextSig(k + 1) === arg) return;
				if (/^(["'])(?!blob:|https?:|\/\/)[^"'\\\n]*\1$/.test(s.slice(k + 1, arg).trim())) return; // import("./x.js"): resolved by the browser against the module's own URL
				edit(k + 1, k + 1, `${NAMES.imp}(`);
				closes.push(arg);
				closeKinds.push(IMPORT_CLOSE);
			}
			return;
		}

		const pw = pk === 0 && pc >= 0 && isId(pc) ? wordAt(j) : '';
		// labels stay as written; a line break after break/continue ends the
		// statement (no label), and what follows is an ordinary statement
		if ((pw === 'break' || pw === 'continue') && !lineBreak(j + 1, a)) return;
		// a function's or a class's own name (function location() {},
		// function* top() {}, class top {}): a binding like any other
		if (w !== 5) {
			let kw = -1; // where the function/class keyword starts
			if (pw === 'function' || pw === 'class') kw = wordStart(j);
			else if (pk === 0 && pc === 42) {
				const q = back(j);
				if (q >= 0 && backKind === 0 && isId(s.charCodeAt(q)) && wordAt(q) === 'function') kw = wordStart(q);
			}
			if (kw >= 0 && !(kw > 0 && s.charCodeAt(kw - 1) === 46)) {
				const to = w === 1 ? NAMES.location : w === 2 ? NAMES.top : NAMES.eval;
				named(kw, to, pw === 'class');
				edit(a, b, to);
				return;
			}
		}
		const nk = nextSig(b);
		const nc = s.charCodeAt(nk);
		// async top => ...: a parameter
		const arrow = nc === 61 && s.charCodeAt(nk + 1) === 62;
		// a class or object member's name after get, set, async or static: only
		// where a member can go on (a variable may be called any of these, and
		// end a line with no semicolon: x = get \n location.href = y)
		if (
			(((pw === 'get' || pw === 'set' || pw === 'async') && nc === 40 && !lineBreak(j + 1, a)) ||
				((pw === 'static' || pw === 'accessor') && (nc === 40 || nc === 61 || nc === 59 || nc === 125 || lineBreak(b, nk)) && !arrow)) &&
			!propertyName(wordStart(j))
		)
			return;
		// (a generator method's name has its parameters after it: in
		// async * top : b the * multiplies)
		const keyPos = pk === 0 && (pc === 123 || pc === 44 || (pc === 42 && nc === 40 && starKey(j)));

		// a class field's name: class A { x; location = 1 }, with line breaks
		// where the semicolons would be too
		if (
			((nc === 61 && s.charCodeAt(nk + 1) !== 61) || nc === 59 || nc === 125 || lineBreak(b, nk)) &&
			(pk === 0
				? pc === 59 || pc === 125 || pc === 123 || ((isId(pc) || pc === 41 || pc === 93) && lineBreak(j + 1, a))
				: (pk === R_VALUE || pk === R_TAIL) && lineBreak(j + 1, a)) &&
			shorthand(a) === 2
		)
			return;
		// could a method's name stand here? (a class's may follow a field with
		// only a line break between them)
		const member = () => {
			if (keyPos || pc === 59 || pc === 125 || pc < 0) return true;
			if (!lineBreak(j + 1, a)) return false;
			const o = opener(a);
			return o >= 0 && s.charCodeAt(o) === 123 && classBody(o);
		};
		// name(...) { : a method being defined
		const method = () => {
			if (!member()) return false;
			const close = closing(nk);
			return close < 0 || s.charCodeAt(nextSig(close + 1)) === 123;
		};

		if (w === 5) {
			if (nc === 40 && method()) return;
			if (keyPos && (nc === 58 || nc === 44 || nc === 125 || nc === 61)) {
				const o = opener(a);
				if (o >= 0 && s.charCodeAt(o) === 123) {
					if (nc === 58) {
						if (isPattern(o) && !hasRest(o)) edit(a, b, PM_KEY);
						return;
					}
					const k = shorthand(a);
					if (hasRest(o)) {
						edit(b, b, SHORT + NAMES.post);
						return;
					}
					if (isPattern(o)) {
						edit(a, b, PM_SHORT);
						return;
					}
					if (k === 1 && nc !== 61) {
						edit(b, b, SHORT + NAMES.post);
						return;
					}
				} else if (nc === 58) return;
			}
			if (nc === 58 && !keyPos && label(a, j, pk, pc, pw)) return;
			edit(a, b, NAMES.post);
			return;
		}

		if (w === 3) {
			if (nc === 40 && pw !== 'function') {
				// direct eval: wrap its argument (unless this is a method
				// named eval: `eval(a) {`, in an object or a class)
				if (method()) return;
				const close = closing(nk);
				if (close < 0) return;
				edit(nk + 1, nk + 1, `${NAMES.evalCall}(`);
				closes.push(close);
				closeKinds.push(EVAL_CLOSE);
				return;
			}
			if (keyPos && nc === 40) return;
		}

		const name = w === 1 ? NAMES.location : w === 2 ? NAMES.top : NAMES.eval;
		// a method's name: top() { ... } (the globals are never callable, but
		// a local function or parameter with the name is: top(x) has no body)
		if (nc === 40 && method()) return;
		if (nc === 58) {
			// a key, a label, or a ternary branch
			if (keyPos) {
				const o = opener(a);
				if (o >= 0 && s.charCodeAt(o) === 123 && isPattern(o) && !hasRest(o)) edit(a, b, name);
				return;
			}
			if (label(a, j, pk, pc, pw)) return;
		}
		if (keyPos && !arrow && (nc === 44 || nc === 125 || nc === 61 || nc === 59)) {
			const k = shorthand(a);
			if (k === 2) return; // a class field
			// an object literal's shorthand keeps its key; so does a pattern's
			// beside a rest element. In other patterns the name is both the key
			// read and the binding: rename both
			const o = opener(a);
			if (o >= 0 && s.charCodeAt(o) === 123 && ((k === 1 && !isPattern(o)) || hasRest(o))) {
				edit(b, b, SHORT + name);
				return;
			}
		}
		edit(a, b, name);
	}

	// is `name:` at a a label? (j, pk, pc, pw: what comes before it)
	function label(a, j, pk, pc, pw) {
		if (pk === 0 && (pc === 59 || pc === 125 || pc === 41 || pc < 0)) return true;
		if (pw === 'do' || pw === 'else') return true;
		if (pk === 0 && pc === 58) {
			// outer: top: or case x: top: (and not the last branch of nested
			// ternaries)
			let q = back(j);
			while (q >= 0) {
				let st;
				if (backKind === R_VALUE) st = rS[spansEnding(q + 1)];
				else if (backKind === 0 && isId(s.charCodeAt(q))) st = wordStart(q);
				else break;
				const r = back(st);
				if (r < 0) return true;
				if (backKind !== 0) break;
				const c = s.charCodeAt(r);
				if (c === 59 || c === 123 || c === 125) return true;
				if (c === 46) q = back(r); // case a.b:
				else return isId(c) && wordAt(r) === 'case';
			}
			return false;
		}
		// after a line break that ends an expression statement
		if (!lineBreak(j + 1, a)) return false;
		if (pk !== 0) return pk === R_VALUE || pk === R_TAIL;
		if (pc === 93) return true;
		return isId(pc) && (pw === 'return' || !REGEX_WORDS.has(pw));
	}

	// is there a line terminator in [from, to)? (comments included: one with
	// a line break in it ends a statement as a line break does)
	function lineBreak(from, to) {
		for (let k = from; k < to; k++) {
			const c = s.charCodeAt(k);
			if (c === 10 || c === 13 || c === 0x2028 || c === 0x2029) return true;
		}
		return false;
	}
	// the * before a member's name at j: a generator method's (not a
	// multiplication, not yield*)?
	function starKey(j) {
		const q = back(j);
		if (q < 0 || backKind !== 0) return false;
		const c = s.charCodeAt(q);
		if (c === 123 || c === 44 || c === 59 || c === 125) return true;
		if (!isId(c)) return false;
		const v = wordAt(q);
		return v === 'static' || v === 'async';
	}
	// is the member expression whose last `.` is at dot the operand of
	// delete? (walks back over a.b, a?.b, a[b] and a(b))
	function deleted(dot) {
		let p = s.charCodeAt(dot - 1) === 63 ? dot - 1 : dot;
		for (let n = 0; n < 64; n++) {
			let q = back(p);
			if (q < 0 || backKind !== 0) return false;
			let c = s.charCodeAt(q);
			if (c === 41 || c === 93) {
				p = opener(q);
				if (p < 0) return false;
				// (a group at the start: delete (a).b)
				q = back(p);
				if (q >= 0 && backKind === 0 && s.charCodeAt(q) === 46 && s.charCodeAt(q - 1) === 63) p = q - 1; // a?.[b], a?.(b)
				continue;
			}
			if (!isId(c)) return false;
			const ws = wordStart(q);
			if (q - ws === 5 && s.startsWith('delete', ws)) return !(ws > 0 && s.charCodeAt(ws - 1) === 46);
			const r = back(ws);
			if (r < 0 || backKind !== 0) return false;
			c = s.charCodeAt(r);
			if (c === 46 && s.charCodeAt(r - 1) !== 46) {
				p = s.charCodeAt(r - 1) === 63 ? r - 1 : r;
				continue;
			}
			return isId(c) && r - wordStart(r) === 5 && s.startsWith('delete', wordStart(r));
		}
		return false;
	}

	// A function or class whose name is being renamed, its keyword at kw:
	// put `$dy$n=` where the runtime can give it its real .name back.
	// A declaration gets a statement of its own in front (`$dy$n=$dy$top;`,
	// declarations are hoisted); an expression gets `$dy$n=` as a prefix
	// where an assignment can stand. Anywhere else nothing is added.
	function named(kw, to, isClass) {
		let st = kw;
		let p = back(st);
		if (p >= 0 && backKind === 0 && isId(s.charCodeAt(p)) && wordAt(p) === 'async') {
			st = wordStart(p);
			if (st > 0 && s.charCodeAt(st - 1) === 46) return; // x.async
			p = back(st);
		}
		const k = backKind;
		const decl = (at) => {
			// (a class declaration is not hoisted: nothing to assign yet)
			if (!isClass) edit(at, at, `${NAMES.name}=${to};`);
		};
		const expr = () => edit(st, st, `${NAMES.name}=`);
		if (p < 0) return decl(st);
		if (k === R_HEAD || k === R_MID) return expr();
		if (k !== 0) return decl(st); // after a literal: a new statement
		const c = s.charCodeAt(p);
		if (c === 59 || c === 123 || c === 125 || c === 93) return decl(st);
		if (c === 40 || c === 44 || c === 91) return expr();
		if (c === 63) {
			if (s.charCodeAt(p - 1) !== 63) expr(); // a ? f : g, not a ?? f
			return;
		}
		if (c === 61) {
			const d = s.charCodeAt(p - 1);
			if (d === 61 || d === 33 || d === 60 || d === 62) return; // == != <= >=
			return expr();
		}
		if (c === 62) {
			if (s.charCodeAt(p - 1) === 61) expr(); // =>
			return;
		}
		if (c === 58) {
			// an object's value or a ternary's branch; not a label or a case
			const o = opener(st);
			if (o === -1 || (o >= 0 && s.charCodeAt(o) === 123 && blockBrace(o))) return;
			return expr();
		}
		if (c === 41) {
			// if (x) function f() {} is not a place for a statement
			const o = opener(p);
			if (o < 0) return;
			const q = back(o);
			if (q >= 0 && backKind === 0 && isId(s.charCodeAt(q))) {
				const v = wordAt(q);
				if (v === 'if' || v === 'while' || v === 'for' || v === 'with') return;
			}
			return decl(st);
		}
		if (!isId(c)) return; // an operator
		const ws = wordStart(p);
		if (ws > 0 && s.charCodeAt(ws - 1) === 46) return decl(st); // x.return
		const v = s.slice(ws, p + 1);
		// (return <newline> function f() {} is a return and a declaration)
		if (v === 'return' || v === 'yield') return lineBreak(p + 1, st) ? decl(st) : expr();
		if (v === 'export') return decl(ws);
		if (v === 'default') {
			const q = back(ws);
			if (q >= 0 && backKind === 0 && isId(s.charCodeAt(q)) && wordAt(q) === 'export') decl(wordStart(q));
			return;
		}
		if (REGEX_WORDS.has(v)) return; // typeof function..., else function...
		decl(st);
	}

	// an identifier at a, in key position and followed by , } or =: is it a
	// shorthand property of an object literal (not a block, an argument list,
	// an array, or a declaration's pattern)?
	function shorthand(a) {
		const o = opener(a);
		if (o < 0 || s.charCodeAt(o) !== 123) return 0;
		if (classBody(o)) return 2;
		const j = back(o);
		if (j < 0) return 0;
		if (backKind === R_VALUE || backKind === R_TAIL) return 0;
		if (backKind === R_HEAD || backKind === R_MID) return 1;
		const c = s.charCodeAt(j);
		if (isId(c)) {
			const ws = wordStart(j);
			const w = s.slice(ws, j + 1);
			if (w === 'var' || w === 'let' || w === 'const') return 0; // pattern
			if (REGEX_WORDS.has(w)) return w === 'else' || w === 'do' ? 0 : 1;
			return 0;
		}
		if (c === 41 || c === 59 || c === 123 || c === 125) return 0; // block
		if (c === 62 && s.charCodeAt(j - 1) === 61) return 0; // => {
		if (c === 58) {
			// { a: { location } } or case x: { location }
			const o2 = opener(j);
			if (o2 < 0) return 0;
			return s.charCodeAt(o2) !== 123 || !blockBrace(o2) ? 1 : 0;
		}
		return 1;
	}
	// could the x.top whose . is at dot, ending at b, be a window? Not where it
	// is written to, called, a number (an operand of arithmetic or of < >), or
	// plainly a coordinate
	function mayBeWindow(dot, b) {
		const k = nextSig(b);
		const c = s.charCodeAt(k);
		const d = s.charCodeAt(k + 1);
		if (c === 46 || (c === 63 && d === 46)) {
			// x.top.y reads the window's y, whatever stands before it
			if (c === 63 && s.charCodeAt(k + 2) === 40) return false; // ?.(
			NUMBER_METHOD.lastIndex = nextSig(k + (c === 63 ? 2 : 1));
			return !NUMBER_METHOD.test(s);
		}
		if (c === 91) return true;
		// a method called top (no window is callable)
		if (c === 40 || c === 96) return false;
		// !x.top and typeof x.top bind first: whatever follows, the window is read
		const st = chainStart(dot);
		const r = back(st);
		if (r >= 0 && backKind === 0 && (s.charCodeAt(r) === 33 || (s.charCodeAt(r) === 102 && wordAt(r) === 'typeof'))) return true;
		if (c === 43 || c === 45) {
			// x.top++, x.top + 1; but x.top \n ++y is a read
			if (d !== c || !lineBreak(b, k)) return false;
		} else if (c === 42 || c === 47 || c === 37 || c === 94 || c === 60 || c === 62) return false;
		else if (c === 38 || c === 124) {
			if (d !== c) return false;
			if (s.charCodeAt(k + 2) === 61) return false; // ||= &&=
		} else if (c === 63) {
			if (d === 63 && s.charCodeAt(k + 2) === 61) return false; // ??=
		} else if (c === 61 && d !== 61) return false;

		let q = back(s.charCodeAt(dot - 1) === 63 ? dot - 1 : dot);
		if (q >= 0 && backKind === 0) {
			// the object: style.top, el.getBoundingClientRect().top, rects[0].top
			let e = s.charCodeAt(q);
			while (e === 93 || e === 41) {
				const o = opener(q);
				if (o < 0) break;
				q = back(o);
				if (q < 0 || backKind !== 0) break;
				if (e === 41) {
					if (isId(s.charCodeAt(q)) && GEOMETRY_CALLS.has(wordAt(q))) return false;
					break;
				}
				e = s.charCodeAt(q);
			}
			if (q >= 0 && backKind === 0 && isId(e) && GEOMETRY.test(wordAt(q))) return false;
		}
		return !arithmeticBefore(st, k);
	}

	// where the member expression whose last . is at dot starts
	function chainStart(dot) {
		let p = s.charCodeAt(dot - 1) === 63 ? dot - 1 : dot;
		let group = false; // p is at a ( or [
		for (let hops = 0; hops < 32; hops++) {
			const q = back(p);
			if (q < 0) return p;
			if (backKind !== 0) return group ? p : rS[spansEnding(q + 1)];
			const c = s.charCodeAt(q);
			if (c === 41 || c === 93) {
				const o = opener(q);
				if (o < 0) return p;
				p = o;
				group = true;
			} else if (c === 46 && group && s.charCodeAt(q - 1) === 63) {
				p = q - 1; // a?.[b], a?.(b)
				group = false;
			} else if (isId(c)) {
				const ws = wordStart(q);
				// return (a).top
				if (group && REGEX_WORDS.has(s.slice(ws, q + 1)) && !propertyName(ws)) return p;
				const r = back(ws);
				if (r < 0 || backKind !== 0 || s.charCodeAt(r) !== 46 || s.charCodeAt(r - 1) === 46) return ws;
				p = s.charCodeAt(r - 1) === 63 ? r - 1 : r;
				group = false;
			} else return p;
		}
		return p;
	}

	// is what starts at st, followed by what is at k, the right operand of
	// arithmetic or of < > <= >= (or the operand of a unary - + ~, or what
	// ++ -- update)?
	function arithmeticBefore(st, k) {
		const r = back(st);
		if (r < 0 || backKind !== 0) return false;
		const c = s.charCodeAt(r);
		if (c === 43 || c === 45 || c === 42 || c === 47 || c === 37 || c === 94 || c === 126 || c === 60) return true;
		const d = s.charCodeAt(r - 1);
		if (c === 62) return d !== 61; // => is no comparison
		// (== and != bind tighter than the bit operators)
		const e = s.charCodeAt(k);
		if (c === 38 || c === 124) return d !== c && e !== 61 && e !== 33;
		if (c !== 61) return false;
		// <= >= (not == != => and the like)
		if (d === 60 || d === 62) {
			if (s.charCodeAt(r - 2) !== d) return true; // else <<= >>=
		} else if (d === 38 || d === 124) {
			if (s.charCodeAt(r - 2) === d) return false; // &&= ||=
		} else if (d !== 43 && d !== 45 && d !== 42 && d !== 47 && d !== 37 && d !== 94) return false;
		// += and the rest take the whole right side: x -= y.top ? 1 : 0
		return k >= n || e === 44 || e === 59 || e === 41 || e === 93 || e === 125 || (isId(e) && lineBreak(k - 1, k));
	}
	// is the { at o a block rather than an object?
	function blockBrace(o) {
		const j = back(o);
		if (j < 0) return true;
		if (backKind !== 0) return false;
		const c = s.charCodeAt(j);
		if (isId(c)) {
			const w = wordAt(j);
			return !REGEX_WORDS.has(w) || w === 'else' || w === 'do';
		}
		return (
			c === 41 ||
			c === 59 ||
			c === 123 ||
			c === 125 ||
			(c === 62 && s.charCodeAt(j - 1) === 61)
		);
	}
	// is the { at o a class body? class {, class A {, class A extends b.C(d) {
	function classBody(o) {
		let j = back(o);
		let called = false; // the last step back was over (...) or [...]
		for (let hops = 0; j >= 0 && backKind === 0 && hops < 16; hops++) {
			const c = s.charCodeAt(j);
			if (c === 41 || c === 93) {
				const p = opener(j);
				if (p < 0) return false;
				called = true;
				j = back(p);
				continue;
			}
			if (!isId(c)) return false;
			const ws = wordStart(j);
			const w = s.slice(ws, j + 1);
			if (w === 'class' || w === 'extends') return !(called && w === 'class') && !propertyName(ws);
			const q = back(ws);
			if (q < 0 || backKind !== 0) return false;
			const d = s.charCodeAt(q);
			if (d === 46) {
				j = back(q); // extends a.b
				called = false;
				continue;
			}
			if (!isId(d)) return false;
			const v = wordAt(q);
			return v === 'class' || v === 'extends';
		}
		return false;
	}
	// is the { or [ at o a destructuring pattern (of a declaration, a
	// parameter list or an assignment) rather than a literal or a block?
	function isPattern(o) {
		for (let hops = 0; hops < 32; hops++) {
			const j = back(o);
			if (j >= 0 && backKind !== 0) return false;
			const b = j < 0 ? -1 : s.charCodeAt(j);
			if (isId(b)) {
				const w = wordAt(j);
				return w === 'var' || w === 'let' || w === 'const';
			}
			const close = closing(o);
			if (close < 0) return false;
			const k = nextSig(close + 1);
			const d = s.charCodeAt(k);
			if (d === 61) {
				const e = s.charCodeAt(k + 1);
				return e !== 61 && e !== 62;
			}
			// nested: the pattern around this one decides
			if (d !== 44 && d !== 125 && d !== 93 && d !== 41) return false;
			if (b === 40) return isParams(j);
			if (b === 91) o = j;
			else if (b === 44 || b === 58) o = opener(j);
			else return false;
			if (o < 0) return false;
			if (s.charCodeAt(o) === 40) return isParams(o);
		}
		return false;
	}
	// is the ( at p a parameter list?
	function isParams(p) {
		let declared = false; // function (, function name(
		const j = back(p);
		if (j >= 0 && backKind === 0 && isId(s.charCodeAt(j))) {
			const ws = wordStart(j);
			const w = s.slice(ws, j + 1);
			if (w === 'catch') return true;
			if (w === 'if' || w === 'while' || w === 'for' || w === 'switch' || w === 'with') return false;
			const q = back(ws);
			declared = w === 'function' || (q >= 0 && backKind === 0 && isId(s.charCodeAt(q)) && wordAt(q) === 'function');
		}
		const close = closing(p);
		if (close < 0) return false;
		const k = nextSig(close + 1);
		const d = s.charCodeAt(k);
		if (d === 61) return s.charCodeAt(k + 1) === 62;
		return d === 123 && (declared || !lineBreak(close + 1, k));
	}
}

const UNDO =
	/(?:\$dy\$(?:loc\$|top|eval|post|m\(import\.meta\))|(?:\?\.)?\[\$dy\$pm\](?:\/\*\$dy\$p\*\/)?)\/\*\$dy\$=([^*]*)\*\/|\[\$dy\$pm\]\/\*\$dy\$p\*\/|\[\$dy\$pm\]\/\*\$dy\$s\*\/:|\$dy\$n=(?:\$dy\$(?:loc\$|top|eval);)?|\$dy\$k\(|\)\/\*\$dy\$k\*\/|\$dy\$i\(|\)\/\*\$dy\$i\*\/|\$dy\$e\(|\)\/\*\$dy\$\*\/|\/\*\$dy\$\*\/:\$dy\$(?:loc\$|top|eval|post)|\$dy\$m\(import\.meta\)|\?\.\[\$dy\$pm\]|\[\$dy\$pm\]|\$dy\$loc\$|\$dy\$top|\$dy\$eval|\$dy\$post/g;

/** the source a rewritten script came from */
export function unrewriteJs(s) {
	if (typeof s !== 'string' || s.indexOf('$dy$') === -1) return s;
	return s.replace(UNDO, (m, written) => {
		if (written !== undefined) return written;
		switch (m) {
			case '$dy$m(import.meta)':
				return 'import.meta';
			case '$dy$loc$':
				return 'location';
			case '$dy$top':
				return 'top';
			case '$dy$eval':
				return 'eval';
			case '[$dy$pm]':
				return '.postMessage';
			case '?.[$dy$pm]':
				return '?.postMessage';
			case '[$dy$pm]/*$dy$p*/':
			case '$dy$post':
				return 'postMessage';
			default:
				return ''; // eval's wrapper, a shorthand's added value
		}
	});
}
