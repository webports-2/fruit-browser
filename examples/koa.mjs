// dynamo with Koa.
//   npm i koa dynamo-proxy && node examples/koa.mjs
import Koa from 'koa';
import { createServer } from 'node:http';
import { dynamo } from 'dynamo-proxy';
import { page } from './page.mjs';

const dy = dynamo();
const app = new Koa();
app.use((ctx) => {
	if (ctx.path === '/') {
		ctx.type = 'html';
		ctx.body = page();
	}
});
const koa = app.callback();

createServer((req, res) => dy.handle(req, res) || koa(req, res))
	.on('upgrade', (req, socket, head) => dy.upgrade(req, socket, head) || socket.destroy())
	.listen(process.env.PORT || 8080);
