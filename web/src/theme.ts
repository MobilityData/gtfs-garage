/**
 * Theming from script.
 *
 * The stylesheet's custom properties on `.gtfs-viewer` are the whole theming
 * API; this only sets them for a host that would rather pass values than write
 * CSS, such as one deriving them from its own design system at runtime. Every
 * token is optional: an unset one keeps the preset's value.
 */

/** The custom properties a host can set, by their name in `ViewerTheme.tokens`. */
export interface ThemeTokens {
  /** The viewer's background, behind the panels. */
  bg: string;
  /** Panels, headers, buttons and table headings. */
  panel: string;
  border: string;
  text: string;
  /** Secondary text: counts, hints, labels. */
  muted: string;
  /** Links, the selected item, primary buttons, and the calendar's ramp. */
  accent: string;
  accentHover: string;
  /** Text on an `accent` background. */
  accentContrast: string;
  /** The background of something selected or highlighted. */
  accentBg: string;
  chipBg: string;
  /** A table row under the pointer. */
  hoverBg: string;
  success: string;
  warning: string;
  error: string;
  /** Behind a modal dialog. */
  overlay: string;
  shadowColor: string;
  /** Notice severities in the Quality section: text, and the pill behind it. */
  sevErr: string;
  sevErrBg: string;
  sevWarn: string;
  sevWarnBg: string;
  sevInfo: string;
  sevInfoBg: string;
  /** What a Quality tour points at: the ring, marked rows, and the tour card's edge. */
  mark: string;
  markBg: string;
  /** Text on a `mark` background. */
  markContrast: string;
  /** Buttons, inputs and chips. */
  radius: string;
  /** Panels and cards. */
  radiusLg: string;
  font: string;
}

export type ThemeMode = "light" | "dark" | "auto";

export interface ViewerTheme {
  /**
   * The preset the tokens start from. "auto" follows the reader's system
   * setting. Defaults to "light".
   */
  mode?: ThemeMode;
  tokens?: Partial<ThemeTokens>;
}

/** `accentHover` becomes `--accent-hover`. */
export function tokenProperty(name: keyof ThemeTokens): string {
  return `--${name.replace(/[A-Z]/g, (letter) => `-${letter.toLowerCase()}`)}`;
}

/** The custom properties a theme sets, leaving out tokens with no value. */
export function themeProperties(theme: ViewerTheme | undefined): Record<string, string> {
  const properties: Record<string, string> = {};
  for (const [name, value] of Object.entries(theme?.tokens ?? {})) {
    if (typeof value === "string" && value.trim() !== "") {
      properties[tokenProperty(name as keyof ThemeTokens)] = value;
    }
  }
  return properties;
}

/** Which properties each root was given, so a new theme can take back the old ones. */
const applied = new WeakMap<HTMLElement, string[]>();

/**
 * Which viewer last themed a root. React mounts twice in development, and the
 * discarded viewer's teardown can land after the live one has themed the same
 * node: only the owner may take its theme back off.
 */
const owners = new WeakMap<Element, object>();

/** The attribute naming the preset. Namespaced, so a host's own `data-theme` is left alone. */
export const THEME_ATTRIBUTE = "data-gtfs-theme";

/**
 * Applies a theme to a viewer's root, replacing the previous one. The tokens are
 * set inline, so they win over the presets and over a host's stylesheet.
 */
export function applyTheme(root: Element, theme: ViewerTheme | undefined, owner?: object): void {
  const element = root as HTMLElement;
  if (!element.style) return;
  if (owner) owners.set(root, owner);
  for (const property of applied.get(element) ?? []) element.style.removeProperty(property);
  const properties = themeProperties(theme);
  for (const [property, value] of Object.entries(properties)) element.style.setProperty(property, value);
  applied.set(element, Object.keys(properties));
  const mode = theme?.mode ?? "light";
  if (mode === "light") element.removeAttribute(THEME_ATTRIBUTE);
  else element.setAttribute(THEME_ATTRIBUTE, mode);
}

/** Whether `owner` themed the root last, or nobody claimed it. */
export function ownsTheme(root: Element, owner: object): boolean {
  const current = owners.get(root);
  return current === undefined || current === owner;
}

/** Takes a theme back off a root the viewer is giving up, unless another viewer has themed it since. */
export function clearTheme(root: Element, owner?: object): void {
  if (owner && !ownsTheme(root, owner)) return;
  applyTheme(root, undefined);
  applied.delete(root as HTMLElement);
  owners.delete(root);
}
