export const MINIAPP_CLIENT_PART_NAVIGATION = `
  function miniappHistoryState(view, depth) {
    return {
      miniapp: true,
      view: view,
      depth: depth,
      orderDetailId: view === 'order_detail' ? out.orderDetailId : null,
      calcPid: view === 'calculator' ? out.calcPid : null
    };
  }
  function miniappHistoryDepth() {
    var state = window.history && window.history.state;
    return state && state.miniapp ? Math.max(0, Number(state.depth) || 0) : 0;
  }
  function miniappNavigate(view, opts) {
    var options = opts || {};
    var depth = miniappHistoryDepth();
    if (!options.replace && out.view !== view) depth += 1;
    var state = miniappHistoryState(view, depth);
    try {
      if (options.replace || out.view === view) window.history.replaceState(state, '', window.location.href);
      else window.history.pushState(state, '', window.location.href);
    } catch (e) {}
    out.view = view;
    if (options.render !== false) render();
  }
  function miniappApplyHistoryState(state) {
    if (!state || !state.miniapp || !state.view) return;
    if (state.view === 'calculator' && state.calcPid && String(state.calcPid) !== String(out.calcPid)) {
      out.calcPid = state.calcPid;
      out.calcSchema = null;
      out.calcResult = null;
      out.calcQuotesByType = null;
      out.calcErr = null;
      out.calcListItem = null;
      for (var i = 0; out.products && i < out.products.length; i++) {
        if (String(out.products[i].id) === String(state.calcPid)) {
          out.calcListItem = out.products[i];
          out.calcName = out.products[i].name || 'Товар';
          break;
        }
      }
    }
    out.orderDetailId = state.view === 'order_detail' ? state.orderDetailId : out.orderDetailId;
    out.view = state.view;
    if (out.view === 'calculator' && out.calcPid && !out.calcSchema) loadCalcSchema();
    else if (out.view === 'order_detail' && out.orderDetailId) loadOrderDetail();
    else if (out.view === 'orders') loadOrders();
    else render();
  }
  function miniappGoBack(fallback) {
    if (miniappHistoryDepth() > 0) {
      window.history.back();
      return;
    }
    miniappNavigate(fallback || 'catalog', { replace: true });
  }
  function syncMiniappBackButton() {
    var tg = window.Telegram && window.Telegram.WebApp;
    if (!tg || !tg.BackButton) return;
    try {
      var root = ['catalog', 'profile', 'cart', 'orders'].indexOf(out.view) >= 0 && miniappHistoryDepth() === 0;
      if (root) tg.BackButton.hide(); else tg.BackButton.show();
    } catch (e) {}
  }
`;
