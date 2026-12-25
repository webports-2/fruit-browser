// dynamo with Fastify.
//   npm i fastify dynamo-proxy && node examples/fastify.mjs
import Fastify from 'fastify';
import { createServer } from 'node:http';
import { dynamo } from 'dynamo-proxy';
import { page } from './page.mjs';

const dy = dynamo();
// dynamo answers before Fastify sees (and parses) the request
const app = Fastify({
	serverFactory: (handler) =>
		createServer((req, res) => dy.handle(req, res) || handler(req, res)).on('upgrade', (req, socket, head) => dy.upgrade(req, socket, head) || socket.destroy()),
});

app.get('/', (req, reply) => reply.type('text/html').send(page()));
await app.listen({ port: Number(process.env.PORT || 8080) });
