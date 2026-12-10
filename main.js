const homeNav = document.querySelector('[data-home-nav]');
const startNav = document.querySelector('[data-start-nav]');

if (homeNav && startNav) {
  function updateNavigation() {
    const atStart = window.location.hash === '#start';
    (atStart ? homeNav : startNav).removeAttribute('aria-current');
    (atStart ? startNav : homeNav).setAttribute('aria-current', atStart ? 'location' : 'page');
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
