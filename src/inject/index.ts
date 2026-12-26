/**
 * Timer globals for bundles built with esbuild `inject`.
 *
 * New timers go to the focused window (`self.activeWindow`), so they keep
 * running while the main window is hidden. A timer that lands on the main
 * window (`self`) is the native call and returns the native id. A timer that
 * lands on a popout gets a handle from `[FIRST, LAST]` and moves to a live
 * window when its popout goes away. This range is above every native timeout
 * and interval id. Frame ids count up from 1 per window and are assumed to
 * stay below this range.
 * An idle popout is unhooked on the next sweeper tick so clearing and replacing
 * a timer in the same task reuses its hook.
 *
 * `inject` replaces the free names `setTimeout`, `clearTimeout`, ... in every
 * bundled module, this one included: always call them on `self` or a window.
 */
import type {} from "obsidian";

type Kind = "frame" | "interval" | "timeout";

interface Entry {
  readonly kind: Kind;
  readonly call: (receiver: Window, time: number) => void;
  readonly delay: number | undefined;
  /**
   * When a timeout is due, on the clock of `self.performance`.
   * A browser that clamps a nested timer runs it up to 4 ms after this due time.
   */
  readonly due: number;
  /** Mutable: the window that holds the native timer changes on migration. */
  win: Window;
  /** Mutable: the id that `win` gave. */
  native: number;
}

interface Migration {
  readonly id: number;
  readonly entry: Entry;
  readonly delay: number;
  readonly registration: number;
}

// clearTimeout takes a WebIDL long, so IDs in [2^31, 2^32) become negative
// and cancel nothing. cancelAnimationFrame takes an unsigned long, so they
// stay positive. Native frame IDs are assumed to stay below this range.
// Values >= 2^32 wrap onto native IDs.
const FIRST = 0x80000000,
  LAST = 0xffffffff,
  SWEEP_MS = 1000,
  CLAMP_MS = 4;
const entries = new Map<number, Entry>();
const hooked = new Map<Window, () => void>();
const gone = new WeakSet<Window>();
let last = LAST;
let sweeper: number | undefined;

/** `activeWindow` is missing outside Obsidian, whatever its type says. */
function isWindow(value: unknown): value is Window {
  return typeof value === "object" && value !== null && "closed" in value;
}

function owner(): Window {
  const win: unknown = self.activeWindow;
  return !isWindow(win) || win === self || win.closed || gone.has(win)
    ? self
    : win;
}

function disarm(entry: Entry): void {
  try {
    if (entry.kind === "frame") {
      entry.win.cancelAnimationFrame(entry.native);
    } else {
      entry.win.clearTimeout(entry.native);
    }
  } catch {
    // The window is gone, and its timers with it.
  }
}

function unhook(win: Window): void {
  const listener = hooked.get(win);
  if (listener === undefined) {
    return;
  }
  hooked.delete(win);
  try {
    win.removeEventListener("pagehide", listener);
  } catch {
    // A window that is already gone can reject listener removal.
  }
  if (hooked.size === 0 && sweeper !== undefined) {
    self.clearInterval(sweeper);
    sweeper = undefined;
  }
}

function arm(id: number, entry: Entry, win: Window, delay?: number): boolean {
  const run = (time?: number): void => {
    // A native timer that a migration could not clear must not fire again.
    if (entries.get(id) !== entry || entry.win !== win) {
      return;
    }
    const { call } = entry;
    if (entry.kind === "interval") {
      call(win, time ?? 0);
      return;
    }
    entries.delete(id);
    call(win, time ?? 0);
  };
  let native: number;
  try {
    native =
      entry.kind === "frame"
        ? win.requestAnimationFrame(run)
        : entry.kind === "interval"
          ? win.setInterval(run, delay)
          : win.setTimeout(run, delay);
  } catch (error) {
    if (win === self) {
      throw error;
    }
    return false;
  }
  // A window that is torn down returns 0 and never calls back.
  if (win !== self && native === 0) {
    return false;
  }
  entry.win = win;
  entry.native = native;
  return true;
}

function nativeDelay(delay: number | undefined): number {
  // The DOM converts the delay to a signed 32-bit integer before clamping.
  return Math.max(0, (delay ?? 0) | 0);
}

/**
 * Sort timeouts by due time and registration. Merge intervals by registration.
 * Each timeout takes the highest registration seen so far among the sorted
 * timeouts. This preserves each kind's order when the ties form a cycle.
 */
function tieOrder(timers: readonly Migration[]): Migration[] {
  const timeouts = timers
    .filter(({ entry }) => entry.kind === "timeout")
    .sort(
      (a, b) => a.entry.due - b.entry.due || a.registration - b.registration,
    );
  const ranked: { readonly rank: number; readonly timer: Migration }[] = [];
  let rank = 0;
  for (const timer of timeouts) {
    rank = Math.max(rank, timer.registration);
    ranked.push({ rank, timer });
  }
  for (const timer of timers) {
    if (timer.entry.kind !== "timeout") {
      ranked.push({ rank: timer.registration, timer });
    }
  }
  return ranked
    .sort(
      (a, b) =>
        a.rank - b.rank ||
        (a.timer.entry.kind === "timeout" && b.timer.entry.kind === "timeout"
          ? a.timer.entry.due - b.timer.entry.due
          : 0) ||
        a.timer.registration - b.timer.registration,
    )
    .map(({ timer }) => timer);
}

function migrate(win: Window): void {
  gone.add(win);
  unhook(win);
  const now = self.performance.now();
  const errors: unknown[] = [];
  const frames: Migration[] = [];
  const timersByDelay = new Map<number, Migration[]>();
  let registration = 0;
  for (const [id, entry] of entries) {
    if (entry.win !== win) continue;
    // Clamp before conversion so a very overdue timeout cannot wrap positive.
    const delay =
      entry.kind === "timeout"
        ? nativeDelay(Math.max(0, entry.due - now))
        : nativeDelay(entry.delay);
    const migration: Migration = {
      delay,
      entry,
      id,
      registration: registration++,
    };
    if (entry.kind === "frame") {
      frames.push(migration);
      continue;
    }
    const group = timersByDelay.get(delay);
    if (group === undefined) timersByDelay.set(delay, [migration]);
    else group.push(migration);
  }
  // The order must hold with and without the 4 ms clamp. Pagehide and arms
  // into another popout run unclamped. A late sweep tick or a shim call deep
  // inside nested timers runs clamped.
  // Start with the clamped tie order. Hold an interval until the last timeout
  // that precedes it at its raw delay is queued.
  // Append with loops, not spreads: a batch can exceed the engine's argument
  // limit, which would throw after the popout was unhooked.
  const pending: Migration[] = [];
  const short: Migration[] = [];
  const anchorByInterval = new Map<Migration, Migration>();
  for (const [delay, group] of timersByDelay) {
    if (delay > CLAMP_MS) continue;
    for (const timer of group) {
      short.push(timer);
    }
    let timeout: Migration | undefined;
    for (const timer of tieOrder(group)) {
      if (timer.entry.kind === "timeout") timeout = timer;
      else if (timeout !== undefined) anchorByInterval.set(timer, timeout);
    }
  }
  const queuedTimeouts = new Set<Migration>();
  const held = new Map<Migration, Migration[]>();
  for (const timer of tieOrder(short)) {
    const anchor = anchorByInterval.get(timer);
    if (anchor !== undefined && !queuedTimeouts.has(anchor)) {
      const waiting = held.get(anchor);
      if (waiting === undefined) held.set(anchor, [timer]);
      else waiting.push(timer);
      continue;
    }
    pending.push(timer);
    if (timer.entry.kind === "timeout") {
      queuedTimeouts.add(timer);
      for (const interval of held.get(timer) ?? []) {
        pending.push(interval);
      }
    }
  }
  for (const delay of [...timersByDelay.keys()].sort((a, b) => a - b)) {
    if (delay <= CLAMP_MS) continue;
    for (const timer of tieOrder(timersByDelay.get(delay) ?? [])) {
      pending.push(timer);
    }
  }
  for (const frame of frames) {
    pending.push(frame);
  }
  for (const { delay, entry, id } of pending) {
    disarm(entry);
    try {
      place(id, entry, delay);
    } catch (error) {
      errors.push(error);
    }
  }
  if (errors.length !== 0) {
    throw errors[0];
  }
}

function sweep(ignoreMigrationErrors = false): void {
  for (const win of hooked.keys()) {
    if (win.closed) {
      try {
        migrate(win);
      } catch (error) {
        // A prior timer's failure must not block a new one.
        if (!ignoreMigrationErrors) {
          throw error;
        }
      }
    }
  }
}

function sweepTick(): void {
  try {
    sweep();
  } finally {
    const occupied = new Set<Window>();
    for (const entry of entries.values()) {
      occupied.add(entry.win);
    }
    for (const win of hooked.keys()) {
      if (!occupied.has(win)) {
        unhook(win);
      }
    }
  }
}

function place(id: number, entry: Entry, delay?: number): void {
  const win = owner();
  try {
    if (!arm(id, entry, win, delay)) {
      // Re-arm older timers first to preserve their order at equal delays.
      migrate(win);
      arm(id, entry, self, delay);
      return;
    }
  } catch (error) {
    entries.delete(id);
    throw error;
  }
  if (win === self || hooked.has(win)) {
    return;
  }
  const listener = (): void => {
    migrate(win);
  };
  sweeper ??= self.setInterval(sweepTick, SWEEP_MS);
  hooked.set(win, listener);
  try {
    win.addEventListener("pagehide", listener, { once: true });
  } catch {
    // The sweep still watches this window if the listener could not be added.
  }
}

function track(kind: Kind, call: Entry["call"], delay?: number): number {
  do {
    last = last >= LAST ? FIRST : last + 1;
  } while (entries.has(last));
  const id = last,
    entry: Entry = {
      call,
      delay,
      due: self.performance.now() + nativeDelay(delay),
      kind,
      native: 0,
      win: self,
    };
  entries.set(id, entry);
  place(id, entry, delay);
  return id;
}

function untrack(id: unknown, frame: boolean): boolean {
  if (typeof id !== "number" && typeof id !== "string") {
    return false;
  }
  const handle = typeof id === "number" ? id : Number(id);
  if (!(handle >= FIRST && handle <= LAST)) {
    return false;
  }
  const entry = entries.get(handle);
  if (entry === undefined || (entry.kind === "frame") !== frame) {
    return false;
  }
  entries.delete(handle);
  disarm(entry);
  return true;
}

export function requestAnimationFrame(
  ...args: Parameters<AnimationFrameProvider["requestAnimationFrame"]>
): ReturnType<AnimationFrameProvider["requestAnimationFrame"]> {
  if (hooked.size !== 0) sweep(true);
  const [callback] = args;
  if (typeof callback !== "function" || owner() === self) {
    return self.requestAnimationFrame(...args);
  }
  return track("frame", (_receiver, time) => {
    callback(time);
  });
}

export function setInterval(
  ...args: Parameters<WindowOrWorkerGlobalScope["setInterval"]>
): ReturnType<WindowOrWorkerGlobalScope["setInterval"]> {
  if (hooked.size !== 0) sweep(true);
  const [handler] = args;
  // The DOM stringifies non-function handlers, which the shim cannot wrap
  // and passes unchanged to the main window.
  if (typeof handler !== "function" || owner() === self) {
    return self.setInterval(...args);
  }
  const [, delay, ...rest] = args;
  return track(
    "interval",
    (receiver) => {
      Reflect.apply(handler, receiver, rest);
    },
    delay,
  );
}

export function setTimeout(
  ...args: Parameters<WindowOrWorkerGlobalScope["setTimeout"]>
): ReturnType<WindowOrWorkerGlobalScope["setTimeout"]> {
  if (hooked.size !== 0) sweep(true);
  const [handler] = args;
  // The DOM stringifies non-function handlers, which the shim cannot wrap
  // and passes unchanged to the main window.
  if (typeof handler !== "function" || owner() === self) {
    return self.setTimeout(...args);
  }
  const [, delay, ...rest] = args;
  return track(
    "timeout",
    (receiver) => {
      Reflect.apply(handler, receiver, rest);
    },
    delay,
  );
}

export function cancelAnimationFrame(
  ...args: Parameters<AnimationFrameProvider["cancelAnimationFrame"]>
): ReturnType<AnimationFrameProvider["cancelAnimationFrame"]> {
  if (!untrack(args[0], true)) {
    self.cancelAnimationFrame(...args);
  }
}

export function clearInterval(
  ...args: Parameters<WindowOrWorkerGlobalScope["clearInterval"]>
): ReturnType<WindowOrWorkerGlobalScope["clearInterval"]> {
  if (!untrack(args[0], false)) {
    self.clearInterval(...args);
  }
}

export function clearTimeout(
  ...args: Parameters<WindowOrWorkerGlobalScope["clearTimeout"]>
): ReturnType<WindowOrWorkerGlobalScope["clearTimeout"]> {
  if (!untrack(args[0], false)) {
    self.clearTimeout(...args);
  }
}
