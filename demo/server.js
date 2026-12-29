// node demo/server.js [port]  -> http://localhost:8080
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { extname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { dynamo } from '../server/index.js';

const port = Number(process.argv[2] || process.env.PORT || 8080);
const dy = dynamo({ allowPrivate: !!process.env.DY_ALLOW_PRIVATE, watch: true, impersonate: process.env.DY_IMPERSONATE !== '0' });
const here = fileURLToPath(new URL('.', import.meta.url));
const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.mjs': 'text/javascript', '.css': 'text/css', '.json': 'application/json', '.wasm': 'application/wasm' };

const own = ['index.html', 'app.js', 'app.css', 'icons.js'];

createServer(async (req, res) => {
	if (dy.handle(req, res)) return;
	const path = req.url.split('?')[0];
	const name = path === '/' ? 'index.html' : path.slice(1);
	try {
		if (!own.includes(name)) throw new Error('not found');
		const file = join(here, name);
		const body = await readFile(file);
		res.writeHead(200, { 'content-type': TYPES[extname(file)] || 'application/octet-stream', 'cache-control': 'no-cache' }).end(body);
	} catch {
		res.writeHead(404).end('not found');
	}
})
	.on('upgrade', (req, socket, head) => dy.upgrade(req, socket, head) || socket.destroy())
	.listen(port, () => console.log(`Fruit Browser on http://localhost:${port}/`));
