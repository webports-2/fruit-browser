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
const JUICE = ['#ff4d6d', '#ff9f1c', '#ffd60a', '#70e000', '#9d4edd'];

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

// juice droplets that fly out from a point
function burst(at, count = 14, reach = 70) {
	if (still.matches) return;
	let { x, y } = at;
	if (at instanceof Element) {
		const r = at.getBoundingClientRect();
		x = r.left + r.width / 2;
		y = r.top + r.height / 2;
	}
	for (let i = 0; i < count; i++) {
		const d = document.createElement('i');
		d.className = 'drop';
		d.style.cssText = `left:${x}px;top:${y}px;background:${JUICE[i % JUICE.length]}`;
		document.body.append(d);
		const a = (i / count) * Math.PI * 2 + Math.random() * .5, r = reach * (.6 + Math.random() * .6);
		const dx = Math.cos(a) * r, dy = Math.sin(a) * r;
		d.animate([
			{ transform: 'translate(-50%,-50%) scale(1.3)', opacity: 1 },
			{ transform: `translate(${dx}px,${dy}px) scale(1)`, opacity: 1, offset: .6 },
			{ transform: `translate(${dx}px,${dy + reach * .5}px) scale(0)`, opacity: 0 },
		], { duration: 650 + Math.random() * 250, easing: 'cubic-bezier(.2,.7,.4,1)' }).finished.then(() => d.remove());
	}
}

// new theme spreads out in a circle from whatever was tapped
function reveal(from, name) {
	if (still.matches) return theme(name);
	if (!document.startViewTransition) { theme(name); return void skyShow(isLight(name)); }
	const r = from.getBoundingClientRect(), x = r.left + r.width / 2, y = r.top + r.height / 2;
	const end = Math.hypot(Math.max(x, innerWidth - x), Math.max(y, innerHeight - y));
	let sky;
	const change = () => { theme(name); sky = skyShow(isLight(name)); };
	document.startViewTransition(change).ready.then(() => document.documentElement.animate(
		{ clipPath: [`circle(0 at ${x}px ${y}px)`, `circle(${end}px at ${x}px ${y}px)`] },
		{ duration: 900, easing: 'ease-in-out', pseudoElement: '::view-transition-new(root)' }));
}

// a big sun rises (or a moon with stars) while the colours change
function skyShow(light) {
	document.getElementById('skyshow')?.remove();
	const box = Object.assign(document.createElement('div'), { id: 'skyshow' });
	box.innerHTML = `<b>${icon(light ? 'sun' : 'moon', 150)}</b>`;
	for (let i = 0; i < 22; i++) {
		const s = document.createElement('i');
		s.style.cssText = `left:${Math.random() * 100}%;top:${Math.random() * 75}%;animation-delay:${Math.random() * .5}s;background:${light ? '#ffb000' : '#fff3a0'}`;
		box.append(s);
	}
	document.body.append(box);
	setTimeout(() => box.remove(), 1600);
	return box;
}

// little sparks while typing
let lastSpark = 0;
addEventListener('input', (e) => {
	if (!e.target.matches('#url, #query') || performance.now() - lastSpark < 90) return;
	lastSpark = performance.now();
	const r = e.target.getBoundingClientRect();
	const ctx = document.createElement('canvas').getContext('2d');
	ctx.font = getComputedStyle(e.target).font;
	burst({ x: Math.min(r.right, r.left + ctx.measureText(e.target.value).width), y: r.top + r.height / 2 }, 4, 18);
});

// one-off moves when a toolbar button is pressed
const MOVES = {
	add: [{ rotate: '0deg' }, { rotate: '180deg', scale: 1.5 }, { rotate: '360deg' }],
	back: [{ translate: '0' }, { translate: '-9px' }, { translate: '0' }],
	fwd: [{ translate: '0' }, { translate: '9px' }, { translate: '0' }],
	reload: [{ rotate: '0deg' }, { rotate: '360deg' }],
	home: [{ translate: '0 0' }, { translate: '0 -8px' }, { translate: '0 0' }, { translate: '0 -3px' }, { translate: '0 0' }],
	full: [{ scale: 1 }, { scale: 1.45 }, { scale: 1 }],
};
for (const [id, frames] of Object.entries(MOVES)) {
	$(id).addEventListener('click', () => { if (!still.matches) $(id).querySelector('svg')?.animate(frames, { duration: 450, easing: 'ease-out' }); });
}
addEventListener('fullscreenchange', () => { $('full').innerHTML = icon(document.fullscreenElement ? 'shrink' : 'full'); });

// shortcuts tilt toward the pointer
$('marks').addEventListener('pointermove', (e) => {
	const b = e.target.closest('button');
	if (!b || still.matches) return;
	const r = b.getBoundingClientRect();
	b.style.transform = `perspective(300px) rotateY(${((e.clientX - r.left) / r.width - .5) * 24}deg) rotateX(${(.5 - (e.clientY - r.top) / r.height) * 24}deg)`;
});
$('marks').addEventListener('pointerout', (e) => { const b = e.target.closest('button'); if (b) b.style.transform = ''; });

// title letters drop in one by one; tap a letter to make it hop
{
	const h1 = document.querySelector('#start h1'), text = h1.textContent;
	h1.setAttribute('aria-label', text);
	h1.replaceChildren(...[...text].map((c, i) => {
		const s = document.createElement('span');
		s.textContent = c === ' ' ? '\u00a0' : c;
		s.setAttribute('aria-hidden', 'true');
		s.style.setProperty('--i', i);
		s.onclick = () => {
			s.animate([{ translate: '0 0' }, { translate: '0 -22px', rotate: '-12deg' }, { translate: '0 0' }], { duration: 450, easing: 'ease-out' });
			burst(s, 8, 40);
		};
		return s;
	}));
}

// tap the start page for a splash of juice
$('start').addEventListener('pointerdown', (e) => {
	if (!e.target.closest('button, input, form, h1')) burst({ x: e.clientX, y: e.clientY }, 12, 55);
});

// ripple under every button press
addEventListener('pointerdown', (e) => {
	const b = e.target.closest('button');
	if (!b || still.matches || b.closest('#palette, #walls')) return;
	const r = b.getBoundingClientRect(), size = Math.max(r.width, r.height) * 2;
	const wave = document.createElement('i');
	wave.className = 'ripple';
	wave.style.cssText = `left:${r.left}px;top:${r.top}px;width:${r.width}px;height:${r.height}px;border-radius:${getComputedStyle(b).borderRadius}`;
	const dot = document.createElement('i');
	dot.style.cssText = `left:${e.clientX - r.left - size / 2}px;top:${e.clientY - r.top - size / 2}px;width:${size}px;height:${size}px`;
	wave.append(dot);
	document.body.append(wave);
	dot.animate([{ transform: 'scale(0)', opacity: .3 }, { transform: 'scale(1)', opacity: 0 }], 500).finished.then(() => wave.remove());
});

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

function newTab() {
	const tab = { url: '', el: document.createElement('div') };
	tab.el.className = 'tab';
	tab.el.innerHTML = `<button><i class="fav" style="width:16px;height:16px">${icon('globe', 16)}</i><span>New tab</span></button><button title="Close tab">${icon('close', 14)}</button>`;
	const [pick, close] = tab.el.children;
	tab.label = pick.querySelector('span');
	pick.onclick = () => { current = tab; $('url').blur(); render(); };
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
	b.onclick = () => { reveal(b, name); $('palette').hidden = true; };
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
	reveal($('theme'), isLight(document.documentElement.dataset.shade) ? 'black' : 'white');
};
addEventListener('pointerdown', (e) => { if (!e.target.closest('#palette, #theme')) $('palette').hidden = true; });
$('star').onclick = () => {
	const { url, title } = current;
	if (!url) return;
	const { fav } = current;
	marks = marks.some((m) => m.url === url) ? marks.filter((m) => m.url !== url) : [{ url, title: title || url, fav }, ...marks];
	save('marks', marks);
	if (marks.some((m) => m.url === url)) burst($('star'), 10, 34);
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
