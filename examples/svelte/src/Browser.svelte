<script>
	const dy = new window.Dynamo();
	let input = $state('');
	let frame;

	function proxied(iframe) {
		frame = dy.frame(iframe);
		frame.onnavigate((url) => (input = url));
	}

	async function go(e) {
		e.preventDefault();
		await dy.ready;
		frame.go(input);
	}
</script>

<form onsubmit={go}>
	<button type="button" onclick={() => frame.back()}>&larr;</button>
	<button type="button" onclick={() => frame.forward()}>&rarr;</button>
	<button type="button" onclick={() => frame.reload()}>&#x21bb;</button>
	<input bind:value={input} placeholder="Search or enter a URL" />
</form>
<iframe use:proxied title="proxied page"></iframe>
