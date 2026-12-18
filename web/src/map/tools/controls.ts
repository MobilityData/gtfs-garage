/**
 * The map's own controls, as plain DOM: the round buttons at the top right,
 * as on the Mobility Database full map view, the style panel, the chip that
 * says what the map is narrowed to, and the follow tool's panel.
 *
 * Nothing here touches the map; every control reports to the callbacks it was
 * built with, and `MapController` does the rest.
 */

import { CUSTOM_RADIUS, STOP_PRESETS, type MapStyleSettings, type StopPreset } from "./style";
import { dayOptions, defaultDay, directions, periods, type DayOption, type Direction, type ServiceDay, type TripChoice } from "./trip-picker";

/** Material icons (Apache 2.0), 24 px viewBox. */
const ICONS = {
  refocus:
    "M12 8c-2.21 0-4 1.79-4 4s1.79 4 4 4 4-1.79 4-4-1.79-4-4-4zm-7 7H3v4c0 1.1.9 2 2 2h4v-2H5v-4zM5 5h4V3H5c-1.1 0-2 .9-2 2v4h2V5zm14-2h-4v2h4v4h2V5c0-1.1-.9-2-2-2zm0 16h-4v2h4c1.1 0 2-.9 2-2v-4h-2v4z",
  tune: "M3 17v2h6v-2H3zM3 5v2h10V5H3zm10 16v-2h8v-2h-8v-2h-2v6h2zM7 9v2H3v2h4v2h2V9H7zm14 4v-2H11v2h10zm-6-4h2V7h4V5h-4V3h-2v6z",
  expand: "M21 11V3h-8l3.29 3.29-10 10L3 13v8h8l-3.29-3.29 10-10z",
  collapse:
    "M22 3.41 16.71 8.7 20 12h-8V4l3.29 3.29L20.59 2 22 3.41zM3.41 22l5.29-5.29L12 20v-8H4l3.29 3.29L2 20.59 3.41 22z",
  ruler:
    "M21 6H3c-1.1 0-2 .9-2 2v8c0 1.1.9 2 2 2h18c1.1 0 2-.9 2-2V8c0-1.1-.9-2-2-2zm0 10H3V8h2v4h2V8h2v4h2V8h2v4h2V8h2v4h2V8h2v8z",
  pin: "M12 2C8.13 2 5 5.13 5 9c0 5.25 7 13 7 13s7-7.75 7-13c0-3.87-3.13-7-7-7zm0 9.5c-1.38 0-2.5-1.12-2.5-2.5s1.12-2.5 2.5-2.5 2.5 1.12 2.5 2.5-1.12 2.5-2.5 2.5z",
  bus: "M4 16c0 .88.39 1.67 1 2.22V20c0 .55.45 1 1 1h1c.55 0 1-.45 1-1v-1h8v1c0 .55.45 1 1 1h1c.55 0 1-.45 1-1v-1.78c.61-.55 1-1.34 1-2.22V6c0-3.5-3.58-4-8-4s-8 .5-8 4v10zm3.5 1c-.83 0-1.5-.67-1.5-1.5S6.67 14 7.5 14s1.5.67 1.5 1.5S8.33 17 7.5 17zm9 0c-.83 0-1.5-.67-1.5-1.5s.67-1.5 1.5-1.5 1.5.67 1.5 1.5-.67 1.5-1.5 1.5zm1.5-6H6V6h12v5z",
} as const;

type IconName = keyof typeof ICONS;

const SVG = "http://www.w3.org/2000/svg";

function icon(name: IconName): SVGSVGElement {
  const svg = document.createElementNS(SVG, "svg");
  svg.setAttribute("viewBox", "0 0 24 24");
  svg.setAttribute("aria-hidden", "true");
  const path = document.createElementNS(SVG, "path");
  path.setAttribute("d", ICONS[name]);
  svg.append(path);
  return svg;
}

function el<K extends keyof HTMLElementTagNameMap>(tag: K, className?: string, text?: string): HTMLElementTagNameMap[K] {
  const element = document.createElement(tag);
  if (className) element.className = className;
  if (text !== undefined) element.textContent = text;
  return element;
}

function fab(name: IconName, label: string, onClick: () => void): HTMLButtonElement {
  const button = el("button", "map-fab");
  button.type = "button";
  button.title = label;
  button.setAttribute("aria-label", label);
  button.append(icon(name));
  button.addEventListener("click", (event) => {
    event.stopPropagation();
    onClick();
  });
  return button;
}

export interface ToolbarActions {
  refocus(): void;
  toggleStyle(): void;
  toggleExpanded(): void;
  toggleMeasure(): void;
  toggleCoords(): void;
  toggleFollow(): void;
}

export class MapToolbar {
  readonly element = el("div", "map-toolbar");
  private readonly expand: HTMLButtonElement;
  readonly style: HTMLButtonElement;
  private readonly measure: HTMLButtonElement;
  private readonly coords: HTMLButtonElement;
  private readonly follow: HTMLButtonElement;

  constructor(actions: ToolbarActions) {
    this.element.setAttribute("role", "toolbar");
    this.element.setAttribute("aria-label", "Map tools");
    this.follow = fab("bus", "Follow a trip of the route", actions.toggleFollow);
    this.measure = fab("ruler", "Measure distance", actions.toggleMeasure);
    this.coords = fab("pin", "Coordinates of a point", actions.toggleCoords);
    this.style = fab("tune", "Map style", actions.toggleStyle);
    const refocus = fab("refocus", "Fit to what is shown", actions.refocus);
    this.expand = fab("expand", "Expand the map", actions.toggleExpanded);
    this.element.append(this.follow, this.measure, this.coords, this.style, refocus, this.expand);
  }

  setExpanded(on: boolean): void {
    const label = on ? "Collapse the map" : "Expand the map";
    this.expand.replaceChildren(icon(on ? "collapse" : "expand"));
    this.expand.title = label;
    this.expand.setAttribute("aria-label", label);
    this.expand.setAttribute("aria-pressed", String(on));
  }

  setPressed(tool: "style" | "measure" | "coords" | "follow", on: boolean): void {
    this[tool].setAttribute("aria-pressed", String(on));
  }

  setExpandAvailable(available: boolean): void {
    this.expand.disabled = !available;
  }

  /** Follow works on one route; with none or several in focus it says so instead. */
  setFollowAvailable(available: boolean): void {
    this.follow.disabled = !available;
    this.follow.title = available ? "Follow a trip of the route" : "Pick one route to follow one of its trips";
  }
}

const PRESET_LABELS: Record<StopPreset, string> = { small: "Small", medium: "Medium", large: "Large", custom: "Custom" };

/** The style panel: stop size and whether stops are drawn. */
export class StylePanel {
  readonly element = el("div", "map-panel map-style-panel");
  private readonly presets = new Map<StopPreset, HTMLButtonElement>();
  private readonly slider: HTMLInputElement;
  private readonly sliderRow = el("div", "map-style-slider");
  private readonly sliderValue = el("span", "map-panel-hint");
  private readonly hide: HTMLInputElement;
  private readonly buildings: HTMLInputElement;
  private readonly buildingsRow = el("label", "map-switch");

  constructor(
    private settings: MapStyleSettings,
    private readonly onChange: (settings: MapStyleSettings) => void,
  ) {
    this.element.hidden = true;
    this.element.setAttribute("role", "dialog");
    this.element.setAttribute("aria-label", "Map style");
    this.element.append(el("div", "map-panel-title", "Map style"), el("div", "map-panel-hint", "Stop size"));

    const group = el("div", "map-segmented");
    group.setAttribute("role", "radiogroup");
    group.setAttribute("aria-label", "Stop size");
    for (const preset of [...Object.keys(STOP_PRESETS), "custom"] as StopPreset[]) {
      const button = el("button", undefined, PRESET_LABELS[preset]);
      button.type = "button";
      button.setAttribute("role", "radio");
      button.addEventListener("click", () => this.update({ preset }));
      this.presets.set(preset, button);
      group.append(button);
    }

    this.slider = el("input");
    this.slider.type = "range";
    this.slider.min = String(CUSTOM_RADIUS.min);
    this.slider.max = String(CUSTOM_RADIUS.max);
    this.slider.step = "1";
    this.slider.setAttribute("aria-label", "Custom stop radius");
    this.slider.addEventListener("input", () => this.update({ custom: Number(this.slider.value) }));
    this.sliderRow.append(this.slider, this.sliderValue);

    const toggle = el("label", "map-switch");
    this.hide = el("input");
    this.hide.type = "checkbox";
    this.hide.addEventListener("change", () => this.update({ hideStops: this.hide.checked }));
    toggle.append(this.hide, el("span", undefined, "Hide stops"));

    this.buildings = el("input");
    this.buildings.type = "checkbox";
    this.buildings.addEventListener("change", () => this.update({ buildings3d: this.buildings.checked }));
    this.buildingsRow.append(this.buildings, el("span", undefined, "3D buildings"));
    this.buildingsRow.title = "Tilts the map; buildings show from street level zoom";

    this.element.append(group, this.sliderRow, toggle, this.buildingsRow);
    this.element.addEventListener("click", (event) => event.stopPropagation());
    this.render();
  }

  private update(change: Partial<MapStyleSettings>): void {
    this.settings = { ...this.settings, ...change };
    this.render();
    this.onChange(this.settings);
  }

  private render(): void {
    for (const [preset, button] of this.presets) {
      const on = preset === this.settings.preset;
      button.classList.toggle("active", on);
      button.setAttribute("aria-checked", String(on));
    }
    this.sliderRow.hidden = this.settings.preset !== "custom";
    this.slider.value = String(this.settings.custom);
    this.sliderValue.textContent = `Radius: ${this.settings.custom} px`;
    this.hide.checked = this.settings.hideStops;
    this.buildings.checked = this.settings.buildings3d;
  }

  /** Off, and saying why, where the basemap has no building footprints. */
  setBuildingsAvailable(available: boolean): void {
    this.buildings.disabled = !available;
    this.buildingsRow.classList.toggle("disabled", !available);
    this.buildingsRow.title = available
      ? "Tilts the map; buildings show from street level zoom"
      : "This basemap has no building data";
  }
}

/** What the map is narrowed to, and the way back to the whole network. */
export class FocusChip {
  readonly element = el("div", "map-chip");
  private readonly label = el("span", "map-chip-label");
  private readonly clear: HTMLButtonElement;

  constructor(onClear: () => void) {
    this.element.hidden = true;
    const clear = (this.clear = el("button", "map-chip-clear", "×"));
    clear.type = "button";
    clear.title = "Show the whole network";
    clear.setAttribute("aria-label", "Show the whole network");
    clear.addEventListener("click", (event) => {
      event.stopPropagation();
      onClear();
    });
    this.element.append(this.label, clear);
  }

  show(text: string | null, clearable = true): void {
    this.element.hidden = text === null;
    this.clear.hidden = !clearable;
    // Text only: a route or stop name is the feed's to choose.
    this.label.textContent = text ?? "";
  }
}

export interface FollowActions {
  pick(tripId: string): void;
  playPause(): void;
  stop(): void;
  setCamera(follow: boolean): void;
  setSpeed(speed: number): void;
}

/** Follow speeds offered, as multiples of the default pace, stepped through with - and +. */
export const FOLLOW_SPEEDS = [0.125, 0.25, 0.5, 1, 2, 3, 4, 6, 8, 12, 16, 32];

/** "1/2×", "3×": a speed as the control shows it. */
export function speedLabel(speed: number): string {
  return speed < 1 ? `1/${Math.round(1 / speed)}\u00d7` : `${speed}\u00d7`;
}

/** The follow tool's panel: which trip - by direction, day and time - and play, pause and stop. */
export class FollowPanel {
  readonly element = el("div", "map-panel map-follow-panel");
  private readonly directionsRow = el("div", "map-segmented");
  private readonly daysRow = el("div", "map-segmented map-days");
  private readonly periodsList = el("div", "map-periods");
  private readonly play = el("button", undefined, "Play");
  private readonly camera: HTMLInputElement;
  private readonly status = el("div", "map-panel-hint");
  private readonly speedRow = el("div", "map-speed");
  private speed = 1;
  private pace: string | null = null;

  private directions: Direction[] = [];
  private direction: string | null = null;
  private days: DayOption[] = [];
  private day: DayOption | null = null;
  private selected: string | null = null;

  constructor(private readonly actions: FollowActions) {
    this.element.hidden = true;
    this.element.setAttribute("role", "dialog");
    this.element.setAttribute("aria-label", "Follow a trip");
    this.status.setAttribute("role", "status");
    this.directionsRow.setAttribute("role", "radiogroup");
    this.directionsRow.setAttribute("aria-label", "Direction");
    this.daysRow.setAttribute("role", "radiogroup");
    this.daysRow.setAttribute("aria-label", "Day");
    this.play.type = "button";
    this.play.addEventListener("click", () => actions.playPause());
    const stop = el("button", undefined, "Stop");
    stop.type = "button";
    stop.addEventListener("click", () => actions.stop());
    const toggle = el("label", "map-switch");
    this.camera = el("input");
    this.camera.type = "checkbox";
    this.camera.checked = true;
    this.camera.addEventListener("change", () => actions.setCamera(this.camera.checked));
    toggle.append(this.camera, el("span", undefined, "Camera follows"));
    const buttons = el("div", "map-follow-buttons");
    buttons.append(this.play, stop);
    this.speedRow.setAttribute("role", "group");
    this.speedRow.setAttribute("aria-label", "Speed");
    this.renderSpeed();
    this.element.append(
      el("div", "map-panel-title", "Follow a trip"),
      this.directionsRow,
      this.daysRow,
      this.periodsList,
      buttons,
      this.speedRow,
      toggle,
      this.status,
    );
    this.element.addEventListener("click", (event) => event.stopPropagation());
  }

  /**
   * The route's trips, opened on `date` - the viewer's day - in the first
   * direction that runs on it, with `selected` picked out where given.
   */
  setTrips(trips: TripChoice[], selected: string | null, calendar: ServiceDay[], date: string | null): void {
    this.directions = directions(trips);
    const picked = trips.find((trip) => trip.tripId === selected) ?? null;
    this.days = dayOptions(trips, calendar, date, new Date(), picked);
    const opening = defaultDay(this.days, date);
    this.day = picked && opening && !opening.runs(picked) ? (this.days.find((day) => day.runs(picked)) ?? opening) : opening;
    const day = this.day;
    this.direction =
      picked?.direction ??
      (day ? this.directions.find((direction) => direction.trips.some(day.runs)) : undefined)?.key ??
      this.directions[0]?.key ??
      null;
    this.selected = picked ? picked.tripId : null;
    this.render();
  }

  /** The departure picked out, if any. */
  selectedTrip(): string | null {
    return this.selected;
  }

  select(tripId: string): void {
    this.selected = tripId;
    for (const button of this.periodsList.querySelectorAll<HTMLButtonElement>(".map-time")) {
      const on = button.dataset.trip === tripId;
      button.classList.toggle("active", on);
      button.setAttribute("aria-pressed", String(on));
    }
  }

  private current(): Direction | undefined {
    return this.directions.find((direction) => direction.key === this.direction);
  }

  /** The chosen day if this direction runs on it, else the nearest chip it runs on. */
  private dayFor(direction: Direction): DayOption | null {
    if (this.day && direction.trips.some(this.day.runs)) return this.day;
    const from = Math.max(0, this.days.findIndex((day) => day.key === this.day?.key));
    const order = this.days
      .map((day, index) => ({ day, distance: Math.abs(index - from) }))
      .sort((a, b) => a.distance - b.distance);
    return order.find(({ day }) => direction.trips.some(day.runs))?.day ?? this.day;
  }

  private render(focus?: { row: HTMLElement; key: string }): void {
    this.directionsRow.hidden = this.directions.length < 2;
    this.directionsRow.replaceChildren(
      ...this.directions.map((direction) =>
        radio(direction.key, direction.label, direction.key === this.direction, () => {
          this.direction = direction.key;
          this.day = this.dayFor(direction);
          this.render({ row: this.directionsRow, key: direction.key });
        }),
      ),
    );

    const current = this.current();
    const trips = current?.trips ?? [];
    this.daysRow.hidden = this.days.length < 2;
    this.daysRow.replaceChildren(
      ...this.days.map((day) => {
        const button = radio(day.key, day.label, day.key === this.day?.key, () => {
          this.day = day;
          this.render({ row: this.daysRow, key: day.key });
        });
        button.title = day.title;
        button.disabled = !trips.some(day.runs);
        return button;
      }),
    );
    // Rebuilt rows lose the focused chip; give it back so a keyboard reader stays put.
    if (focus) focus.row.querySelector<HTMLButtonElement>(`[data-key="${CSS.escape(focus.key)}"]`)?.focus();

    if (!current || !this.day) {
      this.periodsList.replaceChildren();
      return;
    }
    const parts = periods(current, this.day);
    if (!parts.length) {
      this.periodsList.replaceChildren(el("div", "map-panel-hint", "No trips on this day."));
      return;
    }
    const holding = parts.findIndex((part) => part.trips.some((entry) => entry.trip.tripId === this.selected));
    this.periodsList.replaceChildren(
      ...parts.map((part, index) => {
        const details = el("details");
        details.open = index === (holding >= 0 ? holding : 0);
        const summary = el("summary");
        // An inner box carries the layout: flex on <summary> itself drops its open/closed marker.
        const line = el("span", "map-period-line");
        line.append(
          el("span", "map-period-name", part.label),
          el("span", "map-panel-hint", `${part.range}${part.range ? " \u00b7 " : ""}${part.trips.length}`),
        );
        summary.append(line);
        const times = el("div", "map-times");
        times.append(
          ...part.trips.map(({ trip, time, note }) => {
            const button = el("button", "map-time", time);
            button.type = "button";
            button.dataset.trip = trip.tripId;
            button.title = `trip_id ${trip.tripId}${note ? ` (${note})` : ""}`;
            if (note) button.append(el("small", undefined, note));
            const on = trip.tripId === this.selected;
            button.classList.toggle("active", on);
            button.setAttribute("aria-pressed", String(on));
            button.addEventListener("click", () => {
              this.select(trip.tripId);
              this.actions.pick(trip.tripId);
            });
            return button;
          }),
        );
        details.append(summary, times);
        return details;
      }),
    );
  }

  setSpeed(speed: number): void {
    this.speed = speed;
    this.renderSpeed();
  }

  /** How much of the trip a second of playback covers, or null with no trip loaded. */
  setPace(pace: string | null): void {
    this.pace = pace;
    this.renderSpeed();
  }

  /** Slower, the speed with what it means, faster; the middle goes back to 1×. */
  private renderSpeed(focus: "slower" | "faster" | null = null): void {
    const at = FOLLOW_SPEEDS.indexOf(this.speed);
    const choose = (speed: number, keep: "slower" | "faster" | null) => {
      this.speed = speed;
      this.actions.setSpeed(speed);
      this.renderSpeed(keep);
    };
    const slower = el("button", "map-speed-step", "\u2212");
    slower.type = "button";
    slower.title = "Slower";
    slower.setAttribute("aria-label", "Slower");
    slower.disabled = at <= 0;
    slower.addEventListener("click", () => choose(FOLLOW_SPEEDS[at - 1], "slower"));
    const faster = el("button", "map-speed-step", "+");
    faster.type = "button";
    faster.title = "Faster";
    faster.setAttribute("aria-label", "Faster");
    faster.disabled = at >= FOLLOW_SPEEDS.length - 1;
    faster.addEventListener("click", () => choose(FOLLOW_SPEEDS[at + 1], "faster"));
    const middle = el("button", "map-speed-value");
    middle.type = "button";
    middle.title = this.speed === 1 ? "Playing at the usual pace" : "Back to the usual pace (1\u00d7)";
    middle.setAttribute("aria-live", "polite");
    middle.append(el("strong", undefined, speedLabel(this.speed)));
    if (this.pace) middle.append(el("small", undefined, this.pace));
    middle.addEventListener("click", () => choose(1, null));
    this.speedRow.replaceChildren(slower, middle, faster);
    if (focus) (focus === "slower" ? slower : faster).focus();
  }

  setPlaying(playing: boolean): void {
    this.play.textContent = playing ? "Pause" : "Play";
  }

  setCamera(follow: boolean): void {
    this.camera.checked = follow;
  }

  setStatus(text: string): void {
    this.status.textContent = text;
  }
}

/** A chip of a radio group: one Tab stop per group, arrows move between chips. */
function radio(key: string, label: string, on: boolean, choose: () => void): HTMLButtonElement {
  const button = el("button", on ? "active" : undefined, label);
  button.type = "button";
  button.dataset.key = key;
  button.setAttribute("role", "radio");
  button.setAttribute("aria-checked", String(on));
  button.tabIndex = on ? 0 : -1;
  button.addEventListener("click", choose);
  button.addEventListener("keydown", (event) => {
    const step = { ArrowRight: 1, ArrowDown: 1, ArrowLeft: -1, ArrowUp: -1 }[event.key];
    if (!step) return;
    event.preventDefault();
    const chips = [...(button.parentElement?.querySelectorAll<HTMLButtonElement>("[role=radio]:not(:disabled)") ?? [])];
    const next = chips[(chips.indexOf(button) + step + chips.length) % chips.length];
    next?.click();
  });
  return button;
}
