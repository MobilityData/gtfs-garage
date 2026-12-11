/**
 * A screen without a map (`layout: "none"`) can still be where a tour draws on
 * the map: a step that only draws stays on the screen it was started from. The
 * map borrows the screen's arrangement while it has something to show, and
 * gives it back when the drawing is cleared.
 *
 * Kept on the content element's dataset, beside `layout`, so a screen shown in
 * the meantime - which sets its own layout - also ends the loan.
 */

interface Content {
  dataset: DOMStringMap;
}

/** Make room for the map on a screen that has none. True when room was made. */
export function borrowMapRoom(content: Content): boolean {
  if (content.dataset.layout !== "none") return false;
  content.dataset.borrowedFrom = "none";
  content.dataset.layout = "beside";
  return true;
}

/** Give the room back, unless another screen has been shown since. True when it was. */
export function returnMapRoom(content: Content): boolean {
  const previous = content.dataset.borrowedFrom;
  if (previous === undefined) return false;
  delete content.dataset.borrowedFrom;
  content.dataset.layout = previous;
  return true;
}

/** A screen chose its own layout: whatever was borrowed is no longer owed. */
export function forgetMapRoom(content: Content): void {
  delete content.dataset.borrowedFrom;
}
