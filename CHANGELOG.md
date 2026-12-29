# Changelog

All notable changes to `dynamo-proxy`. Format follows [Keep a Changelog](https://keepachangelog.com/);
versions follow [semver](https://semver.org/) (0.x: minor releases may change behaviour).

## [Unreleased]

## [0.5.0] - 2026-12-22

### Added

- libcurl.js as a second conduit client: `new Dynamo({ conduit: { client: 'libcurl' } })`, with
  `libcurl.js` installed on the server. It loads sites Epoxy cannot, such as Gemini.
- `examples/`: plain HTML, React, Vue, Svelte, Next.js and server setups.

### Changed

- HTTP/2 is tried for every HTTPS request to an upstream server; a fallback to HTTP/1.1 is no longer
  remembered for ten minutes.
- Upstream response headers may be up to 256 KB (was 16 KB over HTTP/1.1).

### Removed

- The `http2` server option.

### Fixed

- `upstream: HPE_HEADER_OVERFLOW` on sites with large response headers, such as Gemini.

## [0.4.0] - 2026-12-22

### Added

- A documentation set in `docs/`: setup, page and server options, transports, deployment,
  troubleshooting and architecture.

### Removed

- The `dynamo-proxy/path` export, which pointed at no file.

### Changed

- **Every computed member access is rewritten** (`x[k]`, not only `window[k]`). Obfuscated code reaches
  `location` through variables and names it builds at run time, and read the proxy's address there.
  This is what stopped Cloudflare's challenge page at "Unable to connect to the website". The rewriter is
  about 9% slower on the benchmark corpus.
- Under conduit, Cloudflare challenge traffic goes through the relay (see Limits in the README), and so
  does an origin that refuses conduit a page but serves the relay one (eBay).
- The service worker asks an open page for a conduit port when it needs one and checks that it is still
  alive. `dist/conduit-bridge.js` is gone; its work is in `client.js`.

### Fixed

- A navigation could hang for ever once the page holding the conduit SharedWorker had gone, and a new
  service worker could stay `waiting` for minutes, with `dy.ready` never resolving. A restarted service
  worker silently fell back to the relay.
- Under conduit, moving from one page to another could leave the next page's requests on the old
  page's SharedWorker for 10 to 15 seconds, sent twice if it woke again.
- Under conduit, the first request after an HTTP/1.1 server had dropped an idle connection hung for a
  minute and failed: Epoxy keeps such a connection in its pool.
- Turnstile reported "Browser not supported": the challenge frame forbids synchronous XHR, which the
  runtime needs.
- Behind curl-impersonate, `fetch()` and XHR carried a navigation's headers (`Sec-Fetch-User`,
  `Upgrade-Insecure-Requests`, `Priority`), and `Cookie`, `Origin`, `Content-Type` and a page's own
  headers went out after the last of the profile's: an order no browser sends.
- Child frames of the page were sent as top-level documents (`Sec-Fetch-Dest: document`, `Lax` cookies
  into cross-site frames).
- A reload, a script's included, claimed a user's click (`Sec-Fetch-User: ?1`).
- A page reading `.top` (`return a.top`) could get the real top window, the proxy's host page; BBC
  News looped on it until the tab ran out of memory. `Reflect.get(window, 'top' | 'location')` and
  their property descriptors gave the same away.
- `<object>` and `<embed>` with a document inside reloaded for ever.
- Any synchronous request from a worker (`XMLHttpRequest`, `importScripts`) hung in Firefox.
- URLs that went to the real host: SVG `href.baseVal`, a style's text node `data`, Web Animations
  keyframes and `FontFace` sources. `blob:` URLs broke in `@import`, `importScripts` and SVG images, and
  `currentSrc` showed the proxy's. Module scripts from `blob:` URLs did not load, nor did their static
  imports of other blobs.
- Objects made from `Promise.prototype` threw inside hooked functions (Twitch loaded blank).
- Strings given to a `<script>` or `<style>` through `append()`, `prepend()`, `after()`,
  `insertAdjacentText()`, `nodeValue` and the like were not rewritten.
- A page that wraps `XMLHttpRequest` could redirect or read the runtime's own requests (TikTok), and a
  `<meta>` policy set through the `httpEquiv` property took effect.
- SVG opened as a page or frame was not rewritten (its scripts no longer run); UTF-16 pages were
  garbled; an empty `?` was dropped on the way upstream.
- What a `blob:` worker fetched was sent as if typed into the address bar (`Sec-Fetch-Site: none`),
  with no `Referer` or `Origin`: Turnstile's workers make such requests.
- Behind curl-impersonate, every request of a Firefox carried a page load's HTTP/2 stream weight.
- The `document.cookie` mirror never loaded or saved (it used the partitioned `localStorage`).
- `performance` entries listed dynamo's own requests and proxy URLs, and told everything about
  cross-origin resources.
- Conduit WebSockets were not `instanceof WebSocket`; conduit requests had no `Accept-Language`.
- Hooked functions such as `fetch` had a `.prototype`, and one realm's `Function.prototype.toString`
  showed the source of another's hooks.
- A page could tell it was proxied by reflection: hooked functions listed `name` before `length`,
  replaced constructors listed `prototype` first and lost their statics (`EventSource.OPEN`) and their
  `constructor` identity, `location`'s members had the wrong names, sources and order, a worker's hooks
  were its own properties, and a frame's runtime globals showed to its parent's key listings.
- `Function` and the other constructors dynamo stands in for accepted a prototype cycle
  (`Object.setPrototypeOf(Function, Object.create(Function))`), which the engine refuses; walking the
  chain it closed never ended.
- `DOMException` stacks and error events named the proxied URL.
- An error a native threw through one of dynamo's hooks listed the runtime's frames in its stack and
  named `client.js` as its script, which is how anti-proxy checks (Turnstile's among them) find hooks.
  Some hooks also skipped the native's brand check.
- In Firefox, refusals the runtime makes itself (history, `postMessage`, `WebSocket`, `Location`,
  `document.domain`) were worded as Chrome's, and another origin's frame answered `in`, key listings,
  property descriptors and errors unlike a real one.
- Markup and CSS: URLs that reached the browser unrewritten (SVG and MathML references, `image`, table
  `background`, `image-set()`, escaped `url()`) and several parsing differences from browsers.
- JavaScript: lexing errors that let a later `location` through, escaped names (`loc\u0061tion`),
  destructuring from `window`, class fields and methods broken by renaming.
- The two requests 0.3.0 could not account for: `<script src="data:…">` ran unrewritten (Reddit's
  imported its error reporter from the real host, and read the proxy's `location`), and
  `navigator.mediaSession` artwork named the real host (YouTube's thumbnails).

## [0.3.1] - 2026-12-21

### Added

- `new Dynamo({ webrtc: { direct: true } })`: WebRTC connections are made by the browser itself, with
  the page's own ICE servers (Google's public STUN when it names none), instead of being forced
  through the proxy's TURN server. The user's addresses are then visible to the service and its peers;
  in return the proxy needs no open UDP ports and works behind a CDN. For services such as GeForce NOW
  whose relay-only streams fail when the TURN server is not reachable.

## [0.3.0] - 2026-12-21

### Changed

- **Conduit is the default transport.** `new Dynamo()` does TLS in the browser (Epoxy over Wisp) when
  the server serves `<base>epoxy.js` (from the optional `@mercuryworkshop/epoxy-tls`, AGPL-3.0-only
  and so not bundled in this package) and the browser has SharedWorker; otherwise it uses the relay as before.
  `transport: 'auto' | 'http' | 'mux'` select the relay. The relay's curl-impersonate fingerprinting does
  not apply to conduit traffic. A request conduit cannot make (Epoxy's HTTP/2 client refuses some
  servers outright, gemini.google.com among them) is retried through the relay when it is a GET or HEAD,
  and that origin uses the relay for ten minutes.
- **Every request leaves the page in proxy form.** Subresources used to name their real host to the
  browser whenever a service worker controlled the page (`<img src="https://i.ytimg.com/…">`, stylesheets,
  scripts, fonts), so content blockers, tracking protection and the network panel saw it. Now the
  HTML rewriter always rewrites `src`/`srcset`/`href`/`poster`/`imagesrcset`/`style`, the service worker
  rewrites `url()` and `@import` in stylesheets, and the runtime does the same for what scripts set:
  element properties and attributes, `<style>` text, `style.cssText` / `setProperty` / property setters,
  `insertRule` / `replace` / `replaceSync`, Typed OM `attributeStyleMap`. Pages read back the URLs they
  wrote. `integrity` on stylesheets is dropped (the body changes). Import maps, static `import "https://…"`
  specifiers and `import()` of an absolute URL name the proxy too: a module is one instance per URL, so
  every way of naming it has to agree (Medium broke on two copies of React while only some did).
  Measured across 20 popular sites in Firefox, the browser sends nothing to a real host on 19; on the 20th
  (Reddit) one script request, and on YouTube's watch page three thumbnail requests, still name their real
  host. They reach the service worker and load; what asks for them is not found yet.

### Fixed

- `fetch(request)` lost the request's body once its URL moved to the proxy (a POST arrived empty:
  YouTube's player showed "An error occurred").
- `String(anchor)`, `attr.nodeValue` / `attr.textContent` and SVG `href.baseVal` returned the proxy URL
  instead of the real one; scripts that stringify a link and change its scheme sent the page to a
  doubly-encoded address. A proxied URL under the other scheme is now recognised as proxied.
- Brotli at quality 11 on the 1.7 MB Epoxy module blocked the server for two seconds on its first
  request; files over 256 KB use quality 6.

## [0.2.0] - 2026-12-20

The release for real-site compatibility: Roblox, Instagram, Discord, ChatGPT, YouTube, Microsoft and
Google sign-in were each walked through in a browser, and what broke was fixed.

### Added

- **Browser-fingerprint upstream.** Bot defences (Cloudflare, PerimeterX) compare a request's TLS
  handshake and HTTP/2 settings with its `User-Agent`; Node's and Epoxy's match no browser. With
  [curl-impersonate](https://github.com/lexiforest/curl-impersonate) installed (`curl_firefoxNN` /
  `curl_chromeNN` in `PATH`), the relay now sends https requests through the profile nearest the
  browser's own `User-Agent` (Firefox 161 → `curl_firefox160`, Chrome and Edge → `curl_chrome…`).
  Measured against `tls.peet.ws`: identical JA3, JA4, HTTP/2 fingerprint and header order to a direct
  Firefox. ChatGPT, which Cloudflare refused through the plain relay, loads. On by default when the
  commands are found; `impersonate: false` turns it off. Without the commands, or for a browser with no
  profile (Safari), nothing changes. The relay's private-address check still applies (the resolved
  address is pinned), redirects are never followed, bodies stream, and at most 24 `curl` processes run
  at once. Not covered: WebSocket upgrades, and the **conduit** transport (its TLS is Epoxy's).
- **WebRTC through a built-in TURN server** (`server/turn.js`, relay-only). No STUN/TURN server a page
  names is contacted and no other candidate is gathered, so the user's addresses stay home. Started by
  the first page that makes a connection. `turn: false` turns WebRTC off; `webrtc.iceServers` still
  accepts your own servers.
- `DY_IMPERSONATE=0` for the demo server, to compare the plain relay with the impersonating one.

### Fixed

**Conduit transport**
- Responses stream. They used to be buffered whole, which broke anything long-lived (video, event
  streams) and delayed everything else.
- `Set-Cookie` from the server was lost; it is now read from `rawHeaders`, where Epoxy keeps it.
- WebSocket binary frames arrive as an exact `ArrayBuffer` (or `Blob`, per `binaryType`) and sends
  accept `Blob` and typed arrays in order. Fixes the Discord gateway (`Expected array buffer`).
- The SharedWorker is fetched and named by build hash, so a new service worker never meets an old
  worker after an upgrade.

**Pages and frames**
- Sandboxed iframes: the `iframe.sandbox` property and its token list (`add`, `remove`, `toggle`,
  `replace`, `value`) are rewritten like the attribute, so frames get `allow-same-origin` and an
  emulated opaque origin.
- `srcdoc` frames start the runtime. Firefox reports the origin `"null"` there, which made the runtime
  throw before it ran; the origin now falls back to the frame's `origin`, then the document URL. This is
  what was stopping PerimeterX's iframe from working.
- Named child frames of a restricted window (`parent.frames['name']`) resolve to a same-origin child.
  Fixes Instagram's reCAPTCHA (`Blocked a frame…`).
- Cross-origin windows answer `env.view` correctly.
- `target=_top` form POSTs stay POSTs; the host used to turn them into a GET.

**Network**
- `fetch`, XHR and `EventSource` are always rewritten to proxy URLs, even when the service worker
  controls the page. Host-based blockers and tracking protection can no longer drop analytics and
  anti-bot collectors by their hostname.
- A Chromium `Request` is rebuilt only when its URL changes, so everything else about it survives.

**Fingerprint tells**
- Firefox ignores `Error.prepareStackTrace`, but has `Error.captureStackTrace`; the runtime took that
  for V8 and altered `Error.stack`. It now probes whether `prepareStackTrace` is honored. With the other
  fixes, a window-keys / prototypes / non-native-functions / `Error.stack` probe shows no difference
  between a direct and a proxied load in Chromium and Firefox.

**Diagnostics**
- A runtime that fails to start logs `[dynamo] runtime failed to start in <href> (origin, name, top, …)`
  instead of failing silently.
- With `?debug`, the service worker notes requests it let pass through uncontrolled.

### Rewriter

From the merged PRs #1 and #2 (thanks to @aerialascent):
- Object literals with `a * b`, class methods named `eval`, and calls to local `top` / `location`
  functions are no longer broken.
- `Object.create(null)` objects, `with (obj)` fall-through and renamed functions' `name` behave as
  native.
- A Proxy's traps are asked for `location` / `top` / `eval` as the page wrote them.

### Site support

What was walked through while preparing this release. "Relay" is `transport=http`, with curl-impersonate
installed; "conduit" is `transport=conduit`. Tested in headless Chromium 150 and, where noted, in Firefox 161.

| Site | Status | Notes |
|---|---|---|
| Wikipedia | Works | relay and conduit |
| YouTube | Works | search page lists results (19) on both transports; playback not re-tested in this round |
| Instagram | Works | login page renders, the form submits, reCAPTCHA frames load (confirmed in Firefox) |
| Discord | Works | login page with QR code; gateway WebSocket binary frames fixed |
| ChatGPT | Works (home) | relay with curl-impersonate and conduit load the app; the plain relay gets Cloudflare's "Just a moment…". Sending a message was not verified |
| Microsoft sign-in | Works | the account lookup returns the real answer |
| Google sign-in | Works in Firefox | fails in headless Chromium with or without these changes (environmental) |
| Roblox | Partial | login page, submit and the server's reply work (`Incorrect username or password`); PerimeterX's "Press and hold" was **not** seen to pass |
| Cloudflare-protected sites | Relay only | need curl-impersonate; conduit and the plain relay are refused |
| PerimeterX-protected sites | Not confirmed | handshake now identical to Firefox's, which let a PerimeterX site (Zillow) serve its real page to `curl-impersonate` where plain `curl` was blocked |

### Known limits

- PerimeterX's "Press and hold" was not seen to pass end to end in testing (the challenge could not be
  triggered in the test browsers); the relay's handshake is now identical to Firefox's, and the
  JavaScript surface matches a direct load.
- `curl-impersonate` costs a process per request and responses reach the page uncompressed.
- Google sign-in shows "Couldn't sign you in" in headless Chromium with or without these changes.

[0.2.0]: https://github.com/x8rr/dynamo/releases/tag/v0.2.0
