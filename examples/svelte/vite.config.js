import { defineConfig } from 'vite';
import { svelte } from '@sveltejs/vite-plugin-svelte';
import { dynamo } from 'dynamo-proxy';

// dynamo inside Vite's own server, for `npm run dev` and `npm run preview`.
// For production, serve dist/ from your own server (see ../express.mjs).
function dynamoProxy() {
	const attach = (server) => {
		const dy = dynamo();
		server.middlewares.use(dy.middleware);
		// (no socket.destroy() here: Vite's own WebSocket shares this server)
		server.httpServer?.on('upgrade', (req, socket, head) => dy.upgrade(req, socket, head));
	};
	return { name: 'dynamo', configureServer: attach, configurePreviewServer: attach };
}

export default defineConfig({ plugins: [svelte(), dynamoProxy()] });
