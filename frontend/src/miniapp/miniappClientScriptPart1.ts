import { bynIconInlineSpanHtmlForMiniapp } from './byn';

export const MINIAPP_CLIENT_PART1 = `
  var out = {
    token: null, me: null, products: null, productErr: null, orders: null, ordersErr: null,
    catalogCategory: null,
    cart: [], view: 'catalog', err: null, load: false, checkoutMsg: null, checkoutType: 'individual',
    checkoutLoading: false,
    checkoutIdempotencyKey: null,
    finalizeLoading: false,
    draftOrderId: null,
    draftItemIds: null,
    draftOrderNumber: null,
    draftUploadedItemIds: null,
    calcPid: null, calcName: '', calcListItem: null, calcSchema: null, calcErr: null, calcLoading: false, calcResult: null, calcQuotesByType: null,
    calcForm: { typeId: null, sizeId: null, matId: null, matPaperKey: null, qty: 1, printKey: '', priceType: '', cutting: false, cuttingRequired: false },
    orderDetailId: null, orderDetailData: null, orderDetailErr: null, orderDetailLoading: false,
    repeatOrderId: null,
    orderFileMsg: null, orderUploadLoading: false, orderPaymentLoading: false,
    postCheckoutNotice: null,
    checkoutFileByK: null,
    /** Нет макета — нужна помощь с дизайном (не требовать файлы; сводка как «только печать»). */
    checkoutDesignHelp: false,
    calcStagedLayout: null,
    calcOrderMode: 'own_layout', calcSelectedDesign: null, calcEditorDraftToken: null, calcEditorTemplateId: null, calcEditorSession: null,
    designTemplates: null, designTemplatesErr: null,
    checkoutFileProgress: null,
    /** Правка строки из корзины: при «В корзину» старая позиция с этим k удаляется. */
    calcEditCartKey: null,
    _pendingCalcRestore: null
  };
  var nav, main;
  function $(id) { return document.getElementById(id); }
  function esc(s) {
    if (s == null) return '';
    return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
  }
  function bynSpanHtml() {
    return ${JSON.stringify(bynIconInlineSpanHtmlForMiniapp())};
  }
  function h(tag, inner, cl) {
    var e = document.createElement(tag);
    if (cl) e.className = cl;
    if (inner != null) e.innerHTML = inner;
    return e;
  }
  function clearDraftCheckoutState() {
    out.draftOrderId = null;
    out.draftItemIds = null;
    out.draftOrderNumber = null;
    out.draftUploadedItemIds = null;
    out.checkoutIdempotencyKey = null;
    out.finalizeLoading = false;
  }
  function setNav() {
    var tabs = [ ['catalog', 'Каталог'], ['profile', 'Профиль'], ['cart', 'Корзина'], ['orders', 'Заказы'] ];
    nav.innerHTML = '';
    for (var i = 0; i < tabs.length; i++) {
      (function (key, label) {
        var b = h('button', esc(label), 'tab' + ((out.view === key || (key === 'orders' && out.view === 'order_detail')) ? ' tab-on' : ''));
        b.type = 'button';
        b.onclick = function () {
          if (out.view === 'order_detail') {
            out.orderDetailId = null;
            out.orderDetailData = null;
            out.orderDetailErr = null;
            out.orderFileMsg = null;
            out.orderUploadLoading = false;
          }
          out.checkoutMsg = null;
          out.postCheckoutNotice = null;
          miniappNavigate(key, { replace: true });
          if (key === 'catalog' && !out.products) loadProducts();
          if (key === 'orders' && typeof loadOrders === 'function') loadOrders();
        };
        nav.appendChild(b);
      })(tabs[i][0], tabs[i][1]);
    }
  }
  function rowHint(msg) { return h('p', esc(msg), 'hint'); }
  function cartLineKey(pid) { return 'p' + pid; }
  function isSimplifiedProduct(p) {
    return p && String(p.calculator_type || '').toLowerCase() === 'simplified';
  }
  function stripHtmlTags(s) {
    if (s == null || s === '') return '';
    return String(s).replace(/<[^>]+>/g, ' ').replace(/\\s+/g, ' ').trim();
  }
  function shortProductDescription(p) {
    var d = stripHtmlTags(p && p.description != null ? p.description : '');
    if (d.length > 160) d = d.slice(0, 157) + '…';
    return d;
  }
  function productCardImageSrc(p) {
    if (!p) return '';
    var raw = (p.image_url != null && String(p.image_url).trim() !== '') ? String(p.image_url).trim() : '';
    if (!raw && p.icon != null) {
      var ic = String(p.icon).trim();
      if (ic.indexOf('http') === 0 || ic.indexOf('//') === 0 || ic.charAt(0) === '/') raw = ic;
    }
    if (!raw) return '';
    if (raw.indexOf('http') === 0 || raw.indexOf('//') === 0) return raw;
    if (raw.charAt(0) === '/') return API_BASE + raw;
    return '';
  }
  function addToCart(p) {
    if (isSimplifiedProduct(p)) {
      out.calcPid = p.id;
      out.calcName = p.name || 'Товар';
      out.calcListItem = p;
      out.calcSchema = null;
      out.calcErr = null;
      out.calcResult = null;
      out.calcStagedLayout = null;
      out.calcOrderMode = 'own_layout';
      out.calcSelectedDesign = null;
      out.calcEditorDraftToken = null;
      out.calcEditorTemplateId = null;
      out.calcEditorSession = null;
      out.calcEditCartKey = null;
      out._pendingCalcRestore = null;
      out.calcForm = { typeId: null, sizeId: null, matId: null, matPaperKey: null, qty: 1, printKey: '', priceType: '', cutting: false, cuttingRequired: false };
      miniappNavigate('calculator');
      if (typeof loadCalcSchema === 'function') loadCalcSchema();
      else { out.calcErr = 'Калькулятор не загружен'; render(); }
      return;
    }
    var id = p.id, price = (p.min_price != null && p.min_price !== '') ? Number(p.min_price) : 0;
    if (!isFinite(price)) price = 0;
    var k = cartLineKey(id);
    var idx = -1;
    for (var i = 0; i < out.cart.length; i++) { if (out.cart[i].k === k) { idx = i; break; } }
    clearDraftCheckoutState();
    if (idx >= 0) out.cart[idx].qty += 1; else {
      var pn = p.name || 'Товар';
      var priceTypeKey = String(p && (p.priceType || p.price_type || '') || '').trim();
      out.cart.push({
        k: k, pid: id, name: p.name, price: price, qty: 1, type: String(id),
        params: {
          productId: id,
          productName: pn,
          source: 'miniapp',
          ...(priceTypeKey ? { priceType: priceTypeKey } : {}),
          description: pn + ' — из каталога Mini App',
          parameterSummary: [
            { label: 'Продукт', value: pn },
            { label: 'Источник', value: 'Mini App, каталог' }
          ]
        }
      });
    }
    miniappNavigate('cart');
  }
  function setQty(k, d) {
    for (var i = 0; i < out.cart.length; i++) {
      if (out.cart[i].k !== k) continue;
      clearDraftCheckoutState();
      out.cart[i].qty = Math.max(1, out.cart[i].qty + d);
      render();
      return;
    }
  }
  function removeLine(k) {
    var a = [];
    for (var i = 0; i < out.cart.length; i++) { if (out.cart[i].k !== k) a.push(out.cart[i]); }
    clearDraftCheckoutState();
    out.cart = a;
    if (out.checkoutFileByK && out.checkoutFileByK[k]) { try { delete out.checkoutFileByK[k]; } catch (e) {} }
    render();
  }
  function cartToItems() {
    var items = [];
    for (var i = 0; i < out.cart.length; i++) {
      var c = out.cart[i];
      var p = c.params || {};
      var pt = p.priceType || p.price_type || '';
      var item = { type: c.type, params: c.params, price: c.price, quantity: c.qty };
      if (pt) item.priceType = pt;
      if (Array.isArray(c.components) && c.components.length > 0) item.components = c.components;
      items.push(item);
    }
    return items;
  }
  function subtotal() {
    var t = 0;
    for (var i = 0; i < out.cart.length; i++) t += out.cart[i].price * out.cart[i].qty;
    return Math.round(t * 100) / 100;
  }
  function cartLineSummaryEsc(line) {
    var name = (line.params && line.params.productName) ? String(line.params.productName) : String(line.name || 'Позиция');
    var lineTot = Math.round(line.price * line.qty * 100) / 100;
    var unit = Math.round(line.price * 100) / 100;
    return esc(name) + ' — ' + line.qty + ' шт — ' + lineTot + bynSpanHtml() + ' — ' + unit + bynSpanHtml() + ' за 1 ед.';
  }
  function renderProfile() {
    var box = h('div', '', 'section');
    if (out.load) { box.appendChild(rowHint('Вход…')); return box; }
    if (out.err) { box.appendChild(rowHint('Ошибка: ' + out.err)); return box; }
    if (!out.me || !out.me.telegram) { box.appendChild(rowHint('Нет данных профиля.')); return box; }
    var t = out.me.telegram || {};
    box.appendChild(h('div', 'Профиль', 'section-head'));
    var prPanel = h('div', '', 'ipc-panel');
    var prInner = h('div', '', 'ipc-detail-block');
    prInner.appendChild(h('p', 'Имя: ' + esc(t.first_name || '—') + (t.last_name ? ' ' + esc(t.last_name) : ''), 'line'));
    prInner.appendChild(h('p', 'Username: ' + (t.username ? '@' + esc(t.username) : '—'), 'line'));
    prInner.appendChild(h('p', 'Статус: ' + esc(t.role || 'клиент'), 'line'));
    if (out.me.crm && out.me.crm.phone) {
      prInner.appendChild(h('p', 'Телефон в CRM: ' + esc(out.me.crm.phone), 'line'));
    }
    prPanel.appendChild(prInner);
    box.appendChild(prPanel);
    return box;
  }
  function catalogCategoryDisplayName(name) {
    if (name === 'Печать фото') return 'Фотопечать';
    if (name === 'Широкоформатная печать') return 'Широкоформат';
    if (name === 'Наклейки') return 'Наклейки, стикеры';
    if (name === 'Сувенирная продукция') return 'Сувениры';
    return name;
  }
  function renderCatalog() {
    var box = h('div', '', 'section');
    if (out.productErr) box.appendChild(rowHint(out.productErr));
    if (!out.products) { box.appendChild(rowHint('Загрузка каталога…')); return box; }
    if (out.products.length === 0) { box.appendChild(h('p', 'Нет товаров для сайта (forSite).', 'hint ipc-empty')); return box; }
    if (out.catalogCategory == null) {
      out.catalogCategory = typeof CATALOG_CATEGORY_ID === 'number' && CATALOG_CATEGORY_ID > 0 ? String(CATALOG_CATEGORY_ID) : 'all';
    }
    var categories = [];
    var categoryCounts = {};
    for (var ci = 0; ci < out.products.length; ci++) {
      var cp = out.products[ci];
      var categoryId = String(cp.category_id || 'other');
      if (!categoryCounts[categoryId]) {
        categoryCounts[categoryId] = 0;
        categories.push({ id: categoryId, name: cp.category_name || 'Другие товары' });
      }
      categoryCounts[categoryId] += 1;
    }
    categories.sort(function (a, b) { return a.name.localeCompare(b.name, 'ru'); });
    if (out.catalogCategory !== 'all' && !categoryCounts[out.catalogCategory]) out.catalogCategory = 'all';
    box.appendChild(h('div', 'Каталог', 'section-head'));
    box.appendChild(h('p', 'Полиграфия, фото, наклейки, сувениры и широкоформатная печать.', 'hint ipc-catalog-lead'));
    var tabs = $('miniapp-catalog-topbar');
    tabs.innerHTML = '';
    function addCategoryButton(id, label, count) {
      var active = out.catalogCategory === id;
      var b = h('button', esc(catalogCategoryDisplayName(label)) + ' <span>' + count + '</span>', 'ipc-catalog-category' + (active ? ' ipc-catalog-category--on' : ''));
      b.type = 'button';
      b.setAttribute('aria-pressed', active ? 'true' : 'false');
      b.onclick = function () { out.catalogCategory = id; render(); };
      tabs.appendChild(b);
    }
    addCategoryButton('all', 'Все', out.products.length);
    for (var ti = 0; ti < categories.length; ti++) {
      addCategoryButton(categories[ti].id, categories[ti].name, categoryCounts[categories[ti].id]);
    }
    var products = [];
    for (var pi = 0; pi < out.products.length; pi++) {
      if (out.catalogCategory === 'all' || String(out.products[pi].category_id || 'other') === out.catalogCategory) {
        products.push(out.products[pi]);
      }
    }
    var grid = h('div', '', 'catalog-grid ipc-catalog-grid');
    for (var i = 0; i < products.length; i++) {
      (function (p) {
        var row = h('button', '', 'card ipc-card ipc-catalog-card');
        row.type = 'button';
        row.onclick = function () { addToCart(p); };
        var imgSrc = productCardImageSrc(p);
        var media = h('span', '', 'ipc-catalog-card__media' + (imgSrc ? '' : ' ipc-catalog-card__media--empty'));
        if (imgSrc) {
          var im = document.createElement('img');
          im.className = 'ipc-catalog-card__img';
          im.alt = String(p.name || 'Товар');
          im.loading = 'lazy';
          im.src = imgSrc;
          media.appendChild(im);
        } else {
          media.appendChild(h('span', 'Нет превью', 'ipc-catalog-card__placeholder'));
        }
        row.appendChild(media);
        var footer = h('span', '', 'ipc-catalog-card__footer');
        footer.appendChild(h('span', esc(p.name || 'Товар'), 'ipc-catalog-card__title'));
        var meta = h('span', '', 'ipc-catalog-card__meta-row');
        var price = Number(p.min_price) > 0
          ? '<span class="ipc-catalog-card__price">от ' + esc(p.min_price) + bynSpanHtml() + '</span>'
          : '<span class="ipc-catalog-card__cta">Заказать</span>';
        meta.innerHTML = price + '<span class="ipc-catalog-card__arrow" aria-hidden="true"><svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round"><line x1="5" y1="12" x2="19" y2="12" /><polyline points="12 5 19 12 12 19" /></svg></span>';
        footer.appendChild(meta);
        row.appendChild(footer);
        grid.appendChild(row);
      })(products[i]);
    }
    box.appendChild(grid);
    return box;
  }
  function orderMetaUnavail() {
    return out.orders && out.orders.meta && out.orders.meta.telegram_orders === false;
  }
  function renderOrders() {
    var box = h('div', '', 'section');
    box.appendChild(h('div', 'Мои заказы', 'section-head'));
    if (out.postCheckoutNotice) {
      box.appendChild(h('p', esc(out.postCheckoutNotice), 'okmsg'));
    }
    if (out.ordersErr) box.appendChild(rowHint(out.ordersErr));
    if (!out.orders) { box.appendChild(rowHint('Загрузка…')); return box; }
    if (orderMetaUnavail()) { box.appendChild(rowHint('Список заказов пока недоступен (нужна миграция telegram_chat_id).')); return box; }
    var list = out.orders.orders || [];
    if (list.length === 0) { box.appendChild(h('p', 'Заказов пока нет.', 'hint ipc-empty')); return box; }
    var panel = h('div', '', 'ipc-panel');
    var listEl = h('div', '', 'ipc-list');
    for (var j = 0; j < list.length; j++) {
      (function (o) {
        var row = h('div', '', 'ipc-list__row');
        var top = h('div', '', 'ipc-list__row-top');
        var left = h('div', '', '');
        left.appendChild(h('div', esc(o.number || '—'), 'ipc-list__title'));
        var chip = document.createElement('span');
        chip.className = 'ipc-chip ipc-chip--slate';
        chip.textContent = o.status_name ? String(o.status_name) : ('Статус ' + o.status);
        top.appendChild(left);
        top.appendChild(chip);
        row.appendChild(top);
        if (o.created_at) row.appendChild(h('div', esc(o.created_at), 'ipc-list__meta'));
        var act = h('div', '', 'ipc-list__actions ipc-list__actions--wide');
        var op = h('button', 'Открыть', 'primary');
        op.type = 'button';
        op.onclick = function () {
          out.orderDetailId = o.id;
          out.orderDetailData = null;
          out.orderDetailErr = null;
          out.orderFileMsg = null;
          miniappNavigate('order_detail');
          if (typeof loadOrderDetail === 'function') loadOrderDetail(); else render();
        };
        act.appendChild(op);
        row.appendChild(act);
        listEl.appendChild(row);
      })(list[j]);
    }
    panel.appendChild(listEl);
    box.appendChild(panel);
    return box;
  }
  function addField(form, text, el) {
    var w = h('div', '', 'field');
    var lab = document.createElement('label');
    var sp = document.createElement('span');
    sp.textContent = text;
    lab.appendChild(sp);
    lab.appendChild(el);
    w.appendChild(lab);
    form.appendChild(w);
  }
  function miniappLaunchOrderId() {
    try {
      var params = new URLSearchParams(window.location.search || '');
      var raw = params.get('order') || params.get('startapp') || '';
      if (!raw && window.Telegram && window.Telegram.WebApp && window.Telegram.WebApp.initDataUnsafe) {
        raw = window.Telegram.WebApp.initDataUnsafe.start_param || '';
      }
      var id = parseInt(String(raw).replace(/^order[_-]?/i, ''), 10);
      if (id > 0) return id;
    } catch (e) {}
    return null;
  }
  function miniappLaunchRepeatOrderId() {
    try {
      var params = new URLSearchParams(window.location.search || '');
      var id = parseInt(String(params.get('repeat') || ''), 10);
      if (id > 0) return id;
    } catch (e) {}
    return null;
  }
`;
