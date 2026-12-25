// dynamo inside an existing express app.
//   npm i express dynamo-proxy && node examples/express.mjs
import express from 'express';
import { createServer } from 'node:http';
import { dynamo } from 'dynamo-proxy';

const app = express();
const dy = dynamo({
	// on anything public, decide who may use the relay
	filter: (url, req) => !/\.internal$/.test(url.hostname),
});

app.use(dy.middleware); // /dynamo/: the built files, the relay, proxied URLs
app.get('/', (req, res) =>
	res.type('html').send(`<!doctype html>
<script src="/dynamo/host.js"></script>
<iframe id="v" style="border:0;width:100vw;height:100vh"></iframe>
<script>
	const dy = new Dynamo();
	dy.frame(document.getElementById('v')).go('https://en.wikipedia.org/');
</script>`),
);

createServer(app)
	.on('upgrade', (req, socket, head) => dy.upgrade(req, socket, head) || socket.destroy())
	.listen(8080, () => console.log('http://localhost:8080/'));
