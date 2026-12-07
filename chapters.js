const chapters = [...document.querySelectorAll('[data-chapter]')];
const chapterHeader = document.querySelector('.site-header');

document.addEventListener('keydown', event => {
  const forward = event.key === 'PageDown';
  if ((!forward && event.key !== 'PageUp') || event.defaultPrevented ||
      event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
  if (document.querySelector('dialog[open]') ||
      event.target.closest?.('button, a, input, select, textarea, [contenteditable]')) return;

  const top = chapterHeader.getBoundingClientRect().bottom;
  const current = chapters.findLastIndex(chapter => chapter.getBoundingClientRect().top <= top + 2);
  if (current < 0) return;
  const bounds = chapters[current].getBoundingClientRect();

  // Keep native scrolling inside chapters taller than the viewport.
  if (forward ? bounds.bottom > window.innerHeight + 2 : bounds.top < top - 2) return;
  const next = chapters[current + (forward ? 1 : -1)];
  if (!next) return;

  event.preventDefault();
  next.scrollIntoView({ block: 'start' });
});
