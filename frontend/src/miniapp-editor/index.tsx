import React from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { ClientEditorRouter, type ClientEditorMode } from '../features/clientEditor/ClientEditorRouter';
import type { PublicDesignEditorAdapter } from '../features/publicDesignEditor/publicDesignEditorAdapter';
import type { PublicDesignBlankPageSpec } from '../features/publicDesignEditor/usePublicDesignBootstrap';
import type { PublicEditorDraftFile } from '../api';
import './miniappEditor.css';

export type MiniappEditorSession = {
  productId: number;
  typeId?: number | string;
  sizeId?: string;
  mode: ClientEditorMode;
  templateId?: number | null;
  souvenirBlankTemplateId?: number | null;
  blankPageSpec?: PublicDesignBlankPageSpec;
  initialDraftToken?: string | null;
  selectedParams?: Record<string, unknown>;
  printAreas?: unknown;
  productName: string;
};

export type MiniappEditorMountOptions = {
  apiBase: string;
  getAccessToken: () => string;
  session: MiniappEditorSession;
  onDraftTokenChange: (token: string) => void;
  onReadyForCart: (token: string) => void | Promise<void>;
  onExit: () => void;
};

declare global {
  interface Window {
    PrintCoreMiniappEditor?: {
      mount: (container: HTMLElement, options: MiniappEditorMountOptions) => void;
      unmount: (container: HTMLElement) => void;
    };
  }
}

const roots = new Map<HTMLElement, Root>();

function apiUrl(base: string, path: string): string {
  return `${base.replace(/\/+$/, '')}${path}`;
}

async function responseJson<T>(response: Response): Promise<T> {
  const body = await response.json().catch(() => null) as { message?: string; error?: string } | null;
  if (!response.ok) throw new Error(body?.message || body?.error || `HTTP ${response.status}`);
  return body as T;
}

function createAdapter(options: MiniappEditorMountOptions): PublicDesignEditorAdapter {
  const base = `${apiUrl(options.apiBase, '/api/miniapp/editor/drafts')}`;
  const headers = (json = false): Record<string, string> => ({
    Authorization: `Bearer ${options.getAccessToken()}`,
    ...(json ? { 'Content-Type': 'application/json' } : {}),
  });
  const uploadDraftFile = (
    token: string,
    file: File,
    onProgress?: (progress: number) => void,
  ): Promise<PublicEditorDraftFile> => new Promise((resolve, reject) => {
    const request = new XMLHttpRequest();
    request.open('POST', `${base}/${encodeURIComponent(token)}/files`);
    request.setRequestHeader('Authorization', `Bearer ${options.getAccessToken()}`);
    request.upload.onprogress = (event) => {
      if (event.lengthComputable) onProgress?.(Math.round((event.loaded / event.total) * 100));
    };
    request.onload = () => {
      const body = request.responseText ? JSON.parse(request.responseText) : null;
      if (request.status >= 200 && request.status < 300) resolve(body as PublicEditorDraftFile);
      else reject(new Error(body?.message || body?.error || `HTTP ${request.status}`));
    };
    request.onerror = () => reject(new Error('Нет ответа от сервера'));
    const data = new FormData();
    data.append('file', file);
    request.send(data);
  });
  return {
    createDraft: (payload) => fetch(base, {
      method: 'POST', headers: headers(true), body: JSON.stringify(payload),
    }).then((response) => responseJson(response)),
    getDraft: (token) => fetch(`${base}/${encodeURIComponent(token)}`, { headers: headers() })
      .then((response) => responseJson(response)),
    updateDraft: (token, patch) => fetch(`${base}/${encodeURIComponent(token)}`, {
      method: 'PATCH', headers: headers(true), body: JSON.stringify(patch),
    }).then((response) => responseJson(response)),
    listDraftFiles: (token) => fetch(`${base}/${encodeURIComponent(token)}/files`, { headers: headers() })
      .then((response) => responseJson(response)),
    uploadDraftFile,
  };
}

const MiniappEditorHost: React.FC<{ options: MiniappEditorMountOptions }> = ({ options }) => {
  const [error, setError] = React.useState<string | null>(null);
  const [completing, setCompleting] = React.useState(false);
  const adapter = React.useMemo(() => createAdapter(options), [options]);
  const session = options.session;

  const readyForCart = async (token: string) => {
    if (completing) return;
    try {
      setCompleting(true);
      setError(null);
      await options.onReadyForCart(token);
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : 'Не удалось добавить макет в корзину');
      setCompleting(false);
    }
  };

  return (
    <div className="miniapp-editor-shell">
      <div className="miniapp-editor-shell__bar">
        <button type="button" onClick={options.onExit} disabled={completing}>← Калькулятор</button>
        <strong>{session.productName}</strong>
      </div>
      {error ? <p className="miniapp-editor-shell__error" role="alert">{error}</p> : null}
      <ClientEditorRouter
        mode={session.mode}
        productId={session.productId}
        typeId={session.typeId}
        sizeId={session.sizeId}
        templateId={session.templateId}
        souvenirBlankTemplateId={session.souvenirBlankTemplateId}
        blankPageSpec={session.blankPageSpec}
        initialDraftToken={session.initialDraftToken}
        onDraftTokenChange={options.onDraftTokenChange}
        adapter={adapter}
        onReadyForCart={(token) => { void readyForCart(token); }}
        showClientActionBar
        orderButtonLabel={completing ? 'Добавляем…' : 'В корзину'}
        selectedParams={session.selectedParams}
        printAreas={session.printAreas}
      />
    </div>
  );
};

window.PrintCoreMiniappEditor = {
  mount(container, options) {
    roots.get(container)?.unmount();
    const root = createRoot(container);
    roots.set(container, root);
    root.render(<MiniappEditorHost options={options} />);
  },
  unmount(container) {
    const root = roots.get(container);
    if (!root) return;
    roots.delete(container);
    root.unmount();
  },
};
