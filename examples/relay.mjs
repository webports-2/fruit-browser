// Everything goes through the server: the browser's HTTP cache works, `filter`
// sees full URLs, and with curl-impersonate in PATH sites see a real browser.
// The server can read all traffic.
//   node examples/relay.mjs
import { createServer } from 'node:http';
import { dynamo } from 'dynamo-proxy';
import { page } from './page.mjs';

const dy = dynamo();

createServer((req, res) => {
	if (dy.handle(req, res)) return;
	res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }).end(page({ transport: 'auto' }));
})
	.on('upgrade', (req, socket, head) => dy.upgrade(req, socket, head) || socket.destroy())
	.listen(process.env.PORT || 8080);
