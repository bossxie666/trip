// Native lazy loading looks far ahead in horizontal scrollers. Keep the URL
// out of src until the photo approaches the visible part of this ribbon.
export function observeRibbonImages(rail) {
  const pending = [...rail.querySelectorAll('img[data-src]')];
  const load = image => {
    image.src = image.dataset.src;
    delete image.dataset.src;
  };
  if (typeof IntersectionObserver === "undefined") {
    pending.forEach(load);
    return () => {};
  }
  const observer = new IntersectionObserver(entries => {
    for (const entry of entries) {
      if (!entry.isIntersecting) continue;
      load(entry.target);
      observer.unobserve(entry.target);
    }
  }, { root: rail, rootMargin: "0px 160px", threshold: 0 });
  pending.forEach(image => observer.observe(image));
  return () => observer.disconnect();
}
