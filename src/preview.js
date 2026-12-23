// Components -> 800x372 SVG that renders the way the SwitchBot device does:
//  - white page; only black decorFrame borders draw black, any other border colour draws WHITE
//  - decorFrame with h <= 2*bw (or w <= 2*bw) is a solid rotated rect, otherwise an inset outline
//  - divider = 1 px black line through the box's vertical centre, rotated about the centre
//  - text = monospace, font-size = fontSize * 0.92, baseline at y + fontSize

const esc = (s) =>
  String(s)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');

const num = (v) => (Number.isInteger(v) ? String(v) : String(+v.toFixed(2)));
const parse = (v) => (typeof v === 'string' ? JSON.parse(v || '{}') : v || {});

export function toSvg(components) {
  const out = [];
  for (const c of components) {
    const css = parse(c.css);
    const extra = parse(c.extra);
    if (extra.visible === false) continue;
    const { x, y, w, h } = css;
    const rot = css.rotation || 0;
    const cx = x + w / 2, cy = y + h / 2;
    const tf = rot ? ` transform="rotate(${num(rot)} ${num(cx)} ${num(cy)})"` : '';
    if (c.type === 'decorFrame') {
      const bw = css.borderWidth || 1;
      const col = css.borderColor === 'black' ? '#000' : '#fff';
      if (h <= 2 * bw || w <= 2 * bw) {
        out.push(`<rect x="${num(x)}" y="${num(y)}" width="${num(w)}" height="${num(h)}" fill="${col}"${tf}/>`);
      } else {
        out.push(
          `<rect x="${num(x + bw / 2)}" y="${num(y + bw / 2)}" width="${num(w - bw)}" height="${num(h - bw)}" fill="none" stroke="${col}" stroke-width="${num(bw)}"${tf}/>`,
        );
      }
    } else if (c.type === 'divider') {
      out.push(`<line x1="${num(x)}" y1="${num(cy)}" x2="${num(x + w)}" y2="${num(cy)}" stroke="#000" stroke-width="1"${tf}/>`);
    } else if (c.type === 'text') {
      const fs = css.fontSize || 12;
      const fill = css.textColor === 'gray' ? '#777' : '#000';
      out.push(
        `<text x="${num(x)}" y="${num(y + fs)}" font-family="monospace" font-size="${num(fs * 0.92)}" fill="${fill}" xml:space="preserve"${tf}>${esc(extra.content?.text ?? '')}</text>`,
      );
    }
  }
  return `<svg xmlns="http://www.w3.org/2000/svg" width="800" height="372" viewBox="0 0 800 372">\n<rect width="800" height="372" fill="#fff"/>\n${out.join('\n')}\n</svg>\n`;
}
