const richTags = new Set([
  'A',
  'B',
  'BLOCKQUOTE',
  'BR',
  'CODE',
  'DEL',
  'DIV',
  'EM',
  'H1',
  'H2',
  'H3',
  'I',
  'LI',
  'MARK',
  'OL',
  'P',
  'PRE',
  'S',
  'SPAN',
  'STRIKE',
  'STRONG',
  'U',
  'UL',
]);
const skipTags = new Set(['IFRAME', 'NOSCRIPT', 'OBJECT', 'SCRIPT', 'STYLE', 'SVG', 'TEMPLATE']);

export function safeRichLink(value) {
  try {
    const url = new URL(value.trim());
    return ['https:', 'http:', 'mailto:'].includes(url.protocol) ? url.href : null;
  } catch {
    return null;
  }
}

export function cleanRichHtml(html, { imageSource, keepChecklist = false } = {}) {
  // Parse into an inert fragment; only pass freshly created, allowed elements
  // and validated links to Lexical. Pasted markup cannot load external assets.
  const template = document.createElement('template');
  template.innerHTML = html;
  const clean = document.implementation.createHTMLDocument('');
  let omittedImage = false;
  function append(parent, source) {
    if (source.nodeType === Node.TEXT_NODE) {
      parent.append(clean.createTextNode(source.textContent));
      return;
    }
    if (source.nodeType !== Node.ELEMENT_NODE || skipTags.has(source.tagName)) return;
    if (source.tagName === 'IMG') {
      const src = imageSource?.(source.getAttribute('src') || '');
      if (src) {
        const image = clean.createElement('img');
        image.setAttribute('src', src);
        image.setAttribute('alt', '内嵌图片');
        parent.append(image);
      } else omittedImage = true;
      return;
    }
    const link = source.tagName === 'A' ? safeRichLink(source.getAttribute('href') || '') : null;
    const tag = source.tagName === 'A' && !link ? 'SPAN' : source.tagName;
    const element = richTags.has(tag) ? clean.createElement(tag) : parent;
    if (element !== parent) parent.append(element);
    if (link) element.setAttribute('href', link);
    if (keepChecklist && tag === 'LI' && source.getAttribute('role') === 'checkbox') {
      element.style.listStyleType = 'none';
      element.append(source.getAttribute('aria-checked') === 'true' ? '☑ ' : '☐ ');
    }
    let target = element;
    const style = source.getAttribute('style') || '';
    const readStyle = (name) =>
      style
        .match(new RegExp(`(?:^|;)\\s*${name}\\s*:\\s*([^;!]+)`, 'i'))?.[1]
        .trim()
        .toLowerCase() || '';
    const weight = readStyle('font-weight');
    const decoration = readStyle('text-decoration-line') || readStyle('text-decoration');
    for (const [enabled, name] of [
      [weight === 'bold' || Number(weight) >= 600, 'strong'],
      [readStyle('font-style') === 'italic', 'em'],
      [decoration.includes('underline'), 'u'],
    ]) {
      if (!enabled) continue;
      const wrapper = clean.createElement(name);
      target.append(wrapper);
      target = wrapper;
    }
    source.childNodes.forEach((child) => append(target, child));
  }
  template.content.childNodes.forEach((child) => append(clean.body, child));
  return { clean, omittedImage };
}
