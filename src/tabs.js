'use strict';
/* Разделы в «Настройках» и «Студии»: вкладки сверху, открыт один раздел. Последний открытый запоминается. */
(() => {
  const KEY = 'lumo-tabs';
  let saved = {};
  try { saved = JSON.parse(localStorage.getItem(KEY)) || {}; } catch { /* первый запуск */ }

  function show(drawer, name) {
    const tabs = [...drawer.querySelectorAll('[data-tab]')];
    const tab = tabs.find((b) => b.dataset.tab === name) || tabs[0];
    for (const b of tabs) { const on = b === tab; b.classList.toggle('on', on); b.setAttribute('aria-selected', String(on)); b.tabIndex = on ? 0 : -1; }
    for (const p of drawer.querySelectorAll('[data-pane]')) p.hidden = p.dataset.pane !== tab.dataset.tab;
    drawer.querySelector('.panes').scrollTop = 0;
    if (saved[drawer.id] !== tab.dataset.tab) { saved[drawer.id] = tab.dataset.tab; try { localStorage.setItem(KEY, JSON.stringify(saved)); } catch { /* не критично */ } }
    return tab;
  }

  for (const drawer of document.querySelectorAll('.drawer')) {
    const nav = drawer.querySelector('nav');
    nav.addEventListener('click', (e) => { const b = e.target.closest('[data-tab]'); if (b) show(drawer, b.dataset.tab); });
    nav.addEventListener('keydown', (e) => {
      const tabs = [...nav.querySelectorAll('[data-tab]')]; const i = tabs.indexOf(document.activeElement);
      const to = { ArrowRight: i + 1, ArrowLeft: i - 1, ArrowDown: i + 1, ArrowUp: i - 1, Home: 0, End: tabs.length - 1 }[e.code];
      if (to === undefined || i < 0) return;
      e.preventDefault(); e.stopPropagation(); // иначе стрелки изменят громкость
      show(drawer, tabs[(to + tabs.length) % tabs.length].dataset.tab).focus();
    });
    show(drawer, saved[drawer.id]);
  }

  window.LumoTabs = {
    /** Открыть раздел, где лежит элемент, раскрыть вложенные блоки и показать его */
    reveal(el) {
      const pane = el.closest('[data-pane]');
      if (pane) show(pane.closest('.drawer'), pane.dataset.pane);
      for (let d = el.closest('details'); d; d = d.parentElement.closest('details')) d.open = true;
      el.scrollIntoView({ block: 'center' });
    },
  };
})();
