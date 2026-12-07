/**
 * Сигналинг видеоняни: обмен SDP/ICE между телефоном-камерой и телефонами
 * родителей. Видео и звук идут напрямую между телефонами (WebRTC P2P), сервер
 * только передаёт короткие сообщения. Всё в памяти: после перезапуска сервера
 * телефоны просто переподключаются.
 *
 * Транспорт — long-poll поверх обычного JSON API: проходит через тот же nginx
 * (/api/*) без WebSocket и без отдельной настройки прокси.
 */

export type NannyRole = 'camera' | 'parent';
export type SignalType = 'hello' | 'offer' | 'answer' | 'ice' | 'bye' | 'alert' | 'state';

export type Peer = { deviceId: string; role: NannyRole; label: string; owner: string; lastSeen: number };
export type Message = { seq: number; from: string; fromRole: NannyRole; to: string | null; type: SignalType; data: unknown; at: number };

type Waiter = { deviceId: string; after: number; wake: () => void };

type Room = { peers: Map<string, Peer>; messages: Message[]; waiters: Set<Waiter> };

const PEER_TTL_MS = 30_000;
const MESSAGE_TTL_MS = 60_000;
const MAX_MESSAGES = 500;

export class NannyHub {
  private readonly rooms = new Map<string, Room>();
  private seq = 0;

  constructor(private readonly now: () => number) {}

  private room(familyId: string): Room {
    let room = this.rooms.get(familyId);
    if (!room) {
      room = { peers: new Map(), messages: [], waiters: new Set() };
      this.rooms.set(familyId, room);
    }
    return room;
  }

  private prune(room: Room): void {
    const now = this.now();
    for (const [id, peer] of room.peers) if (now - peer.lastSeen > PEER_TTL_MS) room.peers.delete(id);
    const keepFrom = room.messages.findIndex((m) => now - m.at <= MESSAGE_TTL_MS);
    if (keepFrom === -1) room.messages.length = 0;
    else if (keepFrom > 0) room.messages.splice(0, keepFrom);
    if (room.messages.length > MAX_MESSAGES) room.messages.splice(0, room.messages.length - MAX_MESSAGES);
  }

  /** Отметить присутствие телефона в комнате семьи. */
  touch(familyId: string, peer: Omit<Peer, 'lastSeen'>): void {
    const room = this.room(familyId);
    room.peers.set(peer.deviceId, { ...peer, lastSeen: this.now() });
  }

  leave(familyId: string, deviceId: string): void {
    this.room(familyId).peers.delete(deviceId);
  }

  peers(familyId: string, except?: string): Peer[] {
    const room = this.room(familyId);
    this.prune(room);
    return [...room.peers.values()].filter((p) => p.deviceId !== except);
  }

  get cursor(): number {
    return this.seq;
  }

  /** Сообщение конкретному телефону (to) или всем остальным в семье (to = null). */
  send(familyId: string, msg: Omit<Message, 'seq' | 'at'>): Message {
    const room = this.room(familyId);
    this.prune(room);
    const full: Message = { ...msg, seq: ++this.seq, at: this.now() };
    room.messages.push(full);
    for (const w of [...room.waiters]) if (this.visible(full, w.deviceId)) w.wake();
    return full;
  }

  private visible(m: Message, deviceId: string): boolean {
    return m.from !== deviceId && (m.to === null || m.to === deviceId);
  }

  inbox(familyId: string, deviceId: string, after: number): Message[] {
    const room = this.room(familyId);
    this.prune(room);
    return room.messages.filter((m) => m.seq > after && this.visible(m, deviceId));
  }

  /** Дождаться сообщений после `after` не дольше holdMs. */
  async wait(familyId: string, deviceId: string, after: number, holdMs: number, signal?: AbortSignal): Promise<Message[]> {
    const ready = this.inbox(familyId, deviceId, after);
    if (ready.length || holdMs <= 0) return ready;
    const room = this.room(familyId);
    await new Promise<void>((resolve) => {
      const waiter: Waiter = { deviceId, after, wake: () => done() };
      const timer = setTimeout(() => done(), holdMs);
      const done = () => {
        clearTimeout(timer);
        room.waiters.delete(waiter);
        signal?.removeEventListener('abort', done);
        resolve();
      };
      room.waiters.add(waiter);
      signal?.addEventListener('abort', done, { once: true });
    });
    return this.inbox(familyId, deviceId, after);
  }

  /** Разбудить всех ждущих (остановка сервера). */
  close(): void {
    for (const room of this.rooms.values()) for (const w of [...room.waiters]) w.wake();
  }
}
