import {
  BroadcastEvent,
  type ClientToServerEvents,
  RadioEvent,
  type ServerToClientEvents,
  StoryEvent,
} from '@frequency/contracts';
import { io, type Socket } from 'socket.io-client';
import type { RadioConnection, ServerEvent } from './connection';

export const ACK_TIMEOUT_MS = 5000;

export type AppSocket = Socket<ServerToClientEvents, ClientToServerEvents>;

// RadioConnection over Socket.IO. By default io() connects to the page origin
// (the Vite dev server proxies /socket.io to the backend).
export function createSocketConnection(
  socket: AppSocket = io(),
  timeoutMs: number = ACK_TIMEOUT_MS,
): RadioConnection {
  return {
    tune: (payload) => socket.timeout(timeoutMs).emitWithAck(RadioEvent.Tune, payload),
    submit: (payload) => socket.timeout(timeoutMs).emitWithAck(StoryEvent.Submit, payload),

    onServerEvent(handler) {
      const emit = (event: ServerEvent) => handler(event);
      const onListeners: ServerToClientEvents[typeof RadioEvent.Listeners] = (payload) =>
        emit({ type: RadioEvent.Listeners, payload });
      const onSubmitted: ServerToClientEvents[typeof StoryEvent.Submitted] = (payload) =>
        emit({ type: StoryEvent.Submitted, payload });
      const onAir: ServerToClientEvents[typeof BroadcastEvent.OnAir] = (payload) =>
        emit({ type: BroadcastEvent.OnAir, payload });
      const onEnded: ServerToClientEvents[typeof BroadcastEvent.Ended] = (payload) =>
        emit({ type: BroadcastEvent.Ended, payload });

      socket.on(RadioEvent.Listeners, onListeners);
      socket.on(StoryEvent.Submitted, onSubmitted);
      socket.on(BroadcastEvent.OnAir, onAir);
      socket.on(BroadcastEvent.Ended, onEnded);
      return () => {
        socket.off(RadioEvent.Listeners, onListeners);
        socket.off(StoryEvent.Submitted, onSubmitted);
        socket.off(BroadcastEvent.OnAir, onAir);
        socket.off(BroadcastEvent.Ended, onEnded);
      };
    },

    onStatus(handler) {
      const onConnect = () => handler(true);
      const onDisconnect = () => handler(false);
      socket.on('connect', onConnect);
      socket.on('disconnect', onDisconnect);
      // The socket may already be connected before anyone subscribed.
      if (socket.connected) handler(true);
      return () => {
        socket.off('connect', onConnect);
        socket.off('disconnect', onDisconnect);
      };
    },
  };
}
