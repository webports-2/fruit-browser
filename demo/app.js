'use strict';
const $ = (id) => document.getElementById(id);
const load = (key, fallback) => { try { return JSON.parse(localStorage.getItem(`fruit:${key}`)) ?? fallback; } catch { return fallback; } };
const save = (key, value) => { try { localStorage.setItem(`fruit:${key}`, JSON.stringify(value)); } catch {} };

const qs = new URLSearchParams(location.search);
const dy = new Dynamo({ debug: qs.has('debug'), transport: qs.get('transport') || undefined });
let marks = load('marks', []);
let tabs = [], current;
try { localStorage.removeItem('fruit:history'); } catch {}

// a site's own icon, fetched through this server's relay; ours if it has none
function siteIcon(src, size) {
	const box = document.createElement('i');
	box.className = 'fav';
	box.style.width = box.style.height = `${size}px`;
	box.innerHTML = icon('globe', size);
	if (src) {
		const img = new Image();
		img.alt = '';
		img.onload = () => box.replaceChildren(img);
		img.src = src.startsWith('data:') ? src : `${dy.base}r?u=${encodeURIComponent(src)}`;
	}
	return box;
}

function list(el, items) {
	el.replaceChildren(...items.map(({ url, title, fav }) => {
		const li = document.createElement('li'), b = document.createElement('button');
		b.innerHTML = '<span></span><span></span>';
		b.children[0].textContent = title;
		b.children[1].textContent = url;
		b.prepend(siteIcon(fav, el.id === 'marks' ? 26 : 18));
		b.onclick = () => go(url);
		li.append(b);
		return li;
	}));
	if (!items.length) el.innerHTML = '<li>Nothing here yet.</li>';
}

function render() {
	const tab = current;
	if (document.activeElement !== $('url')) $('url').value = tab.url;
	$('start').hidden = !!tab.frame && !tab.atHome;
	$('star').classList.toggle('on', marks.some((m) => m.url === tab.url));
	for (const t of tabs) {
		t.el.classList.toggle('on', t === tab);
		if (t.frame) t.frame.hidden = t !== tab || t.atHome;
	}
	list($('marks'), marks);
}

function visited(tab, url) {
	if (!url || url === 'about:blank') return;
	tab.url = url;
	let title = '';
	try { title = tab.frame.contentDocument.title; } catch {}
	let fav = '';
	try {
		fav = tab.frame.contentDocument.querySelector('link[rel~="icon" i][href]')?.href || new URL('/favicon.ico', url).href;
	} catch {}
	tab.fav = fav;
	tab.el.querySelector('.fav').replaceWith(siteIcon(fav, 16));
	tab.title = title || URL.parse(url)?.hostname || url;
	tab.label.textContent = tab.title;
	render();
}

function drop(tab) {
	tab.frame?.remove();
	tab.frame = tab.drive = null;
}

async function go(input, tab = current) {
	const url = dy.resolve(input);
	$('error').textContent = '';
	tab.url = url;
	try {
		await dy.ready;
		if (!tabs.includes(tab)) return;
		if (!tab.frame) {
			const el = (tab.frame = document.createElement('iframe'));
			el.hidden = true;
			$('views').append(el);
			tab.drive = dy.frame(el);
			tab.drive.onnavigate((u) => tab.frame === el && visited(tab, u));
		}
		tab.atHome = false;
		tab.drive.go(url);
		render();
	} catch (err) {
		drop(tab);
		render();
		$('error').textContent = `Fruit Browser could not start: ${err.message}`;
	}
}

function newTab() {
	const tab = { url: '', el: document.createElement('div') };
	tab.el.className = 'tab';
	tab.el.innerHTML = `<button><i class="fav" style="width:16px;height:16px">${icon('globe', 16)}</i><span>New tab</span></button><button title="Close tab">${icon('close', 14)}</button>`;
	const [pick, close] = tab.el.children;
	tab.label = pick.querySelector('span');
	pick.onclick = () => { current = tab; $('url').blur(); render(); };
	close.onclick = () => closeTab(tab);
	$('add').before(tab.el);
	tabs.push(tab);
	current = tab;
	$('url').value = '';
	render();
	$('url').focus();
}

function closeTab(tab) {
	drop(tab);
	tab.el.remove();
	const i = tabs.indexOf(tab);
	tabs.splice(i, 1);
	if (!tabs.length) return newTab();
	if (current === tab) current = tabs[Math.max(0, i - 1)];
	render();
}

const SHADES = { black: '#000', charcoal: '#161616', gray: '#333', silver: '#cfcfcf', white: '#fff' };
const isLight = (name) => name === 'silver' || name === 'white';
function theme(name) {
	if (!SHADES[name]) name = 'black';
	document.documentElement.dataset.shade = name;
	$('theme').innerHTML = icon(isLight(name) ? 'moon' : 'sun');
	for (const b of $('palette').children) b.setAttribute('aria-pressed', b.title === name);
	save('shade', name);
}
for (const [name, color] of Object.entries(SHADES)) {
	const b = Object.assign(document.createElement('button'), { type: 'button', title: name });
	b.style.background = color;
	b.onclick = () => { theme(name); $('palette').hidden = true; };
	$('palette').append(b);
}

$('find').onsubmit = (e) => { e.preventDefault(); const v = $('query').value.trim(); $('query').value = ''; if (v) go(v); };
$('bar').onsubmit = (e) => { e.preventDefault(); const v = $('url').value.trim(); $('url').blur(); if (v) go(v); };
$('back').onclick = () => current.frame?.contentWindow.history.back();
$('fwd').onclick = () => current.frame?.contentWindow.history.forward();
$('reload').onclick = () => current.frame?.contentWindow.location.reload();
$('home').onclick = () => { current.atHome = !current.atHome; render(); };
$('add').onclick = newTab;
$('full').onclick = () => (document.fullscreenElement ? document.exitFullscreen() : document.documentElement.requestFullscreen());
// tap flips dark and light; press and hold (or right-click) opens the shades
let holding, held = false;
const openPalette = () => { held = true; $('palette').hidden = false; };
$('theme').onpointerdown = () => { held = false; holding = setTimeout(openPalette, 450); };
$('theme').onpointerup = $('theme').onpointerleave = $('theme').onpointercancel = () => clearTimeout(holding);
$('theme').oncontextmenu = (e) => { e.preventDefault(); clearTimeout(holding); openPalette(); };
$('theme').onclick = () => {
	if (held) return void (held = false);
	$('palette').hidden = true;
	theme(isLight(document.documentElement.dataset.shade) ? 'black' : 'white');
};
addEventListener('pointerdown', (e) => { if (!e.target.closest('#palette, #theme')) $('palette').hidden = true; });
$('star').onclick = () => {
	const { url, title } = current;
	if (!url) return;
	const { fav } = current;
	marks = marks.some((m) => m.url === url) ? marks.filter((m) => m.url !== url) : [{ url, title: title || url, fav }, ...marks];
	save('marks', marks);
	render();
};
addEventListener('keydown', (e) => {
	if (!e.altKey) return;
	if (e.code === 'KeyT') newTab();
	else if (e.code === 'KeyW') closeTab(current);
	else if (e.code === 'KeyL') $('url').select();
	else return;
	e.preventDefault();
});

(async () => {
	theme(load('shade', 'black'));
	newTab();
	if (qs.get('url')) go(qs.get('url'));
})();
