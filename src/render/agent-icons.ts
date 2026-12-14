// Agent glyphs a user supplies (config.json `agentIcons`): simple one-color SVG files whose filled
// paths are drawn in the agent badge and behind the key, instead of ki-deck's own glyphs. ki-deck
// ships no vendor logos; this lets people put marks they may use on their own deck.
//
// A file is untrusted input. Only the viewBox and the path data are read, each checked against a
// strict grammar; nothing else from the file reaches a key. Files that would draw wrong with only
// that (transforms, clip paths, masks, other shapes, outlines only) are refused, and the key keeps
// ki-deck's own glyph.

import type { Agent } from "../bridge/sessions";

export interface Glyph {
  /** The file's viewBox: min x, min y, width, height. */
  box: [number, number, number, number];
  paths: Array<{ d: string; evenOdd: boolean }>;
}

export type GlyphResult = { glyph: Glyph } | { error: string };

const MAX_FILE = 64 * 1024;
const MAX_PATHS = 64;
/** SVG path data: commands, numbers, separators. No quotes or markup can get through. */
const PATH_DATA = /^[MmZzLlHhVvCcSsQqTtAa0-9eE.,+\-\s]+$/;
const OTHER_SHAPES = /<(circle|ellipse|rect|polygon|polyline|line|text|image|use|foreignObject)\b/i;

const attr = (attrs: string, name: string) => new RegExp(`(?:^|\\s)${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)')`, "i").exec(attrs)?.slice(1).find((v) => v !== undefined);

/** Reads the filled paths of an SVG file, or says why it cannot be used. */
export function parseGlyph(svg: string): GlyphResult {
  if (svg.length > MAX_FILE) return { error: "larger than 64 KB" };
  // Titles and definitions draw nothing; a <rect> inside a clip path is not a shape of the logo.
  const body = svg
    .replace(/<!--[\s\S]*?-->/g, "")
    .replace(/<title\b[\s\S]*?<\/title>/gi, "")
    .replace(/<defs\b[\s\S]*?<\/defs>/gi, "");
  const root = /<svg\b([^>]*)>/i.exec(body);
  if (!root) return { error: "no <svg> element" };
  const box = attr(root[1]!, "viewBox")?.trim().split(/[\s,]+/).map(Number);
  if (!box || box.length !== 4 || box.some((n) => !Number.isFinite(n)) || box[2]! <= 0 || box[3]! <= 0) return { error: "no usable viewBox" };
  if (/\btransform\s*=/i.test(body)) return { error: "uses transforms" };
  if (/\b(clip-path|mask)\s*=/i.test(body)) return { error: "uses clip paths or masks" };
  const other = OTHER_SHAPES.exec(body);
  if (other) return { error: `draws <${other[1]}> shapes; only <path> is supported` };
  const rootFillNone = attr(root[1]!, "fill")?.trim().toLowerCase() === "none";
  const paths: Glyph["paths"] = [];
  for (const m of body.matchAll(/<path\b([^>]*)>/gi)) {
    const attrs = m[1]!;
    const fill = attr(attrs, "fill")?.trim().toLowerCase();
    if (fill === "none" || (rootFillNone && fill === undefined)) continue; // an outline or an invisible frame
    const d = attr(attrs, "d")?.trim();
    if (!d) continue;
    if (!PATH_DATA.test(d) || d.length > 32 * 1024) return { error: "path data it cannot read" };
    const rule = attr(attrs, "fill-rule") ?? /fill-rule\s*:\s*evenodd/i.exec(attr(attrs, "style") ?? "")?.[0];
    paths.push({ d, evenOdd: /evenodd/i.test(rule ?? "") });
    if (paths.length > MAX_PATHS) return { error: `more than ${MAX_PATHS} paths` };
  }
  if (paths.length === 0) return { error: "no filled paths (outline icons are not supported)" };
  return { glyph: { box: box as Glyph["box"], paths } };
}

/** A glyph fitted into a `size` square centered on (cx, cy), filled with `color`. */
export function drawGlyph(g: Glyph, cx: number, cy: number, size: number, color: string, opacity: number): string {
  const [x0, y0, w, h] = g.box;
  const s = size / Math.max(w, h);
  const tx = cx - (w * s) / 2 - x0 * s;
  const ty = cy - (h * s) / 2 - y0 * s;
  return (
    `<g transform="translate(${tx.toFixed(2)} ${ty.toFixed(2)}) scale(${s.toFixed(4)})">` +
    g.paths.map((p) => `<path d="${p.d}" fill="${color}" fill-opacity="${opacity}"${p.evenOdd ? ' fill-rule="evenodd"' : ""}/>`).join("") +
    `</g>`
  );
}

let custom: Partial<Record<Agent, Glyph>> = {};

/** Sets the user's glyphs (the bridge reads them from config.json); agents left out use ki-deck's own. */
export function setAgentGlyphs(glyphs: Partial<Record<Agent, Glyph>>): void {
  custom = { ...glyphs };
}

export function customGlyph(agent: Agent): Glyph | undefined {
  return custom[agent];
}
