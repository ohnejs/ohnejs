/**
 * When a server last had no request in flight.
 */
export interface IdleClock {
  /**
   * Requests in flight that count as activity.
   */
  busy: number;

  /**
   * When the last of them finished, or the clock was created, as epoch milliseconds.
   */
  since: number;
}

interface Hold {
  clock: IdleClock;
  exempt(): void;
}

const holds = new WeakMap<Request, Hold>();

/**
 * Creates a clock that reads idle from now on.
 */
export function createIdleClock(): IdleClock {
  return { busy: 0, since: Date.now() };
}

/**
 * Counts one request as busy on `clock` until `release`.
 * `attach` lets `useIdleSince` find it by its `Request`; one exempted there ends without moving `since`.
 */
export function holdBusy(clock: IdleClock): { attach(request: Request): void; release(): void } {
  clock.busy++;
  let held = true;
  let counts = true;
  const end = () => {
    if (!held) return;
    held = false;
    clock.busy--;
  };
  return {
    attach(request) {
      holds.set(request, {
        clock,
        exempt() {
          counts = false;
          end();
        },
      });
    },
    release() {
      if (held && counts) clock.since = Date.now();
      end();
    },
  };
}

/**
 * Returns the hold the transport attached to `request`, if any.
 */
export function heldBy(request: Request): Hold | undefined {
  return holds.get(request);
}
