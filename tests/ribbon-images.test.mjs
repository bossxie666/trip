import assert from "node:assert/strict";
import test from "node:test";
import { observeRibbonImages } from "../public/assets/travel-desk/ribbon-images.js";

test("ribbon downloads only approaching photos and disconnects on rerender", () => {
  const original = globalThis.IntersectionObserver;
  const images = Array.from({ length: 60 }, (_, id) => ({ dataset: { src: `/photo-${id}` } }));
  const observed = new Set();
  let notify, options, disconnected = false;
  globalThis.IntersectionObserver = class {
    constructor(callback, value) { notify = callback; options = value; }
    observe(image) { observed.add(image); }
    unobserve(image) { observed.delete(image); }
    disconnect() { disconnected = true; observed.clear(); }
  };
  try {
    const rail = { querySelectorAll: () => images };
    const cleanup = observeRibbonImages(rail);
    assert.equal(options.root, rail);
    assert.equal(images.filter(image => image.src).length, 0);
    notify([{ target: images[0], isIntersecting: false }]);
    assert.equal(images[0].src, undefined);
    notify(images.slice(20, 26).map(target => ({ target, isIntersecting: true })));
    assert.equal(images.filter(image => image.src).length, 6);
    assert.equal(images[20].src, "/photo-20");
    assert.equal(images[20].dataset.src, undefined);
    assert.equal(observed.has(images[20]), false);
    // Moving the seamless ribbon to another copy must reveal those images too.
    notify([{ target: images[40], isIntersecting: true }]);
    assert.equal(images[40].src, "/photo-40");
    cleanup();
    assert.equal(disconnected, true);
    assert.equal(observed.size, 0);
  } finally { globalThis.IntersectionObserver = original; }
});

test("browsers without an observer still display every photo", () => {
  const original = globalThis.IntersectionObserver;
  delete globalThis.IntersectionObserver;
  try {
    const images = [{ dataset: { src: "/photo" } }];
    const cleanup = observeRibbonImages({ querySelectorAll: () => images });
    assert.equal(images[0].src, "/photo");
    cleanup();
  } finally { globalThis.IntersectionObserver = original; }
});
