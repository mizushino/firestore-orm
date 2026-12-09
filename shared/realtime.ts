import { AsyncQueue } from './async-queue.js';

/**
 * Starts a real-time listener
 * @param next - Called on each snapshot (after the owner applied it)
 * @param error - Called when the listener fails
 * @returns Unsubscribe function, or undefined if there is nothing to listen to
 */
export type Subscribe<Event> = (next: (event: Event) => void, error: () => void) => (() => void) | undefined;

/**
 * Shares one real-time listener between a watch() callback and snapshot generators
 *
 * The listener runs while a watch is registered or a generator is iterating.
 * Generators end on `break`, `close()` or a listener error.
 *
 * @template Value - Value yielded by snapshot generators
 * @template Event - Value passed to the watch() callback
 */
export class RealtimeListener<Value, Event> {
  private queues: AsyncQueue<Value | undefined>[] = [];
  private unsubscribe?: () => void;
  /** Last event received, wrapped so that an undefined event can be told from "none yet" */
  private last?: { event: Event };
  private callback?: (event?: Event) => void;
  private watchToken?: symbol;
  private generator?: AsyncGenerator<Value>;
  /** Incremented by close(), so a generator still in prepare() knows it was closed */
  private epoch = 0;

  /**
   * @param subscribe - Starts the underlying Firestore listener
   * @param value - Returns the current value to yield from generators
   * @param prepare - Runs before a generator starts listening; a returned value is yielded instead
   */
  constructor(
    private readonly subscribe: Subscribe<Event>,
    private readonly value: () => Value,
    private readonly prepare?: () => Promise<Value | undefined>,
  ) {}

  /**
   * Whether a watch() callback is registered
   */
  public get isWatching(): boolean {
    return this.watchToken !== undefined;
  }

  /**
   * Registers the watch callback, replacing any previous one
   * @param callback - Called with each event, or undefined when the listener fails
   * @returns Function to cancel this watch
   */
  public watch(callback?: (event?: Event) => void): () => void {
    const token = Symbol('watch');
    this.watchToken = token;
    this.callback = callback;

    if (this.unsubscribe) {
      const last = this.last;
      if (last && callback) {
        queueMicrotask(() => {
          if (this.watchToken === token && this.last === last) {
            callback(last.event);
          }
        });
      }
    } else if (!this.start()) {
      this.watchToken = undefined;
      this.callback = undefined;
      return () => {};
    }

    return () => {
      if (this.watchToken !== token) {
        return;
      }
      this.watchToken = undefined;
      this.callback = undefined;
      this.stopIfIdle();
    };
  }

  /**
   * Stops the listener, removes the watch callback and ends running queues without aborting an active prepare()
   */
  public reset(): void {
    this.watchToken = undefined;
    this.callback = undefined;
    const queues = this.queues;
    this.queues = [];
    this.stop();
    for (const queue of queues) {
      queue.enqueue(undefined);
    }
  }

  /**
   * Stops the listener, removes the watch callback and ends all running generators
   */
  public close(): void {
    this.epoch++;
    this.generator = undefined;
    this.reset();
  }

  /**
   * Async generator of values on each change
   * Returns the same generator instance while it is running.
   */
  public get snapshot(): AsyncGenerator<Value> {
    if (!this.generator) {
      const generator: AsyncGenerator<Value> = this.iterate(() => {
        if (this.generator === generator) {
          this.generator = undefined;
        }
      });
      this.generator = generator;
    }
    return this.generator;
  }

  private async *iterate(onEnd: () => void): AsyncGenerator<Value> {
    try {
      const epoch = this.epoch;
      const prepared = await this.prepare?.();
      if (this.epoch !== epoch) {
        return;
      }
      if (prepared !== undefined) {
        yield prepared;
        return;
      }

      const queue = new AsyncQueue<Value | undefined>();
      this.queues.push(queue);
      try {
        if (this.unsubscribe) {
          // Listener already running: start from the current state
          if (this.last) {
            queue.enqueue(this.value());
          }
        } else if (!this.start()) {
          return;
        }

        while (true) {
          const value = await queue.dequeue();
          if (value === undefined) {
            break;
          }
          yield value;
        }
      } finally {
        const index = this.queues.indexOf(queue);
        if (index >= 0) {
          this.queues.splice(index, 1);
        }
        this.stopIfIdle();
      }
    } finally {
      onEnd();
    }
  }

  private start(): boolean {
    const epoch = this.epoch;
    const unsubscribe = this.subscribe(
      (event) => {
        this.last = { event };
        const value = this.value();
        for (const queue of this.queues) {
          queue.enqueue(value);
        }
        // Last: an exception thrown by the callback must not keep generators from the update
        this.callback?.(event);
      },
      () => {
        const callback = this.callback;
        this.close();
        callback?.(undefined);
      },
    );
    if (!unsubscribe) {
      return false;
    }
    if (this.epoch !== epoch || (this.queues.length === 0 && this.watchToken === undefined)) {
      unsubscribe();
      return false;
    }
    this.unsubscribe = unsubscribe;
    return true;
  }

  private stop(): void {
    this.unsubscribe?.();
    this.unsubscribe = undefined;
    this.last = undefined;
  }

  private stopIfIdle(): void {
    if (this.queues.length === 0 && this.watchToken === undefined) {
      this.stop();
    }
  }
}
