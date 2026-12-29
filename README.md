> [!CAUTION]
> **Dynamo is in Alpha.** The API works and the benchmark scores are real, but expect
> breaking changes and rough edges. Bug reports and pull requests welcome.

<h1 align=center>dynamo</h1>

The best rewriter engine on the internet! Dynamo is a service-worker web proxy engine that is small, fast, and faithful to the web platform.

## What makes Dynamo so good?
- **169 / 169** web-platform fidelity checks and **0 / 80** escape vectors on
  [powerMouse's benchmark battery](https://github.com/Fracital/powerMouse/tree/master/bench)
  (the best published proxy, STomp, is at 159 / 169; Scramjet 120; Ultraviolet 90)
- **~63 KB** brotli shipped to the browser, all of it (Scramjet: 861 KB, STomp: 2.7 MB)
- **~350 MB/s** JavaScript rewriting on the bench's 15 MB script corpus
  (Scramjet 3.0: 65 MB/s, Ultraviolet: 12 MB/s), with every output still parsing
- no WebAssembly, no TLS in JavaScript, no AST, no dependencies at run time

> TL;DR: Dynamo has perfect fidelity benchmarks, 0 leaks, and it's also tiny and fast (63 kb, 350mb/s rewriting speed)

```js
// server
import { dynamo } from 'dynamo-proxy';
const dy = dynamo();
http.createServer((req, res) => dy.handle(req, res) || app(req, res))
	.on('upgrade', (req, socket, head) => dy.upgrade(req, socket, head) || socket.destroy());
```

```html
<!-- page -->
<script src="/dynamo/host.js"></script>
<iframe id="view"></iframe>
<script>
	const dy = new Dynamo();
	dy.frame(document.getElementById('view')).go('https://example.com');
</script>
```

That's the whole integration. `demo/` has a small browser UI: `node build.js && node demo/server.js`.
[`examples/`](examples) has plain HTML, React, Vue, Svelte, Next.js and server setups.

## Why it's different

Every other proxy rewrites every URL it can find in HTML, CSS and JavaScript, and then hooks every
getter in the DOM to hide what it did. dynamo starts from a different observation: **a service worker
already sees every request a controlled page makes**, cross-origin ones included. So:

- **URLs stay as the page wrote them.** Proxied pages live at
  `/dynamo/~/https:example.com/real/path?real=query#frag`: only the origin is encoded (optionally
  xor-obfuscated with `codec: 'xor'`), so relative URLs, `..`, GET forms and fragments resolve
  correctly in the browser itself. Subresource URLs, CSS, `srcset`, import specifiers and import maps
  are never rewritten; getters return real values because they were never changed.
- **The JavaScript rewriter only touches what can't be done any other way**: `location`, `top`, direct
  `eval`, `import.meta`, `postMessage` (so the browser attributes messages to the right realm), and
  computed member access (`x[k]` on anything: minified and obfuscated code holds windows in variables
  and builds names at run time). It doesn't parse: V8's own regex engine jumps between quotes,
  slashes, brackets and those names, and the few context questions (is this `/` a regex? is this `location` an
  object key?) look backwards over recorded string/comment spans. Scripts that need nothing come back as
  the same string. Every edit is reversible, so `script.textContent` reads back the original.
- **HTML is rewritten as a stream, byte-for-byte.** Only navigation targets (`a`/`form`/`iframe`/…),
  inline scripts, `on*` handlers and `srcdoc` change. Legacy encodings are preserved by working on bytes.
- **The network is the browser's.** The relay is an HTTP endpoint the service worker calls with normal
  `fetch()`: upstream `Cache-Control`/`ETag`/`Content-Encoding` come back as real headers, so the
  browser's own HTTP cache, revalidation and native decompression do the work. Over HTTP/2 or HTTP/3
  everything multiplexes on one connection; when the relay is reached over HTTP/1.1 (six connections
  per host), the service worker notices and moves overflow onto one multiplexed WebSocket
  (`server/mux.js`, decompressed natively with `DecompressionStream`). Upstream, the relay speaks
  HTTP/2 to servers that offer it, one connection per origin. Page WebSockets are spliced as raw
  sockets after the upstream handshake (no frame parsing anywhere).

What the runtime does emulate, it emulates properly: location and document URLs, `origin`,
`top`/`parent`/`frameElement`/`opener` with a cross-origin membrane, `postMessage` origins and sources,
per-origin storage partitions (keyed by top-level site like Chrome), a cookie jar with SameSite/Secure/
`__Host-` rules, CORS (preflights included), `Origin`/`Referer`/`Sec-Fetch-*`/client hints, redirects
with real `response.url`/`redirected`/`type`, workers (blob and module included), blob URL origins,
history and the Navigation API, `Function.prototype.toString` of everything it hooks, and stack traces.

## Benchmarks

Measured with [powerMouse's harness](https://github.com/Fracital/powerMouse/tree/master/bench) on an
AMD Ryzen 7 5800X3D, Chrome 160, through its fidelity battery and offline rewriter scenario. dynamo's
adapter is in `bench/contender/`.

| | dynamo | STomp* | Scramjet | Ultraviolet | powerMouseV1 |
|---|---|---|---|---|---|
| fidelity checks equal to native (of 169) | **169** | 159 | 120 | 90 | 36 |
| escape vectors leaked (of 80) | **0** | 0 | 2 | 10 | 37 |
| rewriter alone, MB/s (same machine) | **~345–445** | 62* | 65 | 12 | 258† |
| shipped to the browser, brotli | **63 KB** | 2,712 KB | 861 KB | 702 KB | 1 KB‡ |

\* STomp's numbers are from powerMouse's published RESULTS.md (a different machine); the others ran here.
† powerMouseV1's "rewriter" is a single string replace that parses nothing.
‡ powerMouseV1 rewrites on its server.

`node bench/rewrite-speed.mjs <corpus-dir> <powerMouse>/bench/lib/scripts.mjs` reproduces the rewriter
numbers; `bench/contender/` plugs dynamo into the full harness.

Real sites checked by hand while building: YouTube (watch pages play, MSE/SABR streaming), GitHub
(Turbo navigation), Reddit (including its JS challenge), Wikipedia, Discord's login, Twitch (UI, chat
over WebSocket, GraphQL, video playback), Google's homepage.

## Documentation

| | |
|---|---|
| [Getting started](docs/getting-started.md) | install, a minimal server and page, Express |
| [Page API](docs/page-api.md) | `new Dynamo()` options, frames, navigation |
| [Server](docs/server.md) | `dynamo()` options, access control, routes |
| [Transports](docs/transports.md) | conduit and the relay, TLS fingerprints, WebSockets, WebRTC |
| [Deployment](docs/deployment.md) | HTTPS, reverse proxies, security, capacity |
| [Troubleshooting](docs/troubleshooting.md) | debugging, common problems, known limitations |
| [How it works](docs/how-it-works.md) | architecture and development |

> [!WARNING]
> Out of the box the server is an open proxy. Read [access control](docs/server.md#access-control)
> before exposing it.

## License

MIT
