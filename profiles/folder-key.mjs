// The image of a folder key in the bundled profiles: a folder icon with the folder's name
// below it, centered together on the key.
//
// Stream Deck's own folder key draws its icon in the middle and the title at the bottom edge,
// so the pair sits low, which shows on a 15-key Stream Deck (seen on an MK.2, 2026-12-07).
// The profiles therefore carry this image and hide Stream Deck's title.
//
// The image is SVG, drawn by Stream Deck's own SVG engine, the same one that draws every key the
// plugin sets at run time. Plain JavaScript with no imports, so scripts/build-profiles.mjs and
// scripts/make-handbook.mjs use it without a build step.

/** The plugin's folder icon (ICONS.folder in src/render/tiles.ts; a test keeps them equal). */
export const FOLDER_ICON = "M3 6.5h6.5l2 2.5H21v10.5H3Z";
/** The plugin's font (FONT in src/render/tiles.ts; a test keeps them equal). */
export const FONT = "Helvetica Neue, Helvetica, Arial, sans-serif";

const KEY = 144; // drawing size; declared at twice that, as the plugin's own keys are
const SCALE = 3; // the icon's 24-unit box drawn 72 px wide: the folder itself is 54 px
const STROKE = 1.5; // in icon units: 4.5 px, the outline Stream Deck's folder icon has
const ICON_TOP = 6.5; // the folder's extent in its 24-unit box
const ICON_BOTTOM = 19.5;
const GAP = 11; // between the icon and the top of the name's capitals
const CAP_HEIGHT = 0.72; // Helvetica's capitals per font size
const MAX_FONT = 22; // the size of the plugin's other key names (Lockdown: 21)
const MAX_TEXT_WIDTH = 124;
const CHAR_WIDTH = 0.6; // rough width of a bold Helvetica character per font size

/**
 * Where the parts go. The group runs from the top of the icon's outline to the baseline of the
 * name (folder names have no descenders but "y"), and its middle is the key's middle.
 * @param {string} title
 * @returns {{ fontSize: number, top: number, bottom: number, iconX: number, iconY: number, baseline: number }}
 */
export function folderKeyLayout(title) {
  const fontSize = Math.min(MAX_FONT, Math.floor((MAX_TEXT_WIDTH / (Math.max(1, [...title].length) * CHAR_WIDTH)) * 2) / 2);
  const iconHeight = (ICON_BOTTOM - ICON_TOP + STROKE) * SCALE;
  const height = iconHeight + GAP + fontSize * CAP_HEIGHT;
  const top = (KEY - height) / 2;
  return {
    fontSize,
    top,
    bottom: top + height,
    iconX: KEY / 2 - 12 * SCALE,
    iconY: top - (ICON_TOP - STROKE / 2) * SCALE,
    baseline: top + height,
  };
}

/**
 * The whole key as an SVG document.
 * @param {string} title
 * @returns {string}
 */
export function folderKeySvg(title) {
  const l = folderKeyLayout(title);
  const n = (/** @type {number} */ v) => Number(v.toFixed(2));
  return (
    `<svg xmlns="http://www.w3.org/2000/svg" width="${KEY * 2}" height="${KEY * 2}" viewBox="0 0 ${KEY} ${KEY}">` +
    `<rect width="${KEY}" height="${KEY}" fill="#000000"/>` +
    `<g transform="translate(${n(l.iconX)} ${n(l.iconY)}) scale(${SCALE})">` +
    `<path d="${FOLDER_ICON}" fill="none" stroke="#ffffff" stroke-width="${STROKE}" stroke-linecap="round" stroke-linejoin="round"/></g>` +
    `<text x="${KEY / 2}" y="${n(l.baseline)}" font-family="${FONT}" font-size="${l.fontSize}" font-weight="bold" fill="#ffffff" text-anchor="middle">${escapeXml(title)}</text>` +
    `</svg>\n`
  );
}

/** @type {Record<string, string>} */
const XML_ENTITIES = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&apos;" };

/** @param {string} value */
function escapeXml(value) {
  return value.replace(/[&<>"']/g, (c) => XML_ENTITIES[c] ?? c);
}
