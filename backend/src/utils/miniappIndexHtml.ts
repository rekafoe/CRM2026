import { MINIAPP_PRICE_TYPE_HELP_INNER_HTML } from './miniapp/miniappPriceTypeHelpInnerHtml';

function escapeInlineJson(value: unknown): string {
  return JSON.stringify(value).replace(/</g, '\\u003c');
}

export function renderMiniappIndexHtml(
  apiBase: string,
  options?: {
    catalogCategoryId?: number | null;
    organizationLogoUrl?: string | null;
    assetVersion?: string | null;
  }
): string {
  const base = apiBase.replace(/\/+$/, '');
  const assetVersion = String(options?.assetVersion || '').trim();
  const assetQuery = assetVersion ? `?v=${encodeURIComponent(assetVersion)}` : '';
  const runtimeConfig = escapeInlineJson({
    apiBase: base,
    catalogCategoryId: options?.catalogCategoryId ?? null,
    priceTypeHelpHtml: MINIAPP_PRICE_TYPE_HELP_INNER_HTML,
  });
  return `<!DOCTYPE html>
<html lang="ru">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width,initial-scale=1" />
  <title>PrintCore — онлайн-типография</title>
  <link rel="stylesheet" href="/miniapp-assets/miniapp.css${assetQuery}" />
  <script src="https://telegram.org/js/telegram-web-app.js"></script>
</head>
<body>
  <div class="miniapp-wrap">
    <nav id="miniapp-catalog-topbar" class="ipc-catalog-topbar" aria-label="Категории каталога" hidden></nav>
    <div id="miniapp-main"></div>
  </div>
  <div id="miniapp-nav" class="miniapp-nav" aria-label="Навигация"></div>
  <script>window.__MINIAPP_CONFIG__ = ${runtimeConfig};</script>
  <script src="/miniapp-assets/miniapp.js${assetQuery}"></script>
</body>
</html>`;
}
