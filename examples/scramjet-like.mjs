// Closest to Scramjet's setup: a service worker, libcurl.js (Scramjet's default;
// remove the `conduit` option for Epoxy) and Wisp, nothing else. The server only
// moves bytes. The filter refuses every full URL, which turns off dynamo's relay
// fallback; conduit's connections are `tcp://host:port`.
//
// The price: what the browser's client cannot load (Cloudflare challenges, say)
// fails here, and one failed request sends that site to the refused relay for
// ten minutes. Use best.mjs unless the server must never see page contents.
//   npm i libcurl.js@~0.7.5 && node examples/scramjet-like.mjs
import { createServer } from 'node:http';
import { dynamo } from 'dynamo-proxy';
import { page } from './page.mjs';

const dy = dynamo({
	filter: (url) => url.protocol === 'tcp:',
	impersonate: false,
	turn: false,
});

createServer((req, res) => {
	if (dy.handle(req, res)) return;
	res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }).end(page({ conduit: { client: 'libcurl' } }));
})
	.on('upgrade', (req, socket, head) => dy.upgrade(req, socket, head) || socket.destroy())
	.listen(process.env.PORT || 8080);
