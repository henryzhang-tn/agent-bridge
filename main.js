const homeNav = document.querySelector('.landing nav a[href="./"]');

if (homeNav) {
  const links = [...document.querySelectorAll('.navigation nav a')];
  function updateNavigation() {
    const current = links.find(link => link.hash && link.hash === location.hash) || homeNav;
    for (const link of links) link.removeAttribute('aria-current');
    current.setAttribute('aria-current', current === homeNav ? 'page' : 'location');
  }
  updateNavigation();
  window.addEventListener('hashchange', updateNavigation);
}

for (const list of document.querySelectorAll('[data-tabs]')) {
  const tabs = [...list.querySelectorAll('[role="tab"]')];
  const panels = tabs.map(tab => document.getElementById(tab.getAttribute('aria-controls')));
  const vertical = list.getAttribute('aria-orientation') === 'vertical';

  function selectTab(index) {
    tabs.forEach((tab, position) => {
      const selected = position === index;
      tab.setAttribute('aria-selected', String(selected));
      tab.tabIndex = selected ? 0 : -1;
      panels[position].hidden = !selected;
    });
  }

  list.hidden = false;
  tabs.forEach((tab, index) => {
    tab.addEventListener('click', () => selectTab(index));
    tab.addEventListener('keydown', event => {
      const destinations = {
        [vertical ? 'ArrowDown' : 'ArrowRight']: (index + 1) % tabs.length,
        [vertical ? 'ArrowUp' : 'ArrowLeft']: (index + tabs.length - 1) % tabs.length,
        Home: 0,
        End: tabs.length - 1,
      };
      if (!Object.hasOwn(destinations, event.key)) return;
      event.preventDefault();
      const next = destinations[event.key];
      selectTab(next);
      tabs[next].focus();
    });
  });
}

const copy = document.querySelector('.copy-button');
const command = document.getElementById('install-command');
const status = document.querySelector('.copy-status');
copy.hidden = false;

copy.addEventListener('click', async () => {
  try {
    await navigator.clipboard.writeText(command.textContent);
    copy.textContent = '已复制';
    status.textContent = '命令已复制到剪贴板。';
  } catch {
    const range = document.createRange();
    range.selectNodeContents(command);
    const selection = window.getSelection();
    selection.removeAllRanges();
    selection.addRange(range);
    status.textContent = '命令已选中，可以手动复制。';
  }
});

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
      const thumbnail = link.querySelector('img');
      viewerTitle.textContent = link.dataset.diagramTitle;
      viewerImage.src = link.href;
      viewerImage.classList.toggle('portrait', thumbnail.height > thumbnail.width);
      viewerImage.alt = thumbnail.alt;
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
