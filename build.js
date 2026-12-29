// node build.js [--dev]
import { build } from 'esbuild';
import { mkdirSync, rmSync, statSync } from 'node:fs';
import { brotliCompressSync } from 'node:zlib';
import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';

const dev = process.argv.includes('--dev');
mkdirSync('dist', { recursive: true });
const common = {
	bundle: true,
	minify: !dev,
	sourcemap: dev ? 'inline' : false,
	target: ['chrome110', 'firefox115', 'safari16'],
	legalComments: 'none',
	logLevel: 'warning',
};
// conduit: the default transport, through epoxy-tls or libcurl.js (a SharedWorker, the
// service worker's adapter and the pages' side). A SharedWorker outlives a
// rebuild until every tab using it closes, so the worker's hash is part of its
// URL and name: the page and the service worker never talk to one of an older
// protocol.
await build({ ...common, entryPoints: ['src/conduit/worker.js'], outfile: 'dist/conduit-worker.js', format: 'esm', external: ['@mercuryworkshop/epoxy-tls', '@mercuryworkshop/epoxy-tls/*', 'libcurl.js', 'libcurl.js/*'] });
const conduitVersion = createHash('sha256').update(readFileSync('dist/conduit-worker.js')).digest('hex').slice(0, 12);
const conduitDefine = { __CONDUIT_VERSION__: JSON.stringify(conduitVersion) };
// the client before the service worker: its hash goes into the worker, which
// asks for client.js?v=<hash> (so the file can be cached forever)
await build({ ...common, entryPoints: ['src/client/index.js'], outfile: 'dist/client.js', format: 'iife', define: conduitDefine });
const version = createHash('sha256').update(readFileSync('dist/client.js')).digest('hex').slice(0, 12);
await Promise.all([
	build({ ...common, entryPoints: ['src/sw/index.js'], outfile: 'dist/sw.js', format: 'iife', define: { __CLIENT_VERSION__: JSON.stringify(version) } }),
	build({ ...common, entryPoints: ['src/host/index.js'], outfile: 'dist/host.js', format: 'iife', define: conduitDefine }),
	build({ ...common, entryPoints: ['src/host/index.js'], outfile: 'dist/host.mjs', format: 'esm', define: conduitDefine }),
]);
// (Epoxy, AGPL-3.0-only, is not copied here: the server serves it from node_modules)
rmSync('dist/epoxy.js', { force: true });
rmSync('dist/conduit-bridge.js', { force: true });
let total = 0;
for (const f of ['client.js', 'sw.js', 'host.js']) {
	const b = readFileSync(`dist/${f}`);
	const br = brotliCompressSync(b).length;
	total += br;
	console.log(`dist/${f.padEnd(10)} ${(statSync(`dist/${f}`).size / 1024).toFixed(1).padStart(6)} KB  ${(br / 1024).toFixed(1).padStart(5)} KB brotli`);
}
console.log(`total ${(total / 1024).toFixed(1)} KB brotli`);
