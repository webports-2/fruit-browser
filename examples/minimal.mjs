// The smallest complete proxy.
//   node examples/minimal.mjs  ->  http://localhost:8080/
import { createServer } from 'node:http';
import { dynamo } from 'dynamo-proxy';
import { page } from './page.mjs';

const dy = dynamo();

createServer((req, res) => {
	if (dy.handle(req, res)) return;
	res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }).end(page());
})
	.on('upgrade', (req, socket, head) => dy.upgrade(req, socket, head) || socket.destroy())
	.listen(process.env.PORT || 8080);
