// node demo/server.js [port]  -> http://localhost:8080
import { createServer } from 'node:http';
import { readFileSync } from 'node:fs';
import { dynamo } from '../server/index.js';

const port = Number(process.argv[2] || process.env.PORT || 8080);
const dy = dynamo({ allowPrivate: !!process.env.DY_ALLOW_PRIVATE, watch: true, impersonate: process.env.DY_IMPERSONATE !== '0' });
const page = new URL('./index.html', import.meta.url);

createServer((req, res) => {
	if (dy.handle(req, res)) return;
	const path = req.url.split('?')[0];
	if (path === '/' || path === '/index.html') {
		res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-cache' });
		return res.end(readFileSync(page));
	}
	res.writeHead(404).end('not found');
})
	.on('upgrade', (req, socket, head) => dy.upgrade(req, socket, head) || socket.destroy())
	.listen(port, () => console.log(`dynamo demo on http://localhost:${port}/`));
