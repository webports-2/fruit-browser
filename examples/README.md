# Examples

From a clone of this repository, run `npm install && npm run build` once. Service workers need
`localhost` or HTTPS.

## Plain HTML

`node examples/html/server.mjs`, then open http://localhost:8080/.

- [`minimal.html`](html/minimal.html): One iframe, one URL
- [`address-bar.html`](html/address-bar.html): Address bar with back, forward and reload
- [`tabs.html`](html/tabs.html): Several tabs
- [`search.html`](html/search.html): Your own search engine
- [`deep-link.html`](html/deep-link.html): Open the URL given in `?url=`
- [`module.html`](html/module.html): Load the API as an ES module
- [`new-tab.html`](html/new-tab.html): Full page, no iframe
- [`libcurl.html`](html/libcurl.html): Use libcurl.js instead of Epoxy
- [`relay.html`](html/relay.html): Use the relay instead of conduit
- [`xor.html`](html/xor.html): Obfuscated proxied URLs
- [`debug.html`](html/debug.html): See why requests fail

The pages share one origin, so they share one service worker. Keep only one of them open at a time
when their `new Dynamo()` options differ.

## Frameworks

Each folder is its own project: `cd examples/react && npm install && npm run dev`.

| Folder | What it shows |
|---|---|
| [`react/`](react) | Vite, with a `useDynamo()` hook |
| [`vue/`](vue) | Vite, single-file component |
| [`svelte/`](svelte) | Vite, Svelte 5 |
| [`next/`](next) | Next.js with a custom server |

## Servers

Run with `node examples/<file>` (port 8080, or `PORT`).

| File | What it shows |
|---|---|
| [`minimal.mjs`](minimal.mjs) | The smallest complete proxy |
| [`best.mjs`](best.mjs) | **Recommended**: conduit, relay fallback, WebRTC |
| [`relay.mjs`](relay.mjs) | Relay only: HTTP cache, full-URL filtering |
| [`scramjet-like.mjs`](scramjet-like.mjs) | Service worker, libcurl.js and Wisp only |
| [`password.mjs`](password.mjs) | Login before anything can be used |
| [`allowlist.mjs`](allowlist.mjs) | Restrict destinations |
| [`base-path.mjs`](base-path.mjs) | Serve under `/web/` |
| [`https.mjs`](https.mjs) | TLS without a reverse proxy |
| [`express.mjs`](express.mjs) | Express (`npm i express`) |
| [`fastify.mjs`](fastify.mjs) | Fastify (`npm i fastify`) |
| [`koa.mjs`](koa.mjs) | Koa (`npm i koa`) |
| [`hono.mjs`](hono.mjs) | Hono (`npm i hono @hono/node-server`) |

Apart from `password.mjs` and `allowlist.mjs`, these are open proxies. Read
[access control](../docs/server.md#access-control) before exposing one.
