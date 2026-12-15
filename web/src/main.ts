/**
 * The standalone application.
 *
 * Everything the viewer does lives in `mount`; this is only the part that is
 * true of the application and not of an embedded viewer. It owns the page, so
 * it takes the load dialog and the load report, and its back stack is the
 * browser's own history - which is what makes a view a shareable link.
 */

import "maplibre-gl/dist/maplibre-gl.css";

import "./app.css";

import { mapPart } from "./map-part";
import { mount } from "./mount";
import { RestSource } from "./sources/rest";
import { browserHistory } from "./ui/history";

const root = document.getElementById("gtfs-garage");
if (!root) throw new Error("Missing #gtfs-garage to mount into");

// The Tour Studio is the same application at /studio, opened in a tab of its
// own: no feed to load and no menu, always locked to the tour being written.
const studio = window.location.pathname.replace(/\/+$/, "").endsWith("/studio");

// Quality is off unless the server was started with --quality, and the Tour
// Studio unless with --tour-studio: both are for local runs.
const flags = new RestSource()
  .config()
  .then((config) => ({ quality: config.quality === true, editTours: config.tour_studio === true }))
  .catch(() => ({ quality: false, editTours: false }));

void flags.then(({ quality, editTours }) => mount(root, {
  // The application always shows a map, so it takes the part unconditionally.
  // An embedded viewer imports it only if its host wants one.
  map: mapPart,
  parts: studio ? { load: false, options: false } : { load: true, options: true },
  history: browserHistory(),
  studio,
  // The local application is where tours are written, and saved to the workdir.
  quality,
  editTours,
  // The desktop app's window has no tabs, and a script's window.open there
  // opens nothing or the system browser, so the studio replaces the viewer.
  // Asked on each click: pywebview adds itself only once the page has loaded.
  openStudio: (path) => ("pywebview" in window ? window.location.assign(path) : window.open(path, "gtfs-garage-studio")),
}));
