if ('IntersectionObserver' in window && !window.matchMedia('(prefers-reduced-motion: reduce)').matches) {
  const reveals = new IntersectionObserver(entries => {
    for (const entry of entries) {
      if (!entry.isIntersecting) continue;
      entry.target.classList.add('reveal-in');
      reveals.unobserve(entry.target);
    }
  }, { rootMargin: '0px 0px -20px 0px', threshold: .08 });

  document.querySelectorAll('[data-reveal]').forEach(element => reveals.observe(element));
}
