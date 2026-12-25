// The recommended setup: conduit (the default), with the relay behind it for the
// sites conduit cannot load. Also install, on the server:
//   - @mercuryworkshop/epoxy-tls (conduit needs it)
//   - curl-impersonate in PATH (relay requests then look like a real browser)
// and set EXTERNAL_IP to the public address, for WebRTC.
//   EXTERNAL_IP=203.0.113.7 node examples/best.mjs
import { createServer } from 'node:http';
import { dynamo } from 'dynamo-proxy';
import { page } from './page.mjs';

const dy = dynamo({ turn: { externalIp: process.env.EXTERNAL_IP } });

createServer((req, res) => {
	if (dy.handle(req, res)) return;
	res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }).end(page());
})
	.on('upgrade', (req, socket, head) => dy.upgrade(req, socket, head) || socket.destroy())
	.listen(process.env.PORT || 8080);
