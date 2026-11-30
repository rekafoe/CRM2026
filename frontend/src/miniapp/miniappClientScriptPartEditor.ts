export const MINIAPP_CLIENT_PART_EDITOR = `
  var _miniappEditorPromise = null;
  var _miniappEditorContainer = null;
  function miniappEditorConfig() {
    var s = calcSimp();
    if (!s) return null;
    var mode = String(s.design_editor_mode || '').trim();
    if (['single', 'multipage', 'souvenir_3d'].indexOf(mode) < 0 && out.calcSelectedDesign && out.calcSelectedDesign.spec) {
      try {
        var spec = typeof out.calcSelectedDesign.spec === 'string' ? JSON.parse(out.calcSelectedDesign.spec) : out.calcSelectedDesign.spec;
        var templateMode = String(spec.editorKind || (spec.designState && spec.designState.editorKind) || '');
        if (['single', 'multipage', 'souvenir_3d'].indexOf(templateMode) >= 0) mode = templateMode;
      } catch (e) {}
    }
    if (['single', 'multipage', 'souvenir_3d'].indexOf(mode) < 0) {
      mode = s.multiPageStructure || Number(s.pages) > 1 ? 'multipage' : 'single';
    }
    var size = calcSelectedSize();
    var cfg = getTypeConfigForCurrentSubtype();
    var pageCount = Number(cfg && cfg.pages || s.pages || 1);
    return {
      productId: Number(out.calcPid),
      typeId: out.calcForm.typeId,
      sizeId: out.calcForm.sizeId != null ? String(out.calcForm.sizeId) : undefined,
      mode: mode,
      souvenirBlankTemplateId: Number(s.souvenirBlankTemplateId) || null,
      blankPageSpec: {
        widthMm: Number(size && size.width_mm) || 90,
        heightMm: Number(size && size.height_mm) || 50,
        pageCount: Math.max(1, Math.floor(pageCount) || 1),
        title: out.calcName || 'Макет'
      },
      printAreas: s.printAreas,
      productName: out.calcName || 'Макет'
    };
  }
  function miniappEditorSupported() { return !!miniappEditorConfig(); }
  function miniappDesignCode(template) {
    var code = String(template && template.design_code || '').trim();
    if (code) return code;
    var id = Number(template && template.id);
    return id > 0 ? ('000000' + String(id)).slice(-6) : '';
  }
  function miniappDesignPreview(template) {
    var raw = String(template && (template.site_preview_url || template.preview_url) || '').trim();
    if (!raw) return '';
    if (/^https?:\\/\\//i.test(raw)) return raw;
    return raw.charAt(0) === '/' ? API_BASE + raw : '';
  }
  function miniappDesignTitle(template) {
    var note = String(template && (template.short_note || template.note || template.description) || '').trim();
    if (note && !/^\\d+$/.test(note)) return note;
    var category = String(template && template.category || '').trim();
    return category && !/^\\d+$/.test(category) ? category : 'Макет ' + miniappDesignCode(template);
  }
  function openMiniappDesignGallery() {
    if (!miniappEditorSupported()) return;
    out.checkoutDesignHelp = false;
    out.calcOrderMode = 'pick_template';
    out.designTemplates = null;
    out.designTemplatesErr = null;
    miniappNavigate('designs');
    var query = '?productId=' + encodeURIComponent(String(out.calcPid)) +
      '&typeId=' + encodeURIComponent(String(out.calcForm.typeId || '')) +
      '&sizeId=' + encodeURIComponent(String(out.calcForm.sizeId || ''));
    miniappRequestJson('/api/design-templates/public' + query, { auth: false, retry401: false })
      .then(function (x) {
        if (!x.ok) throw new Error(x.j && (x.j.message || x.j.error) || 'Не удалось загрузить дизайны');
        out.designTemplates = Array.isArray(x.j) ? x.j : (Array.isArray(x.j && x.j.data) ? x.j.data : []);
        render();
      })
      .catch(function (e) { out.designTemplates = []; out.designTemplatesErr = e.message || String(e); render(); });
  }
  function selectMiniappDesign(template) {
    out.calcSelectedDesign = template;
    out.calcOrderMode = 'pick_template';
    out.calcEditorDraftToken = null;
    openMiniappEditor(template.id);
  }
  function openMiniappBlankEditor() {
    if (!miniappEditorSupported()) return;
    out.checkoutDesignHelp = false;
    out.calcOrderMode = 'create_design';
    out.calcSelectedDesign = null;
    out.calcEditorDraftToken = null;
    openMiniappEditor(null);
  }
  function openMiniappEditor(templateId) {
    out.calcEditorTemplateId = templateId != null ? Number(templateId) : null;
    out.calcEditorSession = miniappEditorConfig();
    miniappNavigate('editor');
  }
  function renderMiniappDesignGallery() {
    var box = h('div', '', 'section ipc-design-gallery');
    var back = h('button', '← Калькулятор', 'small');
    back.type = 'button';
    back.onclick = function () { miniappGoBack('calculator'); };
    box.appendChild(back);
    box.appendChild(h('h2', 'Готовые дизайны', 'section-head'));
    box.appendChild(h('p', 'Выберите макет: фото и текст можно заменить в редакторе.', 'hint'));
    if (out.designTemplatesErr) box.appendChild(h('p', esc(out.designTemplatesErr), 'ipc-calculator__error'));
    if (!out.designTemplates) { box.appendChild(rowHint('Загружаем дизайны…')); return box; }
    if (!out.designTemplates.length) { box.appendChild(h('p', 'Для этого формата пока нет готовых дизайнов.', 'hint ipc-empty')); return box; }
    var grid = h('div', '', 'ipc-design-gallery__grid');
    out.designTemplates.forEach(function (template) {
      var card = h('button', '', 'ipc-design-template');
      card.type = 'button';
      card.onclick = function () { selectMiniappDesign(template); };
      var src = miniappDesignPreview(template);
      var media = h('span', '', 'ipc-design-template__media');
      if (src) {
        var image = document.createElement('img');
        image.src = src;
        image.alt = miniappDesignTitle(template);
        image.loading = 'lazy';
        media.appendChild(image);
      } else media.appendChild(h('span', 'Макет ' + esc(miniappDesignCode(template)), 'ipc-design-template__placeholder'));
      card.appendChild(media);
      card.appendChild(h('strong', esc(miniappDesignTitle(template)), 'ipc-design-template__title'));
      var fee = Number(template.usage_fee);
      card.appendChild(h('span', fee > 0 ? 'Дизайн: ' + fee + ' BYN' : 'Дизайн включён', 'ipc-design-template__meta'));
      grid.appendChild(card);
    });
    box.appendChild(grid);
    return box;
  }
  function renderMiniappEditorView() {
    var box = h('div', '', 'miniapp-editor-host');
    box.appendChild(rowHint('Загружаем редактор…'));
    return box;
  }
  function miniappEditorAssetBase() { return API_BASE + '/miniapp-assets/'; }
  function loadMiniappEditorBundle() {
    if (window.PrintCoreMiniappEditor) return Promise.resolve(window.PrintCoreMiniappEditor);
    if (_miniappEditorPromise) return _miniappEditorPromise;
    _miniappEditorPromise = new Promise(function (resolve, reject) {
      if (!window.process) window.process = { env: { NODE_ENV: 'production' }, browser: true };
      var css = document.createElement('link');
      css.rel = 'stylesheet';
      css.href = miniappEditorAssetBase() + 'miniapp-editor.css';
      document.head.appendChild(css);
      var script = document.createElement('script');
      script.src = miniappEditorAssetBase() + 'miniapp-editor.js';
      script.onload = function () { window.PrintCoreMiniappEditor ? resolve(window.PrintCoreMiniappEditor) : reject(new Error('Редактор не инициализирован')); };
      script.onerror = function () { reject(new Error('Не удалось загрузить редактор')); };
      document.head.appendChild(script);
    }).catch(function (e) { _miniappEditorPromise = null; throw e; });
    return _miniappEditorPromise;
  }
  function mountMiniappEditor(container) {
    if (!out.calcEditorSession || !container) return;
    loadMiniappEditorBundle().then(function (editor) {
      if (out.view !== 'editor' || !container.isConnected) return;
      container.innerHTML = '';
      _miniappEditorContainer = container;
      var session = out.calcEditorSession;
      session.templateId = out.calcEditorTemplateId;
      session.initialDraftToken = out.calcEditorDraftToken;
      session.selectedParams = buildCalcPayload();
      editor.mount(container, {
        apiBase: API_BASE,
        getAccessToken: function () { return out.token || ''; },
        session: session,
        onDraftTokenChange: function (token) { out.calcEditorDraftToken = token; },
        onReadyForCart: function (token) {
          out.calcEditorDraftToken = token;
          out.checkoutDesignHelp = false;
          out.calcStagedLayout = null;
          calcAddToCart();
        },
        onExit: function () { miniappGoBack('calculator'); }
      });
    }).catch(function (e) {
      container.innerHTML = '';
      var back = h('button', '← Калькулятор', 'small');
      back.type = 'button';
      back.onclick = function () { miniappGoBack('calculator'); };
      container.appendChild(back);
      container.appendChild(h('p', esc(e.message || String(e)), 'ipc-calculator__error'));
    });
  }
  function miniappUnmountEditor() {
    if (_miniappEditorContainer && window.PrintCoreMiniappEditor) {
      try { window.PrintCoreMiniappEditor.unmount(_miniappEditorContainer); } catch (e) {}
    }
    _miniappEditorContainer = null;
  }
`;
