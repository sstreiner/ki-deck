// ki-deck's colors and the color math the keys and the activity report share, so the report
// shows the same red, green, blue and magenta as the deck.
//
// Built in OKLCH (perceptual lightness L, chroma C, hue H), written as hex because SVG keys and
// the report take hex. The rules (checked in test/design.test.ts):
// - One hue, one meaning. State hues and agent hues sit at least 25 degrees apart: red 25 (needs
//   you), Claude orange 52, amber 83 (needs you?), green 148 (done, allow), teal 185 (deck),
//   Copilot cyan 225, blue 262 (working), Kiro violet 292, magenta 335 (ungated).
// - Equally vivid: every key color sits at 98 % of the most chroma sRGB allows at its L and H,
//   so none looks paler than the others on the LCD.
// - Equally bright where the text is the same: the white-text keys (red, blue, magenta) share
//   L 0.57; the dark-text keys (green 0.716, amber 0.84) are light enough that near-black text
//   reads clearly better on them than white.
// - Small text keeps 4.5:1 WCAG on its key, over the whole gradient and with its opacity.
export const COLORS = {
  red: "#de0e27", //       oklch(0.571 0.227 25)   Needs you, Deny
  magenta: "#c60daf", //   oklch(0.569 0.248 335)  Ungated: a warning, next to red, apart from Kiro's violet
  blue: "#1e69fc", //      oklch(0.570 0.231 262)  Working, Gate on, Decide in
  amber: "#febf27", //     oklch(0.840 0.164 83)   Needs you?, over budget
  green: "#14c35c", //     oklch(0.716 0.194 150)  Done, Allow, Autopilot, credits ring (a touch deeper, toward emerald, after a look on the Mini)
  teal: "#0a8379", //      oklch(0.550 0.095 185)  deck sessions, Set up
  // Deeper and softer steps of the same hues, for the keys that need them.
  redDeep: "#b0091d", //   oklch(0.480 0.190 25)   Deny with a reason
  redSoft: "#eb827a", //   oklch(0.720 0.130 25)   denied and overage, as text on the dark keys (7.2:1 on night)
  amberDeep: "#886107", // oklch(0.520 0.105 80)   Supervised (white text)
  blueDeep: "#0d42aa", //  oklch(0.419 0.175 262)  Steering
  // Neutrals, cool like the blue.
  panel: "#253041", //     oklch(0.307 0.034 259)  Model and Effort keys
  slate: "#2d333b", //     oklch(0.319 0.017 256)  Idle, Stale, Inbox clear
  dim: "#1c2128", //       nothing to act on
  night: "#0d1117", //     Credits, Today, empty keys
  mist: "#e6edf3", //      light text on slate
  fog: "#8b949e", //       an empty key's icon and word
  white: "#ffffff",
  ink: "#1b1f24", //       dark text on green and amber
} as const;

/** The agents' badge colors: each its own hue, apart from every state's (see above). */
export const AGENT_COLORS = {
  kiro: "#7e32fc", //      oklch(0.549 0.269 292)  white glyph 5.6:1
  claude: "#fd862e", //    oklch(0.740 0.172 52)   ink glyph 6.8:1
  copilot: "#17cafc", //   oklch(0.781 0.144 225)  ink glyph 8.6:1
} as const;

const channels = (hex: string) => {
  const n = Number.parseInt(hex.slice(1), 16);
  return [(n >> 16) & 0xff, (n >> 8) & 0xff, n & 0xff] as const;
};
const toHex = (c: readonly number[]) => `#${c.map((v) => Math.round(Math.max(0, Math.min(255, v))).toString(16).padStart(2, "0")).join("")}`;

/** Lighter or darker shade of a #rrggbb color (`amount` -1 .. 1). */
export function shade(hex: string, amount: number): string {
  return toHex(channels(hex).map((c) => (amount >= 0 ? c + (255 - c) * amount : c * (1 + amount))));
}

/** `fg` laid over `bg` at `opacity`, as a renderer blends it. */
export function blend(fg: string, bg: string, opacity: number): string {
  const [a, b] = [channels(fg), channels(bg)];
  return toHex(a.map((v, i) => v * opacity + b[i]! * (1 - opacity)));
}

/** WCAG relative luminance of a #rrggbb color (0 black .. 1 white). */
export function luminance(hex: string): number {
  const [r, g, b] = channels(hex).map((v) => {
    const c = v / 255;
    return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * r! + 0.7152 * g! + 0.0722 * b!;
}

/**
 * The two ends of a key's gradient, top and bottom; the report's bars use it too. A color with
 * white text runs from the color itself (lightening it would mix in white, which made keys look
 * pale on the LCD, and cost the small text at the top its contrast) down to a deep shade. A light
 * color (green, amber: dark text) gets only a hint lighter at the top (more white looked pale on
 * the Mini) and barely darker at the bottom, because darkening a light color takes its dark
 * text's contrast away.
 */
export function gradientStops(color: string): [string, string] {
  return luminance(color) > 0.35 ? [shade(color, 0.03), shade(color, -0.06)] : [color, shade(color, -0.28)];
}

/** WCAG contrast ratio of two colors (1 .. 21). */
export function contrast(a: string, b: string): number {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x);
  return (hi! + 0.05) / (lo! + 0.05);
}

/** OKLCH of a #rrggbb color: perceptual lightness (0..1), chroma, hue in degrees. */
export function oklch(hex: string): { l: number; c: number; h: number } {
  const lin = (v: number) => (v / 255 <= 0.04045 ? v / 255 / 12.92 : ((v / 255 + 0.055) / 1.055) ** 2.4);
  const [r, g, b] = channels(hex).map(lin) as [number, number, number];
  const l = Math.cbrt(0.4122214708 * r + 0.5363325363 * g + 0.0514459929 * b);
  const m = Math.cbrt(0.2119034982 * r + 0.6806995451 * g + 0.1073969566 * b);
  const s = Math.cbrt(0.0883024619 * r + 0.2817188376 * g + 0.6299787005 * b);
  const A = 1.9779984951 * l - 2.428592205 * m + 0.4505937099 * s;
  const B = 0.0259040371 * l + 0.7827717662 * m - 0.808675766 * s;
  const h = (Math.atan2(B, A) * 180) / Math.PI;
  return { l: 0.2104542553 * l + 0.793617785 * m - 0.0040720468 * s, c: Math.hypot(A, B), h: h < 0 ? h + 360 : h };
}
