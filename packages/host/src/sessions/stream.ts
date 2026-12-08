import type { ServerWebSocket } from "bun";
import type { Session, SessionEvent } from "@konductor/schema";
import { getSession, listEvents, subscribe } from "@konductor/store";
import type { SessionSupervisor } from "./supervisor.js";

/**
 * The live session event stream: `/sessions/:id/stream?after=<seq>` (and the same
 * at `/api/sessions/:id/stream` for the dashboard). A subscriber first gets every
 * event after `after` in pages, then live batches as they are recorded, as
 * `{ events: SessionEvent[] }`, plus `{ session: Session }` whenever the host
 * changes the session record (status, active run, title).
 */
export type SessionSocketData = {
  kind: "session";
  sessionId: string;
  after: number;
  unsubscribe?: () => void;
};

const PAGE = 500;

export function createSessionStreams(supervisor: SessionSupervisor) {
  const peers = new Map<string, Set<ServerWebSocket<SessionSocketData>>>();

  supervisor.onSessionChange((session) => {
    const set = peers.get(session.id);
    if (!set) return;
    const message = JSON.stringify({ session });
    for (const socket of set) socket.send(message);
  });

  return {
    async open(socket: ServerWebSocket<SessionSocketData>): Promise<void> {
      const { sessionId } = socket.data;
      let sent = socket.data.after;
      let caughtUp = false;
      const pending: SessionEvent[] = [];
      const deliver = (events: SessionEvent[]) => {
        const fresh = events.filter((event) => event.seq > sent);
        if (fresh.length === 0) return;
        sent = fresh[fresh.length - 1]!.seq;
        socket.send(JSON.stringify({ events: fresh }));
      };
      // Subscribe before the catch-up read so nothing recorded in between is lost;
      // live batches are held until the catch-up finished, then de-duplicated by seq.
      socket.data.unsubscribe = subscribe(sessionId, (events) => {
        if (caughtUp) deliver(events);
        else pending.push(...events);
      });
      const set = peers.get(sessionId) ?? new Set();
      set.add(socket);
      peers.set(sessionId, set);

      const session = await getSession(sessionId);
      if (session) socket.send(JSON.stringify({ session }));
      for (;;) {
        const page = await listEvents(sessionId, { after: sent, limit: PAGE });
        deliver(page);
        if (page.length < PAGE) break;
      }
      caughtUp = true;
      deliver(pending.sort((a, b) => a.seq - b.seq));
    },
    close(socket: ServerWebSocket<SessionSocketData>): void {
      socket.data.unsubscribe?.();
      const set = peers.get(socket.data.sessionId);
      if (!set) return;
      set.delete(socket);
      if (set.size === 0) peers.delete(socket.data.sessionId);
    },
    /** Sessions with at least one subscriber (tests, diagnostics). */
    watched(): string[] {
      return [...peers.keys()];
    },
  };
}

export type SessionStreams = ReturnType<typeof createSessionStreams>;
export type { Session };
