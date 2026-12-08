import { useCallback, useEffect, useRef, useState } from "react";
import type { Session, SessionEvent } from "@konductor/schema";
import { formatApiError } from "../../lib/registry.js";
import {
  fetchSession,
  fetchSessionEvents,
  sessionStreamUrl,
  type SessionDetail,
  type SessionStreamMessage,
} from "../../lib/sessions.js";
import { firstOwnSeq, lastOwnSeq, mergeEvents } from "./timeline.js";

/** Events fetched per page when catching up or loading earlier history. */
export const EVENT_PAGE = 400;
/** While the socket is down, the log and session are re-read this often. */
const POLL_MS = 3000;
const MAX_BACKOFF_MS = 15000;

export type StreamState = "loading" | "live" | "reconnecting" | "polling" | "closed";

export interface SessionStream {
  detail: SessionDetail | null;
  session: Session | null;
  events: SessionEvent[];
  state: StreamState;
  error: string | null;
  /** Own events exist before the loaded window. */
  hasEarlier: boolean;
  loadEarlier: () => Promise<void>;
  /** Re-read the session detail (after an action), without touching the log. */
  refresh: () => Promise<void>;
}

/**
 * Catch-up then live tail for one session.
 *
 * 1. Read the detail, then the log: a forked session reads its whole log with the
 *    parent's events (`ancestry=1`); any other reads the last page only.
 * 2. Open `/stream?after=<last own seq>`; every `{events}` frame is merged by
 *    (session, seq), so replays are harmless, and `{session}` frames replace the row.
 * 3. On close, reconnect with exponential backoff from the last seq seen. Until a
 *    socket is open again the log and detail are polled over HTTP, so the view stays
 *    current even where WebSockets cannot reach the host.
 */
export function useSessionStream(sessionId: string): SessionStream {
  const [detail, setDetail] = useState<SessionDetail | null>(null);
  const [session, setSession] = useState<Session | null>(null);
  const [events, setEvents] = useState<SessionEvent[]>([]);
  const [state, setState] = useState<StreamState>("loading");
  const [error, setError] = useState<string | null>(null);
  const [hasEarlier, setHasEarlier] = useState(false);
  const eventsRef = useRef<SessionEvent[]>([]);
  eventsRef.current = events;

  const apply = useCallback((incoming: SessionEvent[]) => {
    if (incoming.length === 0) return;
    setEvents((current) => mergeEvents(current, incoming, sessionId));
  }, [sessionId]);

  const refresh = useCallback(async () => {
    const next = await fetchSession(sessionId);
    setDetail(next);
    setSession(next.session);
  }, [sessionId]);

  useEffect(() => {
    let disposed = false;
    let socket: WebSocket | null = null;
    let retryTimer: ReturnType<typeof setTimeout> | null = null;
    let pollTimer: ReturnType<typeof setInterval> | null = null;
    let attempt = 0;

    setDetail(null);
    setSession(null);
    setEvents([]);
    setState("loading");
    setError(null);
    setHasEarlier(false);

    const lastSeq = () => lastOwnSeq(eventsRef.current, sessionId);

    async function catchUp() {
      try {
        const fresh = await fetchSessionEvents(sessionId, { after: lastSeq(), limit: EVENT_PAGE });
        if (!disposed) apply(fresh);
        const next = await fetchSession(sessionId);
        if (disposed) return;
        setDetail(next);
        setSession(next.session);
      } catch {
        // The next poll or reconnect tries again.
      }
    }

    function startPolling() {
      if (pollTimer || disposed) return;
      pollTimer = setInterval(() => void catchUp(), POLL_MS);
    }

    function stopPolling() {
      if (pollTimer) clearInterval(pollTimer);
      pollTimer = null;
    }

    function connect() {
      if (disposed) return;
      let opened = false;
      try {
        socket = new WebSocket(sessionStreamUrl(sessionId, lastSeq()));
      } catch {
        scheduleReconnect();
        return;
      }
      socket.onopen = () => {
        opened = true;
        attempt = 0;
        stopPolling();
        setState("live");
      };
      socket.onmessage = (message) => {
        let frame: SessionStreamMessage;
        try {
          frame = JSON.parse(String(message.data)) as SessionStreamMessage;
        } catch {
          return;
        }
        if ("events" in frame && Array.isArray(frame.events)) apply(frame.events);
        if ("session" in frame && frame.session) {
          setSession(frame.session);
          setDetail((current) => (current ? { ...current, session: frame.session as Session } : current));
        }
      };
      socket.onclose = () => {
        socket = null;
        if (disposed) return;
        if (!opened) attempt += 1;
        scheduleReconnect();
      };
    }

    function scheduleReconnect() {
      if (disposed) return;
      setState(attempt > 2 ? "polling" : "reconnecting");
      void catchUp();
      startPolling();
      const delay = Math.min(1000 * 2 ** Math.min(attempt, 4), MAX_BACKOFF_MS);
      retryTimer = setTimeout(connect, delay);
    }

    void (async () => {
      try {
        const loaded = await fetchSession(sessionId);
        if (disposed) return;
        setDetail(loaded);
        setSession(loaded.session);
        const forked = loaded.session.forked_from !== null;
        const after = forked ? 0 : Math.max(0, loaded.session.last_seq - EVENT_PAGE);
        const initial = await fetchSessionEvents(sessionId, { after, limit: forked ? EVENT_PAGE * 5 : EVENT_PAGE, ancestry: forked });
        if (disposed) return;
        setEvents(mergeEvents([], initial, sessionId));
        setHasEarlier((firstOwnSeq(initial, sessionId) ?? after + 1) > 1 && !forked);
        connect();
      } catch (err) {
        if (disposed) return;
        setError(formatApiError(err));
        setState("closed");
      }
    })();

    return () => {
      disposed = true;
      if (retryTimer) clearTimeout(retryTimer);
      stopPolling();
      if (socket) {
        socket.onclose = null;
        socket.close();
      }
    };
  }, [sessionId, apply]);

  const loadEarlier = useCallback(async () => {
    const first = firstOwnSeq(eventsRef.current, sessionId);
    if (first === null || first <= 1) {
      setHasEarlier(false);
      return;
    }
    const after = Math.max(0, first - 1 - EVENT_PAGE);
    const earlier = await fetchSessionEvents(sessionId, { after, limit: first - 1 - after });
    apply(earlier);
    setHasEarlier(after > 0);
  }, [sessionId, apply]);

  return { detail, session, events, state, error, hasEarlier, loadEarlier, refresh };
}
