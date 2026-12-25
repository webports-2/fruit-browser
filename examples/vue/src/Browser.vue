<script setup>
import { onMounted, ref, useTemplateRef } from 'vue';

const dy = new window.Dynamo();
const view = useTemplateRef('view');
const input = ref('');
let frame;

onMounted(() => {
	frame = dy.frame(view.value);
	frame.onnavigate((url) => (input.value = url));
});

async function go() {
	await dy.ready;
	frame.go(input.value);
}
</script>

<template>
	<form @submit.prevent="go">
		<button type="button" @click="frame.back()">&larr;</button>
		<button type="button" @click="frame.forward()">&rarr;</button>
		<button type="button" @click="frame.reload()">&#x21bb;</button>
		<input v-model="input" placeholder="Search or enter a URL" />
	</form>
	<iframe ref="view" title="proxied page"></iframe>
</template>
