'use client';

import { useEffect, useRef, useState } from 'react';

export type SseConnectionState =
  | 'idle'
  | 'connecting'
  | 'open'
  | 'reconnecting'
  | 'error';

export function useEventSource<T>(
  url: string | null,
  options: {
    enabled?: boolean;
    onEvent?: (data: T) => void;
    onErrorStatus?: () => void;
  } = {},
): {
  lastEvent: T | null;
  connectionState: SseConnectionState;
} {
  const { enabled = true, onEvent, onErrorStatus } = options;
  const [lastEvent, setLastEvent] = useState<T | null>(null);
  const [connectionState, setConnectionState] = useState<SseConnectionState>('idle');

  const onEventRef = useRef(onEvent);
  const onErrorRef = useRef(onErrorStatus);
  onEventRef.current = onEvent;
  onErrorRef.current = onErrorStatus;

  useEffect(() => {
    if (!url || !enabled) {
      setConnectionState('idle');
      return;
    }

    let cancelled = false;
    let es: EventSource | null = null;
    let retryTimer: ReturnType<typeof setTimeout> | null = null;
    let retryDelayMs = 1000;

    const connect = () => {
      if (cancelled) return;
      setConnectionState((prev) => (prev === 'idle' ? 'connecting' : 'reconnecting'));

      es = new EventSource(url);

      es.onopen = () => {
        if (cancelled) return;
        retryDelayMs = 1000;
        setConnectionState('open');
      };

      es.onmessage = (msg) => {
        if (cancelled) return;
        try {
          const parsed = JSON.parse(msg.data) as T;
          setLastEvent(parsed);
          onEventRef.current?.(parsed);
        } catch {
          // ignore malformed event payload
        }
      };

      es.onerror = () => {
        if (cancelled) return;
        es?.close();
        es = null;
        setConnectionState('reconnecting');
        onErrorRef.current?.();

        const delay = retryDelayMs;
        retryDelayMs = Math.min(8000, retryDelayMs * 2);
        retryTimer = setTimeout(connect, delay);
      };
    };

    connect();

    return () => {
      cancelled = true;
      if (retryTimer) clearTimeout(retryTimer);
      if (es) {
        es.close();
        es = null;
      }
    };
  }, [url, enabled]);

  return { lastEvent, connectionState };
}

