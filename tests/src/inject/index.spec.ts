import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

type Handler = string | ((...args: readonly unknown[]) => void);

class FakeWindow extends EventTarget {
  readonly #frames = new Map<number, () => void>();
  readonly #timers = new Map<number, () => void>();
  #closed = false;
  #nextId = 1;

  // Tests change focus independently of whether a window has closed.
  public activeWindow?: FakeWindow;

  public get closed(): boolean {
    return this.#closed;
  }

  public get performance(): Performance {
    return globalThis.performance;
  }

  public setTimeout(
    handler: Handler,
    delay = 0,
    ...args: readonly unknown[]
  ): number {
    return this.#schedule(this.#timers, delay, false, () => {
      if (typeof handler === "function") handler(...args);
    });
  }

  public setInterval(
    handler: Handler,
    delay = 0,
    ...args: readonly unknown[]
  ): number {
    return this.#schedule(this.#timers, delay, true, () => {
      if (typeof handler === "function") handler(...args);
    });
  }

  public requestAnimationFrame(callback: FrameRequestCallback): number {
    return this.#schedule(this.#frames, 16, false, () => {
      callback(this.performance.now());
    });
  }

  public clearTimeout(id?: number): void {
    this.#clear(this.#timers, id);
  }

  public clearInterval(id?: number): void {
    this.#clear(this.#timers, id);
  }

  public cancelAnimationFrame(id: number): void {
    this.#clear(this.#frames, id);
  }

  public close(
    pagehide: "before-close" | "after-close" | false = "after-close",
  ): void {
    if (this.#closed) return;
    if (pagehide === "before-close") this.dispatchEvent(new Event("pagehide"));
    this.#closed = true;
    if (pagehide === "after-close") this.dispatchEvent(new Event("pagehide"));
    for (const queue of [this.#timers, this.#frames]) {
      for (const cancel of queue.values()) cancel();
      queue.clear();
    }
  }

  #schedule(
    queue: Map<number, () => void>,
    delay: number,
    repeat: boolean,
    callback: () => void,
  ): number {
    if (this.#closed) return 0;
    const id = this.#nextId++;
    // Spies on the window methods see the raw delay before DOM conversion.
    const nativeDelay = Math.max(0, delay | 0);
    const run = (): void => {
      if (repeat && nativeDelay === 0) {
        // Let other timers at this time run before the next zero-delay tick.
        const next = globalThis.setTimeout(run, 1);
        queue.set(id, () => {
          globalThis.clearTimeout(next);
        });
      } else if (!repeat) {
        queue.delete(id);
      }
      callback();
    };
    const handle =
      repeat && nativeDelay !== 0
        ? globalThis.setInterval(run, nativeDelay)
        : globalThis.setTimeout(run, nativeDelay);
    queue.set(id, () => {
      globalThis.clearTimeout(handle);
    });
    return id;
  }

  #clear(queue: Map<number, () => void>, id?: number): void {
    if (id === undefined) return;
    queue.get(id)?.();
    queue.delete(id);
  }
}

function clampTimers(win: FakeWindow): void {
  const methods: readonly ("setTimeout" | "setInterval")[] = [
    "setTimeout",
    "setInterval",
  ];
  for (const method of methods) {
    vi.spyOn(win, method).mockImplementation((handler, delay = 0, ...args) =>
      FakeWindow.prototype[method].call(
        win,
        handler,
        Math.max(delay, 4),
        ...args,
      ),
    );
  }
}

describe("esbuild timer inject", () => {
  let main: FakeWindow;
  let popout: FakeWindow;
  let inject: typeof import("../../../src/inject/index.js");

  beforeEach(async () => {
    vi.useFakeTimers();
    main = new FakeWindow();
    popout = new FakeWindow();
    main.activeWindow = popout;
    vi.stubGlobal("self", main);
    vi.resetModules();
    // Import again so each test starts with fresh timer state.
    inject = await import("../../../src/inject/index.js");
  });

  afterEach(() => {
    popout.close();
    main.close();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  it.each(["main", "missing", "closed"])(
    "passes scheduling and clearing straight through when focus is %s",
    (focus) => {
      if (focus === "closed") popout.close();
      main.activeWindow =
        focus === "main" ? main : focus === "closed" ? popout : undefined;

      const timeout = vi.spyOn(main, "setTimeout");
      const interval = vi.spyOn(main, "setInterval");
      const frame = vi.spyOn(main, "requestAnimationFrame");
      const clearTimeout = vi.spyOn(main, "clearTimeout");
      const clearInterval = vi.spyOn(main, "clearInterval");
      const cancelFrame = vi.spyOn(main, "cancelAnimationFrame");
      const callback = vi.fn();

      const timeoutId = inject.setTimeout(callback, 20, "timeout", 1);
      const intervalId = inject.setInterval(callback, 30, "interval", 2);
      const frameId = inject.requestAnimationFrame(callback);

      expect(timeout).toHaveBeenCalledExactlyOnceWith(
        callback,
        20,
        "timeout",
        1,
      );
      expect(interval).toHaveBeenCalledExactlyOnceWith(
        callback,
        30,
        "interval",
        2,
      );
      expect(frame).toHaveBeenCalledExactlyOnceWith(callback);
      expect([timeoutId, intervalId, frameId]).toEqual([1, 2, 3]);

      inject.clearTimeout(timeoutId);
      inject.clearInterval(intervalId);
      inject.cancelAnimationFrame(frameId);
      expect(clearTimeout).toHaveBeenCalledExactlyOnceWith(timeoutId);
      expect(clearInterval).toHaveBeenCalledExactlyOnceWith(intervalId);
      expect(cancelFrame).toHaveBeenCalledExactlyOnceWith(frameId);
      expect(vi.getTimerCount()).toBe(0);
    },
  );

  it("uses a synthetic popout handle and forwards the callback arguments", () => {
    const timeout = vi.spyOn(popout, "setTimeout");
    const callback = vi.fn();

    const id = inject.setTimeout(callback, 20, "first", 2);
    expect(id).toBeGreaterThanOrEqual(0x80000000);
    expect(id).toBeLessThanOrEqual(0xffffffff);
    expect(timeout).toHaveBeenCalledExactlyOnceWith(expect.any(Function), 20);
    expect(timeout.mock.calls[0]?.[0]).not.toBe(callback);
    vi.advanceTimersByTime(20);
    expect(callback).toHaveBeenCalledExactlyOnceWith("first", 2);
  });

  it.each<"setTimeout" | "setInterval">(["setTimeout", "setInterval"])(
    "binds a %s handler to the window that fires it",
    (schedule) => {
      const callback = vi.fn(function (this: unknown): unknown {
        return this;
      });

      const live = inject[schedule](callback, 20);
      vi.advanceTimersByTime(20);
      inject.clearTimeout(live);

      const migrated = inject[schedule](callback, 20);
      popout.close();
      vi.advanceTimersByTime(20);
      inject.clearTimeout(migrated);

      expect(callback).toHaveBeenCalledTimes(2);
      expect(callback.mock.results[0]?.value).toBe(popout);
      expect(callback.mock.results[1]?.value).toBe(main);
    },
  );

  it("clears the correct popout when native timer IDs collide", () => {
    const other = new FakeWindow();
    const firstClear = vi.spyOn(popout, "clearTimeout");
    const otherClear = vi.spyOn(other, "clearTimeout");
    const mainClear = vi.spyOn(main, "clearTimeout");
    const firstCallback = vi.fn();
    const otherCallback = vi.fn();

    try {
      const firstId = inject.setTimeout(firstCallback, 20);
      main.activeWindow = other;
      const otherId = inject.setTimeout(otherCallback, 20);
      expect(firstId).not.toBe(otherId);

      inject.clearTimeout(firstId);
      expect(firstClear).toHaveBeenCalledExactlyOnceWith(1);
      expect(otherClear).not.toHaveBeenCalled();
      expect(mainClear).not.toHaveBeenCalled();

      vi.advanceTimersByTime(20);
      expect(firstCallback).not.toHaveBeenCalled();
      expect(otherCallback).toHaveBeenCalledOnce();
    } finally {
      other.close();
    }
  });

  it("forwards native handles and sentinel values unchanged", () => {
    const clear = vi.spyOn(main, "clearTimeout");
    const callback = vi.fn();
    const native = main.setTimeout(callback, 20);

    for (const id of [native, undefined, 0, -1]) inject.clearTimeout(id);

    expect(clear.mock.calls).toEqual([[native], [undefined], [0], [-1]]);
    vi.advanceTimersByTime(20);
    expect(callback).not.toHaveBeenCalled();
  });

  it.each<{
    readonly clear: "clearTimeout" | "clearInterval" | "cancelAnimationFrame";
    readonly schedule: "setTimeout" | "setInterval" | "requestAnimationFrame";
  }>([
    { clear: "clearTimeout", schedule: "setTimeout" },
    { clear: "clearInterval", schedule: "setInterval" },
    { clear: "cancelAnimationFrame", schedule: "requestAnimationFrame" },
  ])(
    "$clear cancels a popout callback using a string handle",
    ({ clear, schedule }) => {
      const callback = vi.fn();
      const id =
        schedule === "requestAnimationFrame"
          ? inject.requestAnimationFrame(callback)
          : inject[schedule](callback, 20);

      Reflect.apply(inject[clear], undefined, [String(id)]);
      vi.advanceTimersByTime(20);

      expect(callback).not.toHaveBeenCalled();
    },
  );

  it("releases a string-handle timeout so the next tick unhooks its popout", () => {
    const add = vi.spyOn(popout, "addEventListener");
    const remove = vi.spyOn(popout, "removeEventListener");
    const start = vi.spyOn(main, "setInterval");
    const stop = vi.spyOn(main, "clearInterval");
    const id = inject.setTimeout(vi.fn(), 5000);

    Reflect.apply(inject.clearTimeout, undefined, [String(id)]);
    vi.advanceTimersByTime(999);
    expect(remove).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(1);

    vi.advanceTimersByTime(1);

    expect(remove).toHaveBeenCalledExactlyOnceWith(
      "pagehide",
      add.mock.calls[0]?.[1],
    );
    expect(stop).toHaveBeenCalledExactlyOnceWith(start.mock.results[0]?.value);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("forwards an untracked string handle unchanged", () => {
    const clear = vi.spyOn(main, "clearTimeout");
    const untracked = "4294967295";

    Reflect.apply(inject.clearTimeout, undefined, [untracked]);

    expect(clear).toHaveBeenCalledExactlyOnceWith(untracked);
  });

  it("forwards a bigint handle unchanged and leaves the popout timeout armed", () => {
    const clear = vi.spyOn(main, "clearTimeout");
    const callback = vi.fn();
    const handle = BigInt(inject.setTimeout(callback, 20));

    Reflect.apply(inject.clearTimeout, undefined, [handle]);
    vi.advanceTimersByTime(20);

    expect(clear).toHaveBeenCalledExactlyOnceWith(handle);
    expect(callback).toHaveBeenCalledOnce();
  });

  it("safely handles stale IDs inside a callback and after firing or clearing", () => {
    const popoutClear = vi.spyOn(popout, "clearTimeout");
    const mainClear = vi.spyOn(main, "clearTimeout");
    const callback = vi.fn();

    const fired = inject.setTimeout(() => {
      inject.clearTimeout(fired);
    }, 20);
    const cleared = inject.setTimeout(callback, 20);

    inject.clearTimeout(cleared);
    vi.advanceTimersByTime(20);
    inject.clearTimeout(fired);
    inject.clearTimeout(cleared);

    expect(popoutClear).toHaveBeenCalledExactlyOnceWith(2);
    expect(mainClear.mock.calls).toEqual([[fired], [fired], [cleared]]);
    expect(callback).not.toHaveBeenCalled();
  });

  it("ignores a native callback delivered after clearing its popout timeout", () => {
    const popoutTimeout = vi.spyOn(popout, "setTimeout");
    const callback = vi.fn();
    const id = inject.setTimeout(callback, 20);
    const run = popoutTimeout.mock.calls[0]?.[0];
    if (typeof run !== "function") throw new TypeError("Expected a callback");

    inject.clearTimeout(id);
    run();

    expect(callback).not.toHaveBeenCalled();
  });

  it("shares the timer clears and keeps frame cancellation separate", () => {
    const tick = vi.fn();
    const timeout = vi.fn();
    const frame = vi.fn();
    const intervalId = inject.setInterval(tick, 10);
    const timeoutId = inject.setTimeout(timeout, 10);
    const frameId = inject.requestAnimationFrame(frame);

    inject.clearTimeout(intervalId);
    inject.cancelAnimationFrame(timeoutId);
    inject.clearTimeout(frameId);
    vi.advanceTimersByTime(20);

    expect(tick).not.toHaveBeenCalled();
    expect(timeout).toHaveBeenCalledOnce();
    expect(frame).toHaveBeenCalledOnce();
  });

  it("migrates a timeout with its remaining delay and ignores a late callback", () => {
    const popoutTimeout = vi.spyOn(popout, "setTimeout");
    const popoutClear = vi.spyOn(popout, "clearTimeout");
    const mainTimeout = vi.spyOn(main, "setTimeout");
    const callback = vi.fn();
    inject.setTimeout(callback, 1000, "argument");
    const oldRun = popoutTimeout.mock.calls[0]?.[0];
    if (typeof oldRun !== "function")
      throw new TypeError("Expected a callback");

    vi.advanceTimersByTime(400);
    popout.close();

    expect(popoutClear).toHaveBeenCalledExactlyOnceWith(1);
    expect(mainTimeout).toHaveBeenCalledExactlyOnceWith(
      expect.any(Function),
      600,
    );
    oldRun();
    vi.advanceTimersByTime(599);
    expect(callback).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    oldRun();
    expect(callback).toHaveBeenCalledExactlyOnceWith("argument");
  });

  it("re-arms 131,072 pending popout timeouts after pagehide", () => {
    // Above V8's limit on call arguments, so spreading a batch would throw.
    const count = 131_072;
    const callback = vi.fn();
    for (let index = 0; index < count; index++) {
      inject.setTimeout(callback, 3);
    }

    popout.close();

    expect(vi.getTimerCount()).toBe(count);
  }, 30_000);

  it("can clear a migrated timeout using its original handle", () => {
    const mainClear = vi.spyOn(main, "clearTimeout");
    const callback = vi.fn();
    const id = inject.setTimeout(callback, 1000);
    vi.advanceTimersByTime(400);
    popout.close();

    inject.clearTimeout(id);

    // The sweep interval used main-window ID 1.
    expect(mainClear).toHaveBeenCalledExactlyOnceWith(2);
    vi.advanceTimersByTime(1000);
    expect(callback).not.toHaveBeenCalled();
  });

  it("restarts intervals at their period and can stop them after migration", () => {
    const mainInterval = vi.spyOn(main, "setInterval");
    const callback = vi.fn();
    const id = inject.setInterval(callback, 100, "tick");
    vi.advanceTimersByTime(150);
    expect(callback).toHaveBeenCalledExactlyOnceWith("tick");

    popout.close();
    expect(mainInterval).toHaveBeenLastCalledWith(expect.any(Function), 100);
    vi.advanceTimersByTime(99);
    expect(callback).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(201);
    expect(callback).toHaveBeenCalledTimes(4);
    inject.clearInterval(id);
    vi.advanceTimersByTime(300);
    expect(callback).toHaveBeenCalledTimes(4);
  });

  it("moves pending timers when pagehide fires before the focused popout is closed", () => {
    const popoutTimeout = vi.spyOn(popout, "setTimeout");
    const popoutInterval = vi.spyOn(popout, "setInterval");
    const timeout = vi.fn();
    const interval = vi.fn();
    inject.setTimeout(timeout, 20);
    const id = inject.setInterval(interval, 20);

    popout.close("before-close");

    expect(popoutTimeout).toHaveBeenCalledOnce();
    expect(popoutInterval).toHaveBeenCalledOnce();
    vi.advanceTimersByTime(20);
    inject.clearInterval(id);
    vi.advanceTimersByTime(20);
    expect(timeout).toHaveBeenCalledOnce();
    expect(timeout.mock.contexts[0]).toBe(main);
    expect(interval).toHaveBeenCalledOnce();
    expect(interval.mock.contexts[0]).toBe(main);
  });

  it("re-requests frames, forwards the new timestamp, and supports cancellation", () => {
    const mainFrame = vi.spyOn(main, "requestAnimationFrame");
    const mainCancel = vi.spyOn(main, "cancelAnimationFrame");
    const draw = vi.fn();
    const canceled = vi.fn();
    inject.requestAnimationFrame(draw);
    const id = inject.requestAnimationFrame(canceled);

    popout.close();
    expect(mainFrame).toHaveBeenCalledTimes(2);
    inject.cancelAnimationFrame(id);
    expect(mainCancel).toHaveBeenCalledExactlyOnceWith(3);
    const nextFrame = main.performance.now() + 16;
    vi.advanceTimersByTime(16);
    expect(draw).toHaveBeenCalledExactlyOnceWith(nextFrame);
    expect(canceled).not.toHaveBeenCalled();
  });

  it("rejects a null frame callback synchronously with a popout focused", () => {
    const popoutFrame = vi.spyOn(popout, "requestAnimationFrame");
    const mainFrame = vi
      .spyOn(main, "requestAnimationFrame")
      .mockImplementationOnce((callback) => {
        if (typeof callback !== "function") {
          throw new TypeError("Expected a frame callback");
        }
        return 1;
      });

    expect(() => {
      Reflect.apply(inject.requestAnimationFrame, undefined, [null]);
    }).toThrow(TypeError);

    expect(mainFrame).toHaveBeenCalledExactlyOnceWith(null);
    expect(popoutFrame).not.toHaveBeenCalled();
  });

  it.each(["live", "migrated"])(
    "calls a strict frame callback with an undefined receiver (%s)",
    (state) => {
      const callback = vi.fn(function (this: unknown): void {
        expect(this).toBeUndefined();
      });

      inject.requestAnimationFrame(callback);
      if (state === "migrated") popout.close();
      vi.advanceTimersByTime(16);

      expect(callback).toHaveBeenCalledOnce();
    },
  );

  it("sweeps a closed popout without pagehide and stops the sweep", () => {
    const mainClearInterval = vi.spyOn(main, "clearInterval");
    const callback = vi.fn();
    inject.setTimeout(callback, 20);
    popout.close(false);

    vi.advanceTimersByTime(999);
    expect(callback).not.toHaveBeenCalled();
    vi.advanceTimersByTime(2);

    expect(callback).toHaveBeenCalledOnce();
    expect(mainClearInterval).toHaveBeenCalledExactlyOnceWith(1);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("runs the earlier-due overdue timeout before a later watchdog that it clears", () => {
    const watchdog = vi.fn();
    const watchdogId = inject.setTimeout(watchdog, 500);
    const cancelWatchdog = vi.fn(() => {
      inject.clearTimeout(watchdogId);
    });
    inject.setTimeout(cancelWatchdog, 20);

    popout.close(false);
    vi.advanceTimersByTime(1001);

    expect(cancelWatchdog).toHaveBeenCalledOnce();
    expect(watchdog).not.toHaveBeenCalled();
  });

  it("preserves registration order for migrated timeouts with equal deadlines", () => {
    const first = vi.fn();
    const second = vi.fn();
    inject.setTimeout(first, 20);
    inject.setTimeout(second, 20);

    popout.close(false);
    vi.advanceTimersByTime(1001);

    expect(first).toHaveBeenCalledOnce();
    expect(second).toHaveBeenCalledOnce();
    expect(first).toHaveBeenCalledBefore(second);
  });

  it("arms an earlier 3 ms interval before its overdue canceller on the seventh sweep", () => {
    const keepAlive = inject.setTimeout(vi.fn(), 10_000);
    vi.advanceTimersByTime(6000);

    const tick = vi.fn();
    const intervalId = inject.setInterval(tick, 3);
    const cancel = vi.fn(() => {
      inject.clearInterval(intervalId);
    });
    inject.setTimeout(cancel, 20);
    inject.clearTimeout(keepAlive);
    popout.close(false);

    // Model the nested-timer clamp only for the re-arms in this test.
    const timeout = vi
      .spyOn(main, "setTimeout")
      .mockImplementation((handler, delay = 0, ...args) =>
        FakeWindow.prototype.setTimeout.call(
          main,
          handler,
          Math.max(delay, 4),
          ...args,
        ),
      );
    const interval = vi
      .spyOn(main, "setInterval")
      .mockImplementation((handler, delay = 0, ...args) =>
        FakeWindow.prototype.setInterval.call(
          main,
          handler,
          Math.max(delay, 4),
          ...args,
        ),
      );

    vi.advanceTimersByTime(1000);

    expect(interval).toHaveBeenCalledExactlyOnceWith(expect.any(Function), 3);
    expect(timeout).toHaveBeenCalledExactlyOnceWith(expect.any(Function), 0);
    expect(timeout.mock.invocationCallOrder[0]).toBeGreaterThan(
      interval.mock.invocationCallOrder[0] ?? Number.POSITIVE_INFINITY,
    );

    vi.advanceTimersByTime(4);

    expect(tick).toHaveBeenCalledOnce();
    expect(cancel).toHaveBeenCalledOnce();
    expect(tick).toHaveBeenCalledBefore(cancel);
  });

  it("lets a 2 ms timeout cancel a tied interval after pagehide with a zero-delay timeout pending", () => {
    const tick = vi.fn();
    const cancel = vi.fn(() => {
      inject.clearInterval(intervalId);
    });
    inject.setTimeout(cancel, 2);
    const intervalId = inject.setInterval(tick, 2);
    inject.setTimeout(vi.fn(), 0);

    popout.close();
    vi.advanceTimersByTime(4);

    expect(cancel).toHaveBeenCalledOnce();
    expect(tick).not.toHaveBeenCalled();
  });

  it("fires the earlier-registered timeout before its 3 ms interval tie after pagehide", () => {
    const first = vi.fn();
    const tick = vi.fn();
    const short = vi.fn();
    inject.setTimeout(first, 14);
    vi.advanceTimersByTime(0.25);
    inject.setInterval(tick, 3);
    vi.advanceTimersByTime(0.25);
    inject.setTimeout(short, 11);
    vi.advanceTimersByTime(10);
    tick.mockClear();

    popout.close();
    vi.advanceTimersByTime(3);

    expect(short).toHaveBeenCalledOnce();
    expect(first).toHaveBeenCalledOnce();
    expect(tick).toHaveBeenCalledOnce();
    expect(first).toHaveBeenCalledBefore(tick);
  });

  it("fires both earlier-registered 14 ms timeouts before the interval after pagehide", () => {
    const fired = vi.fn<(timer: string) => void>();
    inject.setTimeout(fired, 14, "first 14 ms timeout");
    vi.advanceTimersByTime(0.25);
    inject.setTimeout(fired, 14, "second 14 ms timeout");
    vi.advanceTimersByTime(0.25);
    inject.setInterval(fired, 3, "interval");
    vi.advanceTimersByTime(0.25);
    inject.setTimeout(fired, 11, "11 ms timeout");
    vi.advanceTimersByTime(9.75);
    fired.mockClear();

    popout.close();
    vi.advanceTimersByTime(3);

    expect(fired.mock.calls).toEqual([
      ["11 ms timeout"],
      ["first 14 ms timeout"],
      ["second 14 ms timeout"],
      ["interval"],
    ]);
  });

  it("ticks two held intervals in registration order after pagehide", () => {
    const fired = vi.fn<(timer: string) => void>();
    inject.setTimeout(fired, 14, "14 ms timeout");
    vi.advanceTimersByTime(0.25);
    inject.setInterval(fired, 3, "first interval");
    vi.advanceTimersByTime(0.25);
    inject.setInterval(fired, 3, "second interval");
    vi.advanceTimersByTime(0.25);
    inject.setTimeout(fired, 11, "11 ms timeout");
    vi.advanceTimersByTime(9.75);
    fired.mockClear();

    popout.close();
    vi.advanceTimersByTime(3);

    expect(fired.mock.calls).toEqual([
      ["11 ms timeout"],
      ["14 ms timeout"],
      ["first interval"],
      ["second interval"],
    ]);
  });

  it("fires a 3 ms timeout before a later 3 ms interval when a zero-delay timeout also migrates", () => {
    const timeout = vi.fn();
    const tick = vi.fn();
    inject.setTimeout(timeout, 3);
    inject.setInterval(tick, 3);
    inject.setTimeout(vi.fn(), 0);

    popout.close();
    vi.advanceTimersByTime(3);

    expect(timeout).toHaveBeenCalledOnce();
    expect(tick).toHaveBeenCalledOnce();
    expect(timeout).toHaveBeenCalledBefore(tick);
  });

  it("holds a clamped interval behind its raw-delay timeout while keeping timeouts in due order", () => {
    const fired = vi.fn<(timer: string) => void>();
    inject.setTimeout(fired, 14, "14 ms timeout");
    vi.advanceTimersByTime(0.0625);
    inject.setInterval(fired, 3, "interval");
    vi.advanceTimersByTime(0.0625);
    inject.setTimeout(fired, 11, "11 ms timeout");
    vi.advanceTimersByTime(10.825);
    fired.mockClear();

    // At 10.95 ms, the raw re-arm delays are 3, 3, and 0 ms.
    clampTimers(main);
    popout.close();
    vi.advanceTimersByTime(4);

    expect(fired.mock.calls).toEqual([
      ["11 ms timeout"],
      ["14 ms timeout"],
      ["interval"],
    ]);
  });

  it("lets an earlier 4 ms interval tick before its clamped 3 ms canceller", () => {
    const tick = vi.fn();
    const intervalId = inject.setInterval(tick, 4);
    const cancel = vi.fn(() => {
      inject.clearInterval(intervalId);
    });
    inject.setTimeout(cancel, 6);
    vi.advanceTimersByTime(3);

    clampTimers(main);
    popout.close();
    vi.advanceTimersByTime(4);

    expect(tick).toHaveBeenCalledOnce();
    expect(cancel).toHaveBeenCalledOnce();
    expect(tick).toHaveBeenCalledBefore(cancel);
  });

  it.each([false, true])(
    "preserves the firing order for all groups of up to three timers (clamp: %s)",
    (clamped) => {
      interface TimerSpec {
        readonly kind: "interval" | "timeout";
        readonly delay: number;
      }
      interface ExpectedTimer {
        readonly kind: TimerSpec["kind"];
        readonly registration: number;
        readonly due: number;
        readonly effectiveDelay: number;
      }

      const closeAt = 2.5;
      const registrationGap = 0.25;
      // Staggering these timeout registrations leaves 0–5 ms at migration.
      const kinds: readonly TimerSpec[] = [
        ...[1, 3, 4, 5].map((delay): TimerSpec => ({
          delay,
          kind: "interval",
        })),
        ...[3, 4, 5, 6, 7].map((delay): TimerSpec => ({
          delay,
          kind: "timeout",
        })),
      ];
      const fired = vi.fn<(timer: ExpectedTimer) => void>();
      const violations: string[] = [];
      if (clamped) clampTimers(main);

      const precedesInTie = (
        first: ExpectedTimer,
        later: ExpectedTimer,
      ): boolean =>
        first.effectiveDelay === later.effectiveDelay &&
        ((first.kind === "timeout" && later.kind === "timeout"
          ? first.due - later.due
          : 0) || first.registration - later.registration) < 0;

      const checkOrder = (scenario: readonly TimerSpec[]): void => {
        // All timers from the previous case have fired or cleared themselves.
        popout = new FakeWindow();
        main.activeWindow = popout;
        let migrated = false;
        const timers = scenario.map(({ delay, kind }, registration) => {
          if (registration > 0) vi.advanceTimersByTime(registrationGap);
          const due = registration * registrationGap + delay;
          const rawDelay =
            kind === "timeout" ? Math.floor(due - closeAt) : delay;
          const timer: ExpectedTimer = {
            due,
            effectiveDelay: clamped ? Math.max(rawDelay, 4) : rawDelay,
            kind,
            registration,
          };
          if (kind === "timeout") {
            inject.setTimeout(() => {
              fired(timer);
            }, delay);
          } else {
            const id = inject.setInterval(() => {
              if (!migrated) return;
              fired(timer);
              inject.clearInterval(id);
            }, delay);
          }
          return timer;
        });
        const label = scenario
          .map(({ delay, kind }) => `${kind}(${String(delay)})`)
          .join(", ");
        vi.advanceTimersByTime(closeAt - (timers.length - 1) * registrationGap);
        if (fired.mock.calls.length > 0)
          violations.push(`${label}: fired before close`);
        migrated = true;
        popout.close();
        // Leave the fake clock on a whole millisecond for the next case.
        vi.advanceTimersByTime(8 - closeAt);

        const order = fired.mock.calls.map(([timer]) => timer);
        fired.mockClear();
        if (
          order.length !== timers.length ||
          new Set(order).size !== timers.length
        ) {
          violations.push(`${label}: expected each timer to fire once`);
        }
        for (const [index, first] of order.entries()) {
          for (const later of order.slice(index + 1)) {
            // With at most three timers, a reversed edge needs a third timer
            // to complete the cycle. Same-kind edges must always hold.
            const breaksTie =
              precedesInTie(later, first) &&
              (first.kind === later.kind ||
                !timers.some(
                  (third) =>
                    precedesInTie(first, third) && precedesInTie(third, later),
                ));
            if (first.effectiveDelay > later.effectiveDelay || breaksTie) {
              violations.push(
                `${label}: timer ${String(later.registration)} should precede ${String(first.registration)}`,
              );
            }
          }
        }
      };

      for (const first of kinds) {
        checkOrder([first]);
        for (const second of kinds) {
          checkOrder([first, second]);
          for (const third of kinds) checkOrder([first, second, third]);
        }
      }
      expect(violations).toEqual([]);
    },
  );

  it("runs a migrated timeout between two intervals with the same native delay", () => {
    const fired = vi.fn<(timer: string) => void>();
    inject.setInterval(fired, 20, "first interval");
    inject.setTimeout(fired, 20, "timeout");
    inject.setInterval(fired, 20, "second interval");

    popout.close();
    vi.advanceTimersByTime(20);

    expect(fired.mock.calls).toEqual([
      ["first interval"],
      ["timeout"],
      ["second interval"],
    ]);
  });

  it("runs an earlier-registered interval before a migrated timeout with the same deadline", () => {
    const tick = vi.fn();
    const intervalId = inject.setInterval(tick, 20);
    const cancel = vi.fn(() => {
      inject.clearInterval(intervalId);
    });
    inject.setTimeout(cancel, 20);

    popout.close(false);
    // Scheduling runs a sweep before the fake clock advances.
    inject.setTimeout(vi.fn(), 0);
    vi.advanceTimersByTime(40);

    expect(tick).toHaveBeenCalledOnce();
    expect(cancel).toHaveBeenCalledOnce();
    expect(tick).toHaveBeenCalledBefore(cancel);
  });

  it("lets an earlier-registered migrated timeout cancel an interval with the same deadline", () => {
    const tick = vi.fn();
    const cancel = vi.fn(() => {
      inject.clearInterval(intervalId);
    });
    inject.setTimeout(cancel, 20);
    const intervalId = inject.setInterval(tick, 20);

    popout.close(false);
    // Scheduling runs a sweep before the fake clock advances.
    inject.setTimeout(vi.fn(), 0);
    vi.advanceTimersByTime(40);

    expect(cancel).toHaveBeenCalledOnce();
    expect(tick).not.toHaveBeenCalled();
  });

  it("orders a zero-delay interval before a zero-delay timeout that clears it after silent close", () => {
    const tick = vi.fn();
    const cancel = vi.fn((intervalId: number) => {
      inject.clearInterval(intervalId);
    });

    // Zero-delay fake timers armed inside a timer task wait until the next ms.
    main.setTimeout(() => {
      const start = main.performance.now();
      const intervalId = inject.setInterval(tick, 0);
      inject.setTimeout(cancel, 0, intervalId);
      vi.advanceTimersByTime(0.5);
      expect(main.performance.now() - start).toBe(0.5);
      expect(tick).not.toHaveBeenCalled();
      expect(cancel).not.toHaveBeenCalled();
      popout.close(false);
      inject.setTimeout(vi.fn(), 0);
    }, 1);
    vi.advanceTimersByTime(5);

    expect(tick).toHaveBeenCalledOnce();
    expect(cancel).toHaveBeenCalledOnce();
    expect(tick).toHaveBeenCalledBefore(cancel);
  });

  it("lets a zero-delay timeout cancel a later zero-delay interval before its first tick", () => {
    const tick = vi.fn();
    const cancel = vi.fn(() => {
      inject.clearInterval(intervalId);
    });
    inject.setTimeout(cancel, 0);
    const intervalId = inject.setInterval(tick, 0);

    popout.close();
    vi.advanceTimersByTime(2);

    expect(cancel).toHaveBeenCalledOnce();
    expect(tick).not.toHaveBeenCalled();
  });

  it("runs a zero-delay timeout, an interval tick and the timeout that cancels it in registration order", () => {
    const first = vi.fn();
    const tick = vi.fn();
    const cancel = vi.fn(() => {
      inject.clearInterval(intervalId);
    });
    inject.setTimeout(first, 0);
    const intervalId = inject.setInterval(tick, 0);
    inject.setTimeout(cancel, 0);

    popout.close();
    vi.advanceTimersByTime(2);

    expect(first).toHaveBeenCalledOnce();
    expect(tick).toHaveBeenCalledOnce();
    expect(cancel).toHaveBeenCalledOnce();
    expect(first).toHaveBeenCalledBefore(tick);
    expect(tick).toHaveBeenCalledBefore(cancel);
  });

  it("keeps a timeout, an interval and a later timeout in merged order", () => {
    const first = vi.fn();
    const tick = vi.fn();
    const cancel = vi.fn(() => {
      inject.clearInterval(intervalId);
    });
    inject.setTimeout(first, 30);
    vi.advanceTimersByTime(0.25);
    const intervalId = inject.setInterval(tick, 20);
    vi.advanceTimersByTime(0.25);
    inject.setTimeout(cancel, 30);

    // At 10 ms, the remaining timeout delays are 20 ms and 20.5 ms.
    vi.advanceTimersByTime(9.5);
    popout.close();
    vi.advanceTimersByTime(40);

    expect(first).toHaveBeenCalledOnce();
    expect(tick).toHaveBeenCalledOnce();
    expect(cancel).toHaveBeenCalledOnce();
    expect(first).toHaveBeenCalledBefore(tick);
    expect(tick).toHaveBeenCalledBefore(cancel);
  });

  it("cancels a timeout's later interval before its first tick at a truncated tie", () => {
    const tick = vi.fn();
    const cancel = vi.fn(() => {
      inject.clearInterval(intervalId);
    });
    const start = main.performance.now();
    inject.setTimeout(cancel, 30);
    const intervalId = inject.setInterval(tick, 20);

    vi.advanceTimersByTime(9.5);
    expect(main.performance.now() - start).toBe(9.5);
    popout.close(false);
    inject.setTimeout(vi.fn(), 0);
    vi.advanceTimersByTime(40);

    expect(cancel).toHaveBeenCalledOnce();
    expect(tick).not.toHaveBeenCalled();
  });

  it("orders two timeouts that truncate to the same delay by their earlier due", () => {
    const later = vi.fn();
    const earlier = vi.fn();
    inject.setTimeout(later, 30);
    vi.advanceTimersByTime(0.5);
    inject.setTimeout(earlier, 29);

    // At 1.25 ms, the remaining 28.75 ms and 28.25 ms both truncate to 28.
    vi.advanceTimersByTime(0.75);
    popout.close(false);
    inject.setTimeout(vi.fn(), 0);
    vi.advanceTimersByTime(30);

    expect(earlier).toHaveBeenCalledBefore(later);
  });

  it("a cyclic tie between two timeouts and an interval sorts deterministically", () => {
    const later = vi.fn();
    const earlier = vi.fn();
    const tick = vi.fn(() => {
      inject.clearInterval(intervalId);
    });
    inject.setTimeout(later, 30);
    const intervalId = inject.setInterval(tick, 28);
    vi.advanceTimersByTime(0.5);
    inject.setTimeout(earlier, 29);

    // All three re-arm at 28 ms. Both timeouts take registration slot 2.
    vi.advanceTimersByTime(0.75);
    popout.close(false);
    inject.setTimeout(vi.fn(), 0);
    vi.advanceTimersByTime(30);

    expect(tick).toHaveBeenCalledBefore(earlier);
    expect(earlier).toHaveBeenCalledBefore(later);
  });

  it("runs a zero-delay timeout before a later negative-delay interval", () => {
    const first = vi.fn();
    const tick = vi.fn(() => {
      inject.clearInterval(intervalId);
    });
    inject.setTimeout(first, 0);
    const intervalId = inject.setInterval(tick, -5);

    popout.close();
    vi.advanceTimersByTime(2);

    expect(first).toHaveBeenCalledOnce();
    expect(tick).toHaveBeenCalledOnce();
    expect(first).toHaveBeenCalledBefore(tick);
  });

  it("runs a zero-delay timeout before a later negative-delay timeout", () => {
    const first = vi.fn();
    const second = vi.fn();
    inject.setTimeout(first, 0);
    inject.setTimeout(second, -5);

    popout.close();
    vi.advanceTimersByTime(0);

    expect(first).toHaveBeenCalledOnce();
    expect(second).toHaveBeenCalledOnce();
    expect(first).toHaveBeenCalledBefore(second);
  });

  it("arms an overdue timeout before an earlier-registered interval with a longer delay", () => {
    inject.setInterval(vi.fn(), 5);
    inject.setTimeout(vi.fn(), 1);
    const timeout = vi.spyOn(main, "setTimeout");
    const interval = vi.spyOn(main, "setInterval");

    popout.close(false);
    vi.advanceTimersByTime(1000);

    expect(timeout).toHaveBeenCalledExactlyOnceWith(expect.any(Function), 0);
    expect(interval).toHaveBeenCalledExactlyOnceWith(expect.any(Function), 5);
    expect(interval.mock.invocationCallOrder[0]).toBeGreaterThan(
      timeout.mock.invocationCallOrder[0] ?? Number.POSITIVE_INFINITY,
    );
  });

  it("arms delay groups in ascending order while preserving the longer group's registration order", () => {
    inject.setTimeout(vi.fn(), 20);
    inject.setInterval(vi.fn(), 20);
    inject.setTimeout(vi.fn(), 5);
    const timeout = vi.spyOn(main, "setTimeout");
    const interval = vi.spyOn(main, "setInterval");

    popout.close();

    // The short timeout must not move the long timeout behind its interval.
    expect(timeout.mock.calls.map(([, delay]) => delay)).toEqual([5, 20]);
    expect(interval).toHaveBeenCalledExactlyOnceWith(expect.any(Function), 20);
    expect(interval.mock.invocationCallOrder[0]).toBeGreaterThan(
      timeout.mock.invocationCallOrder[1] ?? Number.POSITIVE_INFINITY,
    );
  });

  it("arms and runs a fractional-delay interval before a later timeout at the same native delay", () => {
    const tick = vi.fn();
    const cancel = vi.fn(() => {
      inject.clearInterval(intervalId);
    });
    const intervalId = inject.setInterval(tick, 20.5);
    inject.setTimeout(cancel, 20);
    const timeout = vi.spyOn(main, "setTimeout");
    const interval = vi.spyOn(main, "setInterval");

    popout.close();
    vi.advanceTimersByTime(40);

    expect(interval).toHaveBeenCalledExactlyOnceWith(expect.any(Function), 20);
    expect(timeout).toHaveBeenCalledExactlyOnceWith(expect.any(Function), 20);
    expect(timeout.mock.invocationCallOrder[0]).toBeGreaterThan(
      interval.mock.invocationCallOrder[0] ?? Number.POSITIVE_INFINITY,
    );
    expect(tick).toHaveBeenCalledOnce();
    expect(cancel).toHaveBeenCalledOnce();
    expect(tick).toHaveBeenCalledBefore(cancel);
  });

  it("arms frames after timers and runs them in registration order after migration", () => {
    const first = vi.fn();
    const second = vi.fn();
    inject.requestAnimationFrame(first);
    inject.setTimeout(vi.fn(), 20);
    inject.requestAnimationFrame(second);
    const frame = vi.spyOn(main, "requestAnimationFrame");
    const timeout = vi.spyOn(main, "setTimeout");

    popout.close();
    vi.advanceTimersByTime(20);

    expect(frame).toHaveBeenCalledTimes(2);
    expect(timeout).toHaveBeenCalledOnce();
    expect(frame.mock.invocationCallOrder[0]).toBeGreaterThan(
      timeout.mock.invocationCallOrder[0] ?? Number.POSITIVE_INFINITY,
    );
    expect(first).toHaveBeenCalledOnce();
    expect(second).toHaveBeenCalledOnce();
    expect(first).toHaveBeenCalledBefore(second);
  });

  it("an overdue timeout does not jump ahead of an earlier interval at zero delay", () => {
    const start = vi.spyOn(main, "setInterval");
    const tick = vi.fn(() => {
      inject.clearInterval(intervalId);
    });
    const intervalId = inject.setInterval(tick, 0);
    const timeout = vi.fn();
    inject.setTimeout(timeout, 20);
    popout.close(false);

    // Suspend the sweep to let the timeout become 2^31 + 1 ms overdue.
    const sweep = start.mock.results[0];
    if (sweep?.type !== "return") throw new Error("Expected a sweep timer");
    main.clearInterval(sweep.value);
    vi.advanceTimersByTime(0x80000000 + 21);
    inject.setTimeout(vi.fn(), 0);
    vi.advanceTimersByTime(1);

    expect(tick).toHaveBeenCalledBefore(timeout);
  });

  it("orders an interval by its re-arm delay after the clock advances", () => {
    vi.advanceTimersByTime(10);
    const tick = vi.fn();
    const intervalId = inject.setInterval(tick, 20);
    const cancel = vi.fn(() => {
      inject.clearInterval(intervalId);
    });
    inject.setTimeout(cancel, 30);

    // The interval's original due is 30. Both re-arm at 20 ms.
    vi.advanceTimersByTime(10);
    popout.close(false);
    inject.setTimeout(vi.fn(), 0);
    vi.advanceTimersByTime(40);

    expect(tick).toHaveBeenCalledOnce();
    expect(tick).toHaveBeenCalledBefore(cancel);
  });

  it("keeps a popout hooked for a timer migrated onto it across two silent closes", () => {
    const other = new FakeWindow();
    const otherRemove = vi.spyOn(other, "removeEventListener");
    const mainTimeout = vi.spyOn(main, "setTimeout");
    const callback = vi.fn();

    try {
      inject.setTimeout(callback, 2500);
      main.activeWindow = other;
      const idleTimer = inject.setTimeout(vi.fn(), 20);
      inject.clearTimeout(idleTimer);
      const otherTimeout = vi.spyOn(other, "setTimeout");

      popout.close(false);
      vi.advanceTimersByTime(1000);

      expect(otherTimeout).toHaveBeenCalledExactlyOnceWith(
        expect.any(Function),
        1500,
      );
      expect(otherRemove).not.toHaveBeenCalled();

      other.close(false);
      vi.advanceTimersByTime(1000);

      expect(mainTimeout).toHaveBeenCalledExactlyOnceWith(
        expect.any(Function),
        500,
      );
      vi.advanceTimersByTime(499);
      expect(callback).not.toHaveBeenCalled();
      vi.advanceTimersByTime(1);
      expect(callback).toHaveBeenCalledOnce();
      expect(callback.mock.contexts[0]).toBe(main);
      vi.advanceTimersByTime(1000);
      expect(callback).toHaveBeenCalledOnce();
    } finally {
      other.close();
    }
  });

  it("unhooks a hooked idle popout that closes silently on the next tick", () => {
    const add = vi.spyOn(popout, "addEventListener");
    const remove = vi.spyOn(popout, "removeEventListener");
    const stop = vi.spyOn(main, "clearInterval");
    const callback = vi.fn();
    inject.setTimeout(callback, 20);

    vi.advanceTimersByTime(20);
    expect(callback).toHaveBeenCalledOnce();
    popout.close(false);
    vi.advanceTimersByTime(979);
    expect(remove).not.toHaveBeenCalled();
    expect(stop).not.toHaveBeenCalled();

    vi.advanceTimersByTime(1);

    expect(remove).toHaveBeenCalledExactlyOnceWith(
      "pagehide",
      add.mock.calls[0]?.[1],
    );
    expect(stop).toHaveBeenCalledOnce();
    expect(vi.getTimerCount()).toBe(0);
    vi.advanceTimersByTime(1000);
    expect(callback).toHaveBeenCalledOnce();
  });

  it("sweeps a closed popout when adding the pagehide listener throws", () => {
    const add = vi.spyOn(popout, "addEventListener").mockImplementation(() => {
      throw new Error("cannot add pagehide listener");
    });
    const start = vi.spyOn(main, "setInterval");
    const mainTimeout = vi.spyOn(main, "setTimeout");
    const callback = vi.fn();
    inject.setTimeout(callback, 20);
    expect(start).toHaveBeenCalledBefore(add);
    popout.close(false);

    vi.advanceTimersByTime(999);
    expect(callback).not.toHaveBeenCalled();
    vi.advanceTimersByTime(2);

    expect(mainTimeout).toHaveBeenCalledExactlyOnceWith(
      expect.any(Function),
      0,
    );
    expect(callback).toHaveBeenCalledOnce();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("migrates a timeout to main when the focused popout throws and clears only that timeout", () => {
    const other = new FakeWindow();
    const otherTimeout = vi
      .spyOn(other, "setTimeout")
      .mockImplementation(() => {
        throw new Error("popout is unavailable");
      });
    const mainClear = vi.spyOn(main, "clearTimeout");
    const unrelated = vi.fn();
    const migrated = vi.fn();
    main.setTimeout(unrelated, 2000);
    const id = inject.setTimeout(migrated, 2000);

    main.activeWindow = other;
    popout.close(false);
    vi.advanceTimersByTime(1000);
    inject.clearTimeout(id);
    inject.setTimeout(vi.fn(), 20);

    expect(otherTimeout).toHaveBeenCalledOnce();
    // The unrelated timer and the sweep used native IDs 1 and 2, respectively.
    expect(mainClear).toHaveBeenCalledExactlyOnceWith(3);
    vi.advanceTimersByTime(1000);
    expect(unrelated).toHaveBeenCalledOnce();
    expect(migrated).not.toHaveBeenCalled();
  });

  it("rethrows a main-window scheduling error and releases the failed handle", () => {
    const error = new Error("main scheduling failed");
    const mainClear = vi.spyOn(main, "clearTimeout");
    vi.spyOn(popout, "setTimeout").mockReturnValueOnce(0);
    vi.spyOn(main, "setTimeout").mockImplementationOnce(() => {
      throw error;
    });

    expect(() => inject.setTimeout(vi.fn(), 20)).toThrow(error);

    const firstHandle = 0x80000000;
    inject.clearTimeout(firstHandle);
    // An untracked handle passes through without looking up a native ID.
    expect(mainClear).toHaveBeenCalledExactlyOnceWith(firstHandle);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("keeps migrating pending timers when main rejects one schedule", () => {
    const error = new Error("main scheduling failed");
    const mainClear = vi.spyOn(main, "clearTimeout");
    const rejected = vi.fn();
    const migrated = vi.fn();
    const id = inject.setTimeout(rejected, 2000);
    inject.setTimeout(migrated, 2000);
    popout.close(false);
    vi.spyOn(main, "setTimeout").mockImplementationOnce(() => {
      throw error;
    });

    expect(() => vi.advanceTimersByTime(1000)).toThrow(error);
    inject.clearTimeout(id);
    expect(mainClear).toHaveBeenCalledExactlyOnceWith(id);

    vi.advanceTimersByTime(1000);
    expect(rejected).not.toHaveBeenCalled();
    expect(migrated).toHaveBeenCalledOnce();
  });

  it("unhooks an idle popout even when migration throws on the same tick", () => {
    const other = new FakeWindow();
    const add = vi.spyOn(other, "addEventListener");
    const remove = vi.spyOn(other, "removeEventListener");
    const error = new Error("main scheduling failed");

    try {
      inject.setTimeout(vi.fn(), 2000);
      main.activeWindow = other;
      const idleTimer = inject.setTimeout(vi.fn(), 20);
      inject.clearTimeout(idleTimer);
      expect(remove).not.toHaveBeenCalled();

      main.activeWindow = main;
      popout.close(false);
      vi.spyOn(main, "setTimeout").mockImplementationOnce(() => {
        throw error;
      });

      expect(() => vi.advanceTimersByTime(1000)).toThrow(error);
      expect(remove).toHaveBeenCalledExactlyOnceWith(
        "pagehide",
        add.mock.calls[0]?.[1],
      );
    } finally {
      other.close();
    }
  });

  it("falls back to main when the popout returns zero and moves older timers too", () => {
    const previous = vi.fn();
    const next = vi.fn();
    const later = vi.fn();
    const popoutTimeout = vi.spyOn(popout, "setTimeout");
    inject.setTimeout(previous, 20);
    popout.close(false);
    // The timer queue is gone before window selection can observe the close.
    vi.spyOn(popout, "closed", "get").mockReturnValue(false);

    inject.setTimeout(next, 20);
    inject.setTimeout(later, 20);

    expect(popoutTimeout).toHaveBeenCalledTimes(2);
    vi.advanceTimersByTime(20);
    expect(previous).toHaveBeenCalledOnce();
    expect(next).toHaveBeenCalledOnce();
    expect(later).toHaveBeenCalledOnce();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("runs zero-delay timeouts in registration order when a popout that reads open returns zero", () => {
    const calls: string[] = [];
    inject.setTimeout(() => calls.push("first"), 0);
    popout.close(false);
    vi.spyOn(popout, "closed", "get").mockReturnValue(false);
    inject.setTimeout(() => calls.push("second"), 0);

    vi.advanceTimersByTime(0);

    expect(calls).toEqual(["first", "second"]);
  });

  it.each(["closed popout focused", "main focused", "late pagehide"])(
    "runs zero-delay timeouts in registration order after a detected close (%s)",
    (scenario) => {
      const calls: string[] = [];
      inject.setTimeout(() => calls.push("first"), 0);
      popout.close(false);
      if (scenario === "main focused") main.activeWindow = main;
      inject.setTimeout(() => calls.push("second"), 0);
      if (scenario === "late pagehide") {
        popout.dispatchEvent(new Event("pagehide"));
      }

      vi.advanceTimersByTime(0);

      expect(calls).toEqual(["first", "second"]);
    },
  );

  it.each(["interval", "frame"])(
    "migrates closed popouts in hook order before scheduling a new %s even after an error",
    (kind) => {
      const other = new FakeWindow();
      const calls: string[] = [];
      inject.setTimeout(() => calls.push("first"), 16);
      main.activeWindow = other;
      inject.setTimeout(() => calls.push("second"), 16);
      other.close(false);
      popout.close(false);
      vi.spyOn(main, "setTimeout").mockImplementationOnce(() => {
        throw new Error("cannot migrate the first timeout");
      });

      const callback = (): void => {
        calls.push("new");
      };
      const id =
        kind === "interval"
          ? inject.setInterval(callback, 16)
          : inject.requestAnimationFrame(callback);
      vi.advanceTimersByTime(16);
      if (kind === "interval") inject.clearInterval(id);

      expect(calls).toEqual(["second", "new"]);
    },
  );

  it("migrates to the next focused popout and hooks it only once", () => {
    const other = new FakeWindow();
    const otherListener = vi.spyOn(other, "addEventListener");
    const otherTimeout = vi.spyOn(other, "setTimeout");
    const mainTimeout = vi.spyOn(main, "setTimeout");
    const callback = vi.fn();

    try {
      inject.setTimeout(callback, 100);
      inject.setTimeout(callback, 200);
      vi.advanceTimersByTime(25);
      main.activeWindow = other;
      popout.close();

      expect(otherTimeout.mock.calls.map(([, delay]) => delay)).toEqual([
        75, 175,
      ]);
      expect(otherListener).toHaveBeenCalledExactlyOnceWith(
        "pagehide",
        expect.any(Function),
        { once: true },
      );
      expect(mainTimeout).not.toHaveBeenCalled();
      other.close();
      vi.advanceTimersByTime(175);
      expect(callback).toHaveBeenCalledTimes(2);
    } finally {
      other.close();
    }
  });

  it("hooks one pagehide listener and releases entries on fire or clear", () => {
    const listener = vi.spyOn(popout, "addEventListener");
    const mainClear = vi.spyOn(main, "clearTimeout");
    const mainCancel = vi.spyOn(main, "cancelAnimationFrame");
    const callback = vi.fn();

    const fired = inject.setTimeout(callback, 20);
    const cleared = inject.setInterval(vi.fn(), 20);
    const canceled = inject.requestAnimationFrame(vi.fn());
    inject.clearInterval(cleared);
    inject.cancelAnimationFrame(canceled);
    vi.advanceTimersByTime(20);
    expect(callback).toHaveBeenCalledOnce();

    inject.clearTimeout(fired);
    inject.clearTimeout(cleared);
    inject.cancelAnimationFrame(canceled);
    expect(mainClear.mock.calls).toEqual([[fired], [cleared]]);
    expect(mainCancel).toHaveBeenCalledExactlyOnceWith(canceled);
    expect(listener).toHaveBeenCalledExactlyOnceWith(
      "pagehide",
      expect.any(Function),
      { once: true },
    );
    popout.close();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("keeps one listener and sweeper during a clear-then-set timeout loop", () => {
    const add = vi.spyOn(popout, "addEventListener");
    const remove = vi.spyOn(popout, "removeEventListener");
    const start = vi.spyOn(main, "setInterval");
    const stop = vi.spyOn(main, "clearInterval");
    const callback = vi.fn();
    let id = inject.setTimeout(callback, 50);

    for (let step = 0; step < 60; step++) {
      inject.clearTimeout(id);
      id = inject.setTimeout(callback, 50);
    }
    inject.clearTimeout(id);

    expect(add).toHaveBeenCalledExactlyOnceWith(
      "pagehide",
      expect.any(Function),
      { once: true },
    );
    expect(start).toHaveBeenCalledExactlyOnceWith(expect.any(Function), 1000);
    expect(remove).not.toHaveBeenCalled();
    expect(stop).not.toHaveBeenCalled();

    vi.advanceTimersByTime(1000);

    expect(remove).toHaveBeenCalledExactlyOnceWith(
      "pagehide",
      add.mock.calls[0]?.[1],
    );
    expect(stop).toHaveBeenCalledExactlyOnceWith(start.mock.results[0]?.value);
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each(["timeout", "frame"])(
    "keeps one listener and sweeper during a self-rescheduling %s loop",
    (kind) => {
      const add = vi.spyOn(popout, "addEventListener");
      const remove = vi.spyOn(popout, "removeEventListener");
      const start = vi.spyOn(main, "setInterval");
      const stop = vi.spyOn(main, "clearInterval");
      const schedule =
        kind === "timeout" ? inject.setTimeout : inject.requestAnimationFrame;
      let remaining = 60;
      const callback = vi.fn(() => {
        if (--remaining > 0) schedule(callback);
      });

      const elapsed = 60 * 16;
      schedule(callback);
      vi.advanceTimersByTime(elapsed);

      expect(callback).toHaveBeenCalledTimes(60);
      expect(add).toHaveBeenCalledOnce();
      expect(start).toHaveBeenCalledOnce();
      expect(remove).not.toHaveBeenCalled();
      expect(stop).not.toHaveBeenCalled();

      vi.advanceTimersByTime(1000 - elapsed);

      expect(remove).toHaveBeenCalledExactlyOnceWith(
        "pagehide",
        add.mock.calls[0]?.[1],
      );
      expect(stop).toHaveBeenCalledExactlyOnceWith(
        start.mock.results[0]?.value,
      );
      expect(vi.getTimerCount()).toBe(0);
    },
  );

  it.each(["fires", "is cleared"])(
    "unhooks the open popout on the next sweep when its last timer %s and hooks it again later",
    (ending) => {
      const add = vi.spyOn(popout, "addEventListener");
      const remove = vi.spyOn(popout, "removeEventListener");
      const id = inject.setTimeout(vi.fn(), 20);

      if (ending === "is cleared") inject.clearTimeout(id);
      vi.advanceTimersByTime(1000);

      expect(add).toHaveBeenCalledOnce();
      expect
        .soft(remove)
        .toHaveBeenCalledExactlyOnceWith("pagehide", add.mock.calls[0]?.[1]);
      expect.soft(vi.getTimerCount()).toBe(0);

      const later = vi.fn();
      inject.setTimeout(later, 20);
      expect(add).toHaveBeenCalledTimes(2);
      expect(vi.getTimerCount()).toBe(2);
      popout.close();
      expect(remove).toHaveBeenLastCalledWith(
        "pagehide",
        add.mock.calls[1]?.[1],
      );
      vi.advanceTimersByTime(20);
      expect(later).toHaveBeenCalledOnce();
    },
  );

  it("unhooks only idle popouts on each sweep", () => {
    const other = new FakeWindow();
    const remove = vi.spyOn(popout, "removeEventListener");
    const otherRemove = vi.spyOn(other, "removeEventListener");
    const stop = vi.spyOn(main, "clearInterval");

    try {
      inject.setTimeout(vi.fn(), 20);
      main.activeWindow = other;
      const id = inject.setInterval(() => {
        inject.clearInterval(id);
      }, 1500);

      vi.advanceTimersByTime(1000);
      expect(remove).toHaveBeenCalledOnce();
      expect(otherRemove).not.toHaveBeenCalled();
      expect(stop).not.toHaveBeenCalled();

      vi.advanceTimersByTime(500);
      expect(otherRemove).not.toHaveBeenCalled();

      vi.advanceTimersByTime(500);
      expect(otherRemove).toHaveBeenCalledOnce();
      expect(stop).toHaveBeenCalledOnce();
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      other.close();
    }
  });

  it("unhooks the popout on the next sweep even when its last timer's callback throws", () => {
    const remove = vi.spyOn(popout, "removeEventListener");
    inject.setTimeout(() => {
      throw new Error("callback failed");
    }, 20);

    expect(() => vi.advanceTimersByTime(20)).toThrow("callback failed");
    expect(remove).not.toHaveBeenCalled();
    vi.advanceTimersByTime(980);
    expect(remove).toHaveBeenCalledWith("pagehide", expect.any(Function));
    expect(vi.getTimerCount()).toBe(0);
  });

  it("passes string handlers to the main window and returns native IDs", () => {
    const popoutTimeout = vi.spyOn(popout, "setTimeout");
    const mainTimeout = vi.spyOn(main, "setTimeout");
    const mainInterval = vi.spyOn(main, "setInterval");
    const code = "String(1)";

    expect(inject.setTimeout(code, 20)).toBe(1);
    expect(inject.setInterval(code, 30)).toBe(2);

    expect(mainTimeout).toHaveBeenCalledExactlyOnceWith(code, 20);
    expect(mainInterval).toHaveBeenCalledExactlyOnceWith(code, 30);
    expect(popoutTimeout).not.toHaveBeenCalled();
  });

  it.each([
    ["setTimeout", null],
    ["setInterval", undefined],
  ] satisfies readonly (readonly ["setTimeout" | "setInterval", unknown])[])(
    "passes %s the handler value %s in the main window and returns a native ID",
    (schedule, handler) => {
      const mainSchedule = vi.spyOn(main, schedule);

      const id: unknown = Reflect.apply(inject[schedule], undefined, [
        handler,
        20,
      ]);

      expect(() => vi.advanceTimersByTime(20)).not.toThrow();
      expect(id).toBe(1);
      expect(mainSchedule).toHaveBeenCalledExactlyOnceWith(handler, 20);
    },
  );

  it("uses the native signed 32-bit delay to compute the migration deadline", () => {
    const callback = vi.fn();
    inject.setTimeout(callback, 0x100000000 + 20);
    vi.advanceTimersByTime(10);

    popout.close();
    vi.advanceTimersByTime(9);
    expect(callback).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(callback).toHaveBeenCalledOnce();
  });

  it("passes a zero delay to the main window when a migrated timeout wraps negative", () => {
    const popoutTimeout = vi.spyOn(popout, "setTimeout");
    const mainTimeout = vi.spyOn(main, "setTimeout");
    const callback = vi.fn();
    const delay = 0x80000000 + 20;
    inject.setTimeout(callback, delay);

    popout.close();

    expect(popoutTimeout).toHaveBeenCalledExactlyOnceWith(
      expect.any(Function),
      delay,
    );
    expect(mainTimeout).toHaveBeenCalledExactlyOnceWith(
      expect.any(Function),
      0,
    );
    vi.advanceTimersByTime(0);
    expect(callback).toHaveBeenCalledOnce();
  });

  it("migrates and runs a popout timeout with real timers", async () => {
    vi.useRealTimers();
    const fired = new Promise<string>((resolve) => {
      inject.setTimeout(() => {
        resolve("fired");
      }, 20);
    });

    popout.close();

    await expect(fired).resolves.toBe("fired");
  });
});
