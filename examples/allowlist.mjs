// Only the listed sites, and their subdomains. A site's assets often live on
// other domains: list those too.
//   node examples/allowlist.mjs
import { createServer } from 'node:http';
import { dynamo } from 'dynamo-proxy';
import { page } from './page.mjs';

const ALLOWED = ['wikipedia.org', 'wikimedia.org', 'example.com'];

const dy = dynamo({
	filter: (url) => ALLOWED.some((d) => url.hostname === d || url.hostname.endsWith(`.${d}`)),
});

createServer((req, res) => {
	if (dy.handle(req, res)) return;
	res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }).end(page());
})
	.on('upgrade', (req, socket, head) => dy.upgrade(req, socket, head) || socket.destroy())
	.listen(process.env.PORT || 8080);
