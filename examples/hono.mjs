// dynamo with Hono on Node.
//   npm i hono @hono/node-server dynamo-proxy && node examples/hono.mjs
import { Hono } from 'hono';
import { getRequestListener } from '@hono/node-server';
import { createServer } from 'node:http';
import { dynamo } from 'dynamo-proxy';
import { page } from './page.mjs';

const dy = dynamo();
const app = new Hono();
app.get('/', (c) => c.html(page()));
const hono = getRequestListener(app.fetch);

createServer((req, res) => dy.handle(req, res) || hono(req, res))
	.on('upgrade', (req, socket, head) => dy.upgrade(req, socket, head) || socket.destroy())
	.listen(process.env.PORT || 8080);
