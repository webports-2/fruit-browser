// TLS in Node itself: service workers need HTTPS anywhere but localhost.
//   TLS_KEY=key.pem TLS_CERT=cert.pem node examples/https.mjs
import { createServer } from 'node:https';
import { readFileSync } from 'node:fs';
import { dynamo } from 'dynamo-proxy';
import { page } from './page.mjs';

const dy = dynamo();

createServer({ key: readFileSync(process.env.TLS_KEY), cert: readFileSync(process.env.TLS_CERT) }, (req, res) => {
	if (dy.handle(req, res)) return;
	res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }).end(page());
})
	.on('upgrade', (req, socket, head) => dy.upgrade(req, socket, head) || socket.destroy())
	.listen(process.env.PORT || 8443);
