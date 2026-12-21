import { useEffect, useMemo, useRef, useState } from 'react';

type AutoSaveStatus = 'idle' | 'saving' | 'saved' | 'error';

interface UseTemplateAutoSaveParams {
  stateForAutoSave: unknown;
  loading: boolean;
  saving: boolean;
  productId?: number;
  isDataReady?: boolean;
  persistTemplateConfig: (message: string) => Promise<void>;
}

interface UseTemplateAutoSaveResult {
  autoSaveStatus: AutoSaveStatus;
  hasUnsavedChanges: boolean;
  triggerManualSave: (message: string) => Promise<void>;
}

const AUTO_SAVE_DEBOUNCE_MS = 2500;

export function useTemplateAutoSave({
  stateForAutoSave,
  loading,
  saving,
  productId,
  isDataReady = true,
  persistTemplateConfig,
}: UseTemplateAutoSaveParams): UseTemplateAutoSaveResult {
  const [autoSaveStatus, setAutoSaveStatus] = useState<AutoSaveStatus>('idle');
  const [hasUnsavedChanges, setHasUnsavedChanges] = useState(false);

  const initializedProductIdRef = useRef<number | undefined>(undefined);
  const lastSavedStateRef = useRef<string>('');
  const autoSaveInProgressRef = useRef(false);
  const persistTemplateConfigRef = useRef(persistTemplateConfig);
  const statusResetTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  persistTemplateConfigRef.current = persistTemplateConfig;

  const serializedState = useMemo(() => JSON.stringify(stateForAutoSave), [stateForAutoSave]);

  useEffect(() => {
    return () => {
      if (statusResetTimerRef.current) {
        clearTimeout(statusResetTimerRef.current);
      }
    };
  }, []);

  useEffect(() => {
    if (!productId || loading || !isDataReady) {
      if (initializedProductIdRef.current !== productId) {
        initializedProductIdRef.current = undefined;
        lastSavedStateRef.current = '';
        setHasUnsavedChanges(false);
      }
      return;
    }

    if (initializedProductIdRef.current !== productId) {
      initializedProductIdRef.current = productId;
      lastSavedStateRef.current = serializedState;
      setHasUnsavedChanges(false);
      return;
    }

    const hasChanges = serializedState !== lastSavedStateRef.current;
    setHasUnsavedChanges(hasChanges);
    if (!hasChanges || saving || autoSaveInProgressRef.current) return;

    const timer = setTimeout(() => {
      const autoSave = async () => {
        if (autoSaveInProgressRef.current) return;
        try {
          autoSaveInProgressRef.current = true;
          setAutoSaveStatus('saving');
          await persistTemplateConfigRef.current('');
          lastSavedStateRef.current = serializedState;
          setHasUnsavedChanges(false);
          setAutoSaveStatus('saved');
          if (statusResetTimerRef.current) clearTimeout(statusResetTimerRef.current);
          statusResetTimerRef.current = setTimeout(() => {
            setAutoSaveStatus((prev) => (prev === 'saved' ? 'idle' : prev));
          }, 2000);
        } catch (error) {
          console.error('Auto-save failed:', error);
          setAutoSaveStatus('error');
          if (statusResetTimerRef.current) clearTimeout(statusResetTimerRef.current);
          statusResetTimerRef.current = setTimeout(() => setAutoSaveStatus('idle'), 3000);
        } finally {
          autoSaveInProgressRef.current = false;
        }
      };

      void autoSave();
    }, AUTO_SAVE_DEBOUNCE_MS);

    return () => clearTimeout(timer);
  }, [serializedState, loading, saving, productId, isDataReady]);

  const triggerManualSave = async (message: string) => {
    const snapshot = serializedState;
    setAutoSaveStatus('saving');
    await persistTemplateConfigRef.current(message);
    lastSavedStateRef.current = snapshot;
    setHasUnsavedChanges(false);
    setAutoSaveStatus('saved');
    if (statusResetTimerRef.current) clearTimeout(statusResetTimerRef.current);
    statusResetTimerRef.current = setTimeout(() => {
      setAutoSaveStatus((prev) => (prev === 'saved' ? 'idle' : prev));
    }, 2000);
  };

  return {
    autoSaveStatus,
    hasUnsavedChanges,
    triggerManualSave,
  };
}

