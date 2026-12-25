// The host page the server examples share: an address bar over a proxied iframe.
/** @param {object} [options] passed to `new Dynamo()` */
export const page = (options = {}) => {
	const base = options.base ?? '/dynamo/';
	return `<!doctype html>
<meta charset="utf-8">
<title>dynamo</title>
<style>body{margin:0;display:grid;grid-template-rows:auto 1fr;height:100vh}input{font:16px system-ui;padding:8px;width:100%;box-sizing:border-box}iframe{border:0;width:100%;height:100%}</style>
<form id="bar"><input id="url" placeholder="Search or enter a URL" autofocus></form>
<iframe id="view"></iframe>
<script src="${base}host.js"></script>
<script>
	const dy = new Dynamo(${JSON.stringify(options).replace(/</g, '\\u003c')});
	const frame = dy.frame(document.getElementById('view'));
	const input = document.getElementById('url');
	frame.onnavigate((u) => (input.value = u));
	document.getElementById('bar').onsubmit = async (e) => {
		e.preventDefault();
		await dy.ready;
		frame.go(input.value);
	};
</script>`;
};
