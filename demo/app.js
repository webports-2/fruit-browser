'use strict';
const $ = (id) => document.getElementById(id);
const load = (key, fallback) => { try { return JSON.parse(localStorage.getItem(`fruit:${key}`)) ?? fallback; } catch { return fallback; } };
const save = (key, value) => { try { localStorage.setItem(`fruit:${key}`, JSON.stringify(value)); } catch {} };

const qs = new URLSearchParams(location.search);
const dy = new Dynamo({ debug: qs.has('debug'), transport: qs.get('transport') || undefined });
let marks = load('marks', []);
let tabs = [], current;
try { localStorage.removeItem('fruit:history'); } catch {}

/* ---------- motion ---------- */
const still = matchMedia('(prefers-reduced-motion: reduce)');
const EASE = 'cubic-bezier(.2,.9,.3,1.2)';
const loader = Object.assign(document.createElement('div'), { id: 'loader' });
document.querySelector('header').append(loader);
function progress() {
	const on = !!current?.loading && !current.atHome;
	loader.classList.toggle('on', on);
	$('reload').classList.toggle('spin', on);
}
function busy(tab, on) {
	clearTimeout(tab.timer);
	tab.loading = on;
	tab.el.classList.toggle('loading', on);
	if (on) tab.timer = setTimeout(() => busy(tab, false), 20000);
	progress();
}

function leave(el) {
	if (still.matches) return el.remove();
	el.classList.add('closing');
	el.animate([{ flexBasis: `${el.offsetWidth}px`, minWidth: 0 }, { flexBasis: '0px', minWidth: 0, padding: 0, margin: 0, opacity: 0 }], { duration: 200, easing: 'ease-in', fill: 'forwards' })
		.finished.then(() => el.remove());
}

// title letters drop in one by one; tap a letter to make it hop
{
	const h1 = document.querySelector('#start h1'), text = h1.textContent;
	h1.setAttribute('aria-label', text);
	h1.replaceChildren(...[...text].map((c, i) => {
		const s = document.createElement('span');
		s.textContent = c === ' ' ? '\u00a0' : c;
		s.setAttribute('aria-hidden', 'true');
		s.style.setProperty('--i', i);
		return s;
	}));
}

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
	const key = JSON.stringify(items);
	if (el.dataset.key === key) return;
	el.dataset.key = key;
	el.replaceChildren(...items.map(({ url, title, fav }, i) => {
		const li = document.createElement('li'), b = document.createElement('button');
		b.innerHTML = '<span></span><span></span>';
		b.children[0].textContent = title;
		b.children[1].textContent = url;
		b.prepend(siteIcon(fav, el.id === 'marks' ? 26 : 18));
		b.onclick = () => go(url);
		li.append(b);
		li.style.setProperty('--i', i);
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
	keep();
	progress();
	playWall();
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
	busy(tab, false);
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
			el.addEventListener('load', () => busy(tab, false));
		}
		tab.atHome = false;
		busy(tab, true);
		tab.drive.go(url);
		render();
	} catch (err) {
		drop(tab);
		render();
		$('error').textContent = `Fruit Browser could not start: ${err.message}`;
	}
}

// open tabs are remembered between visits
var restoring; // var: used before this line runs
function keep() {
	if (restoring) return;
	save('tabs', { at: tabs.indexOf(current), list: tabs.map(({ url, title, fav, atHome }) => ({ url, title, fav, atHome })) });
}

// a restored tab only loads its page once you look at it
function wake(tab) {
	if (!tab.frame && !tab.loading && tab.url && !tab.atHome) go(tab.url, tab);
}

function restore() {
	const saved = load('tabs', null);
	if (!saved?.list?.length) return newTab();
	restoring = true;
	for (const data of saved.list) {
		newTab();
		Object.assign(current, data);
		if (!data.url) continue;
		current.label.textContent = data.title || URL.parse(data.url)?.hostname || data.url;
		current.el.querySelector('.fav').replaceWith(siteIcon(data.fav, 16));
	}
	current = tabs[saved.at] || tabs[0];
	restoring = false;
	$('url').blur();
	$('url').value = current.url;
	render();
	wake(current);
}

function newTab() {
	const tab = { url: '', el: document.createElement('div') };
	tab.el.className = 'tab';
	tab.el.innerHTML = `<button><i class="fav" style="width:16px;height:16px">${icon('globe', 16)}</i><span>New tab</span></button><button title="Close tab">${icon('close', 14)}</button>`;
	const [pick, close] = tab.el.children;
	tab.label = pick.querySelector('span');
	pick.onclick = () => { current = tab; $('url').blur(); render(); wake(tab); };
	close.onclick = () => closeTab(tab);
	$('add').before(tab.el);
	if (still.matches === false) tab.el.animate([{ flexBasis: '0px', minWidth: 0, padding: 0, opacity: 0 }, {}], { duration: 260, easing: EASE });
	tabs.push(tab);
	current = tab;
	$('url').value = '';
	render();
	$('url').focus();
}

function closeTab(tab) {
	drop(tab);
	leave(tab.el);
	const i = tabs.indexOf(tab);
	tabs.splice(i, 1);
	if (!tabs.length) return newTab();
	if (current === tab) current = tabs[Math.max(0, i - 1)];
	render();
	wake(current);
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
	b.style.setProperty('--i', $('palette').children.length);
	$('palette').append(b);
}

$('find').onsubmit = (e) => { e.preventDefault(); const v = $('query').value.trim(); $('query').value = ''; if (v) go(v); };
$('bar').onsubmit = (e) => { e.preventDefault(); const v = $('url').value.trim(); $('url').blur(); if (v) go(v); };
$('back').onclick = () => current.frame?.contentWindow.history.back();
$('fwd').onclick = () => current.frame?.contentWindow.history.forward();
$('reload').onclick = () => {
	if (!current.frame) return;
	busy(current, true);
	current.frame.contentWindow.location.reload();
};
$('home').onclick = () => { current.atHome = !current.atHome; render(); wake(current); };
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
	restore();
	if (qs.get('url')) {
		if (current.url) newTab();
		go(qs.get('url'));
	}
})();

/* ---------- wallpapers from GitHub ---------- */
const REPO = 'webports-2/wallpaper-v4';
let files = ['default.mp4', '33A56.mp4', 'Skello.mp4', 'blue-ribbon.jpg', 'clouds-vivid.mp4', 'first-fall-day-in-forest.1920x1080.mp4', 'fruit-55.mp4', 'green.mp4', 'japanese-spring.3840x2160.mp4', 'katana-among-cherry-blossoms.mp4', 'koi-pond.mp4', 'phantom-blade-zero-warrior-in-the-rain.1920x1080.mp4', 'swaying-leaves.mp4'];
var media; // var: render() runs before this line
let wall = load('wall', 'default.mp4');

const nice = (f) => (f === '33A56.mp4' ? 'Wallpaper 33A56' : f.replace(/\.\w+$/, '').replace(/\.\d+x\d+$/, '').replace(/-/g, ' ').replace(/^./, (c) => c.toUpperCase()));

// only run the video while the start page is showing
function playWall() {
	if (media?.tagName !== 'VIDEO') return;
	if ($('start').hidden || still.matches || document.hidden) media.pause();
	else media.play().catch(() => {});
}
document.addEventListener('visibilitychange', playWall);

function setWall(file) {
	wall = file;
	save('wall', file);
	media?.remove();
	media = null;
	$('views').classList.toggle('walled', !!file);
	for (const b of $('walls').children) b.setAttribute('aria-pressed', b.dataset.file === file);
	if (!file) return;
	const video = /\.(mp4|webm)$/i.test(file);
	const el = (media = document.createElement(video ? 'video' : 'img'));
	el.id = 'wall';
	if (video) Object.assign(el, { muted: true, loop: true, playsInline: true, preload: 'auto' });
	else el.alt = '';
	el.addEventListener(video ? 'loadeddata' : 'load', () => el.classList.add('ready'));
	const name = encodeURIComponent(file);
	// CDN first; GitHub itself if the CDN refuses (very large files)
	el.onerror = () => { el.onerror = null; el.src = `https://raw.githubusercontent.com/${REPO}/main/${name}`; playWall(); };
	el.src = `https://cdn.jsdelivr.net/gh/${REPO}@main/${name}`;
	$('views').prepend(el);
	playWall();
}

function listWalls() {
	$('walls').replaceChildren(...[...files, ''].map((file, i) => {
		const b = Object.assign(document.createElement('button'), { type: 'button', textContent: file ? nice(file) : 'No wallpaper' });
		b.dataset.file = file;
		b.style.setProperty('--i', i);
		b.setAttribute('aria-pressed', file === wall);
		b.onclick = () => { setWall(file); $('walls').hidden = true; if (current.frame && !current.atHome) { current.atHome = true; render(); } };
		return b;
	}));
}

const wallButton = Object.assign(document.createElement('button'), { type: 'button', id: 'wallpick', title: 'Wallpapers', innerHTML: icon('wall') });
$('theme').before(wallButton);
document.body.append(Object.assign(document.createElement('div'), { id: 'walls', hidden: true }));
wallButton.onclick = () => { $('walls').hidden = !$('walls').hidden; };
addEventListener('pointerdown', (e) => { if (!e.target.closest('#walls, #wallpick')) $('walls').hidden = true; });
listWalls();
setWall(wall);

// pick up files added to the repo later
fetch(`https://api.github.com/repos/${REPO}/contents/`)
	.then((r) => (r.ok ? r.json() : Promise.reject()))
	.then((all) => {
		const found = all.map((f) => f.name).filter((n) => /\.(mp4|webm|jpe?g|png|webp|gif)$/i.test(n));
		if (found.length) { files = found; listWalls(); }
	})
	.catch(() => {});

addEventListener('fullscreenchange', () => { $('full').innerHTML = icon(document.fullscreenElement ? 'shrink' : 'full'); });
