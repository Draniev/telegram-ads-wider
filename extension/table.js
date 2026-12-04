'use strict';

void (async function start() {
  const tableSelector = '.table-wide-container > table.js-ads-table';
  const accountSectionPath = /^\/account(?:\/|$)/;
  const adsListEntryPath = /^\/account(?:\/ad\/\d+\/edit_budget)?\/?$/;
  const adPath = /^\/account\/ad\/(\d+)\/?$/;
  const defaultTitleWidth = 500;
  const maximumWidth = 4096;
  const idKey = 'ad-id';
  const titleKey = 'label:ad title';
  const actionsKey = 'actions';
  const widths = new Map();
  let changedDuringLoad = new Set();
  let activeTable;
  let pageFrame;

  function updateStoredWidth(key, value) {
    if (!key.startsWith(columnWidthPrefix)) return;
    const columnKey = key.slice(columnWidthPrefix.length);
    if (Number.isInteger(value) && value > 0 && value <= maximumWidth) {
      widths.set(columnKey, value);
    } else {
      widths.delete(columnKey);
    }
  }

  function warn(error) {
    console.warn('Telegram Ads Wider could not access saved column widths.', error);
  }

  function saveWidth(columnKey, width) {
    widths.set(columnKey, width);
    void chrome.storage.local.set({ [columnWidthPrefix + columnKey]: width }).catch(warn);
  }

  chrome.storage.onChanged.addListener((changes, area) => {
    if (area !== 'local') return;
    for (const [key, { newValue }] of Object.entries(changes)) {
      changedDuringLoad?.add(key);
      updateStoredWidth(key, newValue);
    }
    activeTable?.layout();
  });

  try {
    const values = await chrome.storage.local.get(null);
    for (const [key, width] of Object.entries(values)) {
      if (!changedDuringLoad.has(key)) updateStoredWidth(key, width);
    }
  } catch (error) {
    warn(error);
  } finally {
    changedDuringLoad = undefined;
  }

  class AdsTable {
    #columns = [];
    #nativeWidths = new WeakMap();
    #controls = new AbortController();
    #tableObserver;
    #viewportObserver;
    #refreshFrame;
    #stickyFrame;
    #viewportWidth;
    #drag;

    constructor(table) {
      this.table = table;
      this.viewport = table.parentElement;
      this.refresh();
      this.table.dataset.tawTable = '';
      this.viewport.dataset.tawViewport = '';
      this.layout();

      this.#tableObserver = new MutationObserver((records) => {
        if (records.some((record) => this.#affectsTable(record))) this.#scheduleRefresh();
      });
      this.#tableObserver.observe(table, {
        subtree: true,
        childList: true,
        attributes: true,
        attributeFilter: ['class', 'hidden', 'style', 'href'],
      });
      this.#viewportObserver = new ResizeObserver(() => {
        if (this.#viewportWidth !== this.viewport.clientWidth) this.#scheduleRefresh();
      });
      this.#viewportObserver.observe(this.viewport);

      const { signal } = this.#controls;
      table.addEventListener('pointerdown', this.#startDrag, { signal });
      table.addEventListener('pointermove', this.#moveDrag, { signal });
      table.addEventListener('pointerup', this.#finishDrag, { signal });
      table.addEventListener('pointercancel', this.#finishDrag, { signal });
      table.addEventListener('lostpointercapture', this.#finishDrag, { signal });
      table.addEventListener('keydown', this.#resizeWithKeys, { signal });
      table.addEventListener('click', (event) => {
        if (event.target.closest('[data-taw-resizer]')) event.stopPropagation();
      }, { capture: true, signal });
      window.addEventListener('scroll', this.#scheduleSticky, { passive: true, signal });
    }

    #affectsTable(record) {
      if (record.target.nodeType !== Node.ELEMENT_NODE) return false;
      const target = record.target;
      if (target.closest('[data-taw-id], [data-taw-resizer]')) return false;
      if (record.type === 'childList') return true;
      if (record.attributeName === 'href') return target.matches('a.pr-link');
      if (record.attributeName !== 'style') return Boolean(target.closest('thead'));
      const column = this.#columns.find(({ header }) => header === target);
      return Boolean(column && column.visible !== this.#isVisible(target));
    }

    #scheduleRefresh() {
      if (this.#refreshFrame) return;
      this.#refreshFrame = requestAnimationFrame(() => {
        this.#refreshFrame = undefined;
        this.refresh();
        this.layout();
      });
    }

    #isVisible(header) {
      return getComputedStyle(header).display !== 'none';
    }

    #measureNativeWidth(header) {
      if (!this.#nativeWidths.has(header)) {
        const style = getComputedStyle(header);
        const width = header.getBoundingClientRect().width || parseFloat(style.width) || 90;
        this.#nativeWidths.set(header, Math.round(width));
      }
      return this.#nativeWidths.get(header);
    }

    #column(header, key, label, defaultWidth, minimumWidth = 42) {
      header.dataset.tawColumn = key;
      let handle = header.querySelector(':scope > [data-taw-resizer]');
      if (!handle) {
        handle = document.createElement('span');
        handle.dataset.tawResizer = '';
        handle.tabIndex = 0;
        handle.setAttribute('role', 'separator');
        handle.setAttribute('aria-orientation', 'vertical');
        header.append(handle);
      }
      handle.setAttribute('aria-label', `Resize ${label} column`);
      handle.setAttribute('aria-valuemin', minimumWidth);
      handle.setAttribute('aria-valuemax', maximumWidth);
      return { header, key, defaultWidth, minimumWidth, handle, visible: this.#isVisible(header) };
    }

    refresh() {
      const headRow = this.table.tHead?.rows[0];
      if (!headRow) return;
      const nativeHeaders = [...headRow.cells].filter((cell) => !cell.hasAttribute('data-taw-id'));
      const nativeColumns = nativeHeaders.map((header) => {
        const label = header.textContent.trim();
        const sortKey = header.querySelector('[data-sort-by]')?.dataset.sortBy;
        const key = sortKey ? `sort:${sortKey}` : label ? `label:${label.toLowerCase()}` : actionsKey;
        const nativeWidth = this.#measureNativeWidth(header);
        const defaultWidth = key === titleKey ? defaultTitleWidth : nativeWidth;
        const minimumWidth = key === titleKey ? 100 : 42;
        return this.#column(header, key, label || 'Row actions', defaultWidth, minimumWidth);
      });

      let idHeader = headRow.querySelector(':scope > th[data-taw-id]');
      if (!idHeader) {
        idHeader = document.createElement('th');
        idHeader.scope = 'col';
        const label = document.createElement('div');
        label.className = 'pr-cell';
        label.textContent = 'ID';
        idHeader.append(label);
        idHeader.dataset.tawId = '';
        headRow.prepend(idHeader);
      }
      this.#columns = [this.#column(idHeader, idKey, 'ID', 84), ...nativeColumns];

      for (const body of this.table.tBodies) {
        for (const row of body.rows) this.#updateId(row, nativeHeaders.length);
      }
    }

    #updateId(row, nativeColumnCount) {
      let cell = row.querySelector(':scope > td[data-taw-id]');
      const nativeCells = [...row.cells].filter((entry) => entry !== cell);
      if (nativeCells.length !== nativeColumnCount || nativeCells.some((entry) => entry.colSpan !== 1)) {
        cell?.remove();
        return;
      }
      const link = nativeCells[0]?.querySelector('a.pr-link[href]');
      const id = link?.origin === location.origin ? link.pathname.match(adPath)?.[1] : '';
      if (!cell) {
        cell = document.createElement('td');
        cell.dataset.tawId = '';
        const text = document.createElement('div');
        text.className = 'pr-cell';
        cell.append(text);
        row.prepend(cell);
      }
      const text = cell.firstElementChild;
      if (text.textContent !== (id ?? '')) text.textContent = id ?? '';
    }

    #clampWidth(column, width) {
      return Math.max(column.minimumWidth, Math.min(maximumWidth, Math.round(width)));
    }

    layout() {
      this.#viewportWidth = this.viewport.clientWidth;
      const visible = this.#columns.filter((column) => column.visible);
      const sizes = visible.map((column) => this.#clampWidth(column,
        this.#drag?.key === column.key ? this.#drag.width : widths.get(column.key) ?? column.defaultWidth,
      ));
      const total = sizes.reduce((sum, width) => sum + width, 0);
      const spare = Math.max(0, this.#viewportWidth - total);
      const flexible = visible.map(({ key }, index) => ({ key, index })).filter(({ key }) => (
        key !== idKey && key !== titleKey && key !== actionsKey && key !== this.#drag?.key && !widths.has(key)
      ));
      const share = flexible.length ? Math.floor(spare / flexible.length) : 0;
      const remainder = flexible.length ? spare % flexible.length : 0;
      flexible.forEach(({ index }, position) => {
        sizes[index] += share + (position < remainder ? 1 : 0);
      });
      // A blank trailing cell fills the viewport when the user has set every flexible width.
      const filler = flexible.length ? 0 : spare;
      const tableWidth = sizes.reduce((sum, width) => sum + width, filler);
      visible.forEach(({ header, handle }, index) => {
        const width = `${sizes[index]}px`;
        if (header.style.getPropertyValue('--taw-column-width') !== width) {
          header.style.setProperty('--taw-column-width', width);
        }
        handle.setAttribute('aria-valuenow', sizes[index]);
      });
      this.table.toggleAttribute('data-taw-fill', filler > 0);
      this.table.style.setProperty('--taw-fill-width', `${filler}px`);
      this.table.style.setProperty('--taw-table-width', `${tableWidth}px`);
      this.viewport.toggleAttribute('data-taw-overflow', tableWidth > this.#viewportWidth);
      this.#updateSticky();
    }

    #scheduleSticky = () => {
      if (this.#stickyFrame || !this.viewport.hasAttribute('data-taw-overflow')) return;
      this.#stickyFrame = requestAnimationFrame(() => {
        this.#stickyFrame = undefined;
        this.#updateSticky();
      });
    };

    #updateSticky() {
      if (!this.viewport.hasAttribute('data-taw-overflow')) return;
      const offset = Math.max(0, -this.viewport.getBoundingClientRect().top);
      this.viewport.style.setProperty('--taw-sticky-top', `${offset}px`);
    }

    #startDrag = (event) => {
      if (event.button !== 0 || this.#drag) return;
      const column = this.#columns.find(({ handle }) => handle === event.target);
      if (!column) return;
      event.preventDefault();
      event.stopPropagation();
      const width = column.header.getBoundingClientRect().width;
      this.#drag = { key: column.key, handle: column.handle, startX: event.clientX, startWidth: width, width, pointerId: event.pointerId };
      column.handle.setPointerCapture(event.pointerId);
      column.handle.dataset.tawActive = '';
      this.table.dataset.tawDragging = '';
    };

    #moveDrag = (event) => {
      if (event.pointerId !== this.#drag?.pointerId) return;
      const column = this.#columns.find(({ key }) => key === this.#drag.key);
      if (!column) return;
      const direction = getComputedStyle(this.table).direction === 'rtl' ? -1 : 1;
      const width = this.#clampWidth(column, this.#drag.startWidth + direction * (event.clientX - this.#drag.startX));
      if (width === this.#drag.width) return;
      this.#drag.width = width;
      this.layout();
    };

    #finishDrag = (event) => {
      if (event.pointerId !== this.#drag?.pointerId) return;
      const drag = this.#drag;
      this.#drag = undefined;
      delete drag.handle.dataset.tawActive;
      delete this.table.dataset.tawDragging;
      if (event.type === 'pointerup' && drag.width !== drag.startWidth) saveWidth(drag.key, drag.width);
      this.layout();
    };

    #resizeWithKeys = (event) => {
      if (!['ArrowLeft', 'ArrowRight'].includes(event.key)) return;
      const column = this.#columns.find(({ handle }) => handle === event.target);
      if (!column) return;
      event.preventDefault();
      event.stopPropagation();
      const distance = (event.shiftKey ? 24 : 8) * (event.key === 'ArrowRight' ? 1 : -1);
      saveWidth(column.key, this.#clampWidth(column, column.header.getBoundingClientRect().width + distance));
      this.layout();
    };

    disconnect() {
      this.#controls.abort();
      this.#tableObserver.disconnect();
      this.#viewportObserver.disconnect();
      cancelAnimationFrame(this.#refreshFrame);
      cancelAnimationFrame(this.#stickyFrame);
      for (const node of this.table.querySelectorAll('[data-taw-id], [data-taw-resizer]')) node.remove();
      for (const { header } of this.#columns) {
        delete header.dataset.tawColumn;
        header.style.removeProperty('--taw-column-width');
      }
      delete this.table.dataset.tawDragging;
      delete this.table.dataset.tawFill;
      delete this.table.dataset.tawTable;
      delete this.viewport.dataset.tawViewport;
      delete this.viewport.dataset.tawOverflow;
      this.table.style.removeProperty('--taw-table-width');
      this.table.style.removeProperty('--taw-fill-width');
      this.viewport.style.removeProperty('--taw-sticky-top');
    }
  }

  function reconcile() {
    pageFrame = undefined;
    const { pathname } = location;
    const table = accountSectionPath.test(pathname) ? document.querySelector(tableSelector) : null;
    // Telegram can change the URL for a dialog while the same ads list stays mounted.
    if (table === activeTable?.table) return;
    activeTable?.disconnect();
    activeTable = adsListEntryPath.test(pathname) && table?.tHead?.rows.length ? new AdsTable(table) : undefined;
  }

  function scheduleReconcile() {
    if (!pageFrame) pageFrame = requestAnimationFrame(reconcile);
  }

  new MutationObserver(scheduleReconcile).observe(document.documentElement, { childList: true, subtree: true });
  window.addEventListener('popstate', scheduleReconcile);
  window.navigation?.addEventListener('navigatesuccess', scheduleReconcile);
  reconcile();
})();
