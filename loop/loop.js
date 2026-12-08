const modePicker = document.querySelector('.mode-picker');
const modeTabs = [...modePicker.querySelectorAll('[role="tab"]')];
const modePanels = modeTabs.map(tab => document.getElementById(tab.getAttribute('aria-controls')));

function selectMode(index) {
  modeTabs.forEach((tab, position) => {
    const selected = position === index;
    tab.setAttribute('aria-selected', String(selected));
    tab.tabIndex = selected ? 0 : -1;
    const panel = modePanels[position];
    panel.hidden = !selected;
    panel.classList.toggle('is-current', selected);
  });
}

modeTabs.forEach((tab, index) => {
  const panel = modePanels[index];
  panel.setAttribute('role', 'tabpanel');
  panel.setAttribute('aria-labelledby', tab.id);
  panel.tabIndex = 0;

  tab.addEventListener('click', () => selectMode(index));
  tab.addEventListener('keydown', event => {
    const destinations = {
      ArrowRight: (index + 1) % modeTabs.length,
      ArrowLeft: (index + modeTabs.length - 1) % modeTabs.length,
      Home: 0,
      End: modeTabs.length - 1,
    };
    if (!Object.hasOwn(destinations, event.key)) return;
    event.preventDefault();
    const target = destinations[event.key];
    selectMode(target);
    modeTabs[target].focus();
  });
});

function selectLinkedMode() {
  const target = modePanels.findIndex(panel => window.location.hash === `#${panel.id}`);
  if (target !== -1) selectMode(target);
}

selectMode(0);
selectLinkedMode();
window.addEventListener('hashchange', selectLinkedMode);
modePicker.hidden = false;

const viewer = document.querySelector('.diagram-dialog');
const viewerTitle = document.getElementById('diagram-dialog-title');
const viewerImage = viewer.querySelector('img');
const viewerOriginal = viewer.querySelector('.dialog-original');
const viewerZoom = viewer.querySelector('.dialog-zoom');
const viewport = viewer.querySelector('.dialog-scroll');

function setZoom(enabled) {
  viewport.classList.toggle('is-zoomed', enabled);
  viewerZoom.setAttribute('aria-pressed', String(enabled));
  viewerZoom.textContent = enabled ? '适应窗口' : '放大';
  viewport.scrollLeft = 0;
  viewport.scrollTop = 0;
}

if (typeof viewer.showModal === 'function') {
  document.querySelectorAll('[data-diagram-title]').forEach(link => {
    link.addEventListener('click', event => {
      if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
      event.preventDefault();
      viewerTitle.textContent = link.dataset.diagramTitle;
      viewerImage.src = link.href;
      viewerImage.alt = link.querySelector('img').alt;
      viewerOriginal.href = link.href;
      setZoom(false);
      viewer.showModal();
    });
  });

  viewerZoom.addEventListener('click', () => setZoom(!viewport.classList.contains('is-zoomed')));
  viewer.querySelector('.dialog-close').addEventListener('click', () => viewer.close());
  viewer.addEventListener('click', event => {
    if (event.target === viewer) viewer.close();
  });
}
