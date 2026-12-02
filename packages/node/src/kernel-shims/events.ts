// Minimal EventEmitter shim scoped strictly to memfs inside the kernel Worker.
// Keeps listener storage lazily allocated so Node/Link inodes without active
// watchers avoid per-inode Map allocation.

export type EventKey = string | symbol;
export type Listener = (...args: unknown[]) => void;

interface ListenerEntry {
  fn: Listener;
  once: boolean;
}

export class EventEmitter {
  static defaultMaxListeners = 10;
  private _events: Map<EventKey, ListenerEntry[]> | undefined;
  private _maxListeners: number | undefined;

  setMaxListeners(n: number): this {
    if (typeof n !== 'number' || n < 0 || Number.isNaN(n)) {
      throw new RangeError(
        `The value of "n" is out of range. It must be a non-negative number. Received ${String(n)}`,
      );
    }
    this._maxListeners = n;
    return this;
  }

  getMaxListeners(): number {
    return this._maxListeners ?? EventEmitter.defaultMaxListeners;
  }

  addListener(type: EventKey, listener: Listener): this {
    return this.on(type, listener);
  }

  on(type: EventKey, listener: Listener): this {
    if (typeof listener !== 'function') {
      throw new TypeError('The "listener" argument must be of type function.');
    }
    if (!this._events) this._events = new Map();
    const list = this._events.get(type);
    const entry: ListenerEntry = { fn: listener, once: false };
    if (list) list.push(entry);
    else this._events.set(type, [entry]);
    return this;
  }

  once(type: EventKey, listener: Listener): this {
    if (typeof listener !== 'function') {
      throw new TypeError('The "listener" argument must be of type function.');
    }
    if (!this._events) this._events = new Map();
    const list = this._events.get(type);
    const entry: ListenerEntry = { fn: listener, once: true };
    if (list) list.push(entry);
    else this._events.set(type, [entry]);
    return this;
  }

  off(type: EventKey, listener: Listener): this {
    return this.removeListener(type, listener);
  }

  removeListener(type: EventKey, listener: Listener): this {
    if (typeof listener !== 'function') {
      throw new TypeError('The "listener" argument must be of type function.');
    }
    const list = this._events?.get(type);
    if (!list) return this;
    for (let i = list.length - 1; i >= 0; i--) {
      if (list[i]?.fn === listener) {
        list.splice(i, 1);
        if (list.length === 0) this._events?.delete(type);
        break;
      }
    }
    return this;
  }

  removeAllListeners(type?: EventKey): this {
    if (!this._events) return this;
    if (type === undefined) this._events.clear();
    else this._events.delete(type);
    return this;
  }

  listeners(type: EventKey): Listener[] {
    const list = this._events?.get(type);
    return list ? list.map((entry) => entry.fn) : [];
  }

  listenerCount(type: EventKey): number {
    return this._events?.get(type)?.length ?? 0;
  }

  emit(type: EventKey, ...args: unknown[]): boolean {
    const list = this._events?.get(type);
    if (!list || list.length === 0) {
      if (type === 'error') {
        const err = args[0];
        if (err instanceof Error) throw err;
        throw new Error(`Unhandled error.${err !== undefined ? ` (${String(err)})` : ''}`);
      }
      return false;
    }
    const snapshot = list.slice();
    for (const entry of snapshot) {
      if (entry.once) {
        const idx = list.indexOf(entry);
        if (idx !== -1) {
          list.splice(idx, 1);
          if (list.length === 0) this._events?.delete(type);
        }
      }
      entry.fn.apply(this, args);
    }
    return true;
  }
}

export default EventEmitter;
