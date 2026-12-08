const homeNav = document.querySelector('[data-home-nav]');
const startNav = document.querySelector('[data-start-nav]');

if (homeNav && startNav) {
  function updateNavigation() {
    const atStart = window.location.hash === '#start';
    homeNav.removeAttribute('aria-current');
    startNav.removeAttribute('aria-current');
    if (atStart) {
      startNav.setAttribute('aria-current', 'location');
    } else {
      homeNav.setAttribute('aria-current', 'page');
    }
  }

  updateNavigation();
  window.addEventListener('hashchange', updateNavigation);
}

const tabs = [...document.querySelectorAll('.flow-tab')];
const panels = tabs.map(tab => document.getElementById(tab.getAttribute('aria-controls')));

function selectStep(index) {
  tabs.forEach((tab, position) => {
    const selected = position === index;
    tab.setAttribute('aria-selected', String(selected));
    tab.tabIndex = selected ? 0 : -1;
    panels[position].hidden = !selected;
  });
}

tabs.forEach((tab, index) => {
  tab.addEventListener('click', () => selectStep(index));
  tab.addEventListener('keydown', event => {
    const destinations = {
      ArrowDown: (index + 1) % tabs.length,
      ArrowUp: (index + tabs.length - 1) % tabs.length,
      Home: 0,
      End: tabs.length - 1,
    };
    if (!Object.hasOwn(destinations, event.key)) return;
    event.preventDefault();
    const next = destinations[event.key];
    selectStep(next);
    tabs[next].focus();
  });
});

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
