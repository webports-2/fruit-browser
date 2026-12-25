// Re-submitting a form that a navigation handler cancelled: the Navigation
// API hands over the entry list (`NavigateEvent.formData`) but no way to
// resume the request, so the POST is built again in `doc`.

/**
 * Navigate the window of `doc` to `action` with `formData` as a POST body.
 * `action` goes through `form.action`, so a document that rewrites it gets
 * the real URL. Files make the body multipart whatever the source form said.
 * @param {Document} doc
 * @param {string} action
 * @param {FormData} formData
 * @param {string} [enctype]
 */
export function postForm(doc, action, formData, enctype) {
	const win = doc.defaultView;
	const f = doc.createElement('form');
	f.method = 'post';
	f.action = action;
	f.style.display = 'none';
	let files = false;
	for (const [k, v] of formData) {
		const i = doc.createElement('input');
		i.name = k;
		if (typeof v === 'string') {
			i.type = 'hidden';
			i.value = v;
		} else {
			files = true;
			i.type = 'file';
			const dt = new win.DataTransfer();
			dt.items.add(v);
			i.files = dt.files;
		}
		f.appendChild(i);
	}
	// (a field named "enctype" shadows the property, not the attribute)
	if (files) f.setAttribute('enctype', 'multipart/form-data');
	else if (enctype) f.setAttribute('enctype', enctype);
	doc.documentElement.appendChild(f);
	// a field named "submit" or "remove" hides the form's method of that name
	win.HTMLFormElement.prototype.submit.call(f);
	win.Element.prototype.remove.call(f);
}
