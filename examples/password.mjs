// A password in front of everything, pages and WebSockets alike.
//   PASSWORD=hunter2 node examples/password.mjs
// Put HTTPS in front before using this anywhere but localhost.
import { createServer } from 'node:http';
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { dynamo } from 'dynamo-proxy';
import { page } from './page.mjs';

if (!process.env.PASSWORD) throw new Error('set PASSWORD');
const hash = (s) => createHash('sha256').update(s).digest();
const password = hash(process.env.PASSWORD);
const session = randomBytes(24).toString('base64url'); // restarting logs everyone out
const allowed = (req) => req.headers.cookie?.split('; ').includes(`session=${session}`);
const dy = dynamo();

const login = '<!doctype html><form method="post"><input type="password" name="p" autofocus> <button>Enter</button></form>';

createServer((req, res) => {
	if (allowed(req)) {
		if (dy.handle(req, res)) return;
		return res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }).end(page());
	}
	if (req.method !== 'POST') return res.writeHead(401, { 'content-type': 'text/html' }).end(login);
	let body = '';
	req.on('data', (c) => {
		body += c;
		if (body.length > 4096) req.destroy();
	});
	req.on('end', () => {
		if (!timingSafeEqual(hash(new URLSearchParams(body).get('p') ?? ''), password)) return res.writeHead(401, { 'content-type': 'text/html' }).end(login);
		res.writeHead(303, { location: '/', 'set-cookie': `session=${session}; Path=/; HttpOnly; SameSite=Lax` }).end();
	});
})
	.on('upgrade', (req, socket, head) => (allowed(req) && dy.upgrade(req, socket, head)) || socket.destroy())
	.listen(process.env.PORT || 8080);
