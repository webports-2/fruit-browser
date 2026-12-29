// Fruit Browser icon set, hand-drawn on a 24px grid. Lines take the text colour.
(() => {
const line = (d, w = 2.2) => `<path d="${d}" fill="none" stroke="currentColor" stroke-width="${w}" stroke-linecap="round" stroke-linejoin="round" pathLength="1"/>`;
const icons = {
	tab: line('M12 5.5v13M5.5 12h13', 2.8),
	close: line('M7 7l10 10M17 7L7 17', 2.4),
	back: line('M19 12H6M11.5 6L5.5 12l6 6'),
	forward: line('M5 12h13M12.500 6l6 6-6 6'),
	reload: line('M19 12a7 7 0 1 1-2.3-5.2') + line('M18 2.8v4.6h-4.6'),
	home: line('M4 11l8-7 8 7') + line('M6.500 10v9.500h11V10') + line('M10 19.500v-5h4v5'),
	search: line('M10.500 4.500a6 6 0 1 1 0 12 6 6 0 0 1 0-12zM15 15l5 5'),
	star: line('M12 3.500l2.600 5.300 5.900.9-4.200 4.100 1 5.800-5.300-2.800-5.300 2.800 1-5.800L3.500 9.700l5.900-.9z', 1.9),
	sun: '<circle cx="12" cy="12" r="4.500" fill="#ffc531"/>' + `<g style="color:#ff9f1c">${line('M12 2v2.500M12 19.500V22M2 12h2.500M19.500 12H22M4.900 4.900l1.800 1.800M17.300 17.300l1.800 1.800M4.900 19.100l1.800-1.800M17.300 6.700l1.800-1.800', 2)}</g>`,
	moon: '<path d="M11 3.500a8.600 8.600 0 1 0 9.500 10.800A7 7 0 0 1 11 3.500z" fill="#a78bfa"/><path d="M17.500 2.500l1 2.500 2.500 1-2.500 1-1 2.500-1-2.500-2.500-1 2.500-1z" fill="#ffd60a"/>',
	full: line('M4 9V4h5M15 4h5v5M20 15v5h-5M9 20H4v-5'),
	shrink: line('M9 4v5H4M20 9h-5V4M15 20v-5h5M4 15h5v5'),
	wall: line('M5 4.500h14a2 2 0 0 1 2 2v11a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-11a2 2 0 0 1 2-2z', 2) + line('M3.500 17l5.500-6 4.500 5 3-3 4 4', 2) + '<circle cx="15.500" cy="9" r="1.700" fill="#ffd60a"/>',
	globe: line('M12 3.500a8.500 8.500 0 1 1 0 17 8.500 8.500 0 0 1 0-17zM3.500 12h17M12 3.500c5 5 5 12 0 17-5-5-5-12 0-17', 1.7),
};
window.icon = (name, size = 20) => `<svg class="ic ic-${name}" width="${size}" height="${size}" viewBox="0 0 24 24" aria-hidden="true">${icons[name] || icons.globe}</svg>`;
window.iconNames = Object.keys(icons);
for (const el of document.querySelectorAll('[data-icon]')) el.insertAdjacentHTML('afterbegin', icon(el.dataset.icon));
})();
