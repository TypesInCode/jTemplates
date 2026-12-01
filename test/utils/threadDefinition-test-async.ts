import { describe, it, expect } from "vitest";
import { IThreadControls, Schedule, Thread as InThread, ThreadDefinition, ThreadStatus } from "../../src/Utils/thread";
import { Thread } from "../../src/Utils";

/** How a thread ended */
function Ended(thread: ThreadDefinition<any, any>) {
  return new Promise<[data: any, status: ThreadStatus]>(resolve => thread.OnEnd((data, status) => resolve([data, status])));
}

/** Holds the thread for about `ms` */
function Busy(ms: number) {
  const end = Date.now() + ms;
  while (Date.now() < end);
}

describe("ThreadDefinition", () => {
  it("is exported from the Utils barrel as Thread", () => {
    expect(Thread).toBe(ThreadDefinition);
  });

  it("made outside a thread, calls its callback with the data and its controls in the constructor, and runs what it schedules after", async () => {
    let called: unknown[] | undefined;
    let worked = false;
    const thread = new ThreadDefinition("a", 2, (name: string, count: number, controls: IThreadControls<string>) => {
      called = [name, count];
      controls.schedule(() => { worked = true; });
      controls.schedule(() => controls.resolve(name.repeat(count)));
    });

    expect(called).toEqual(["a", 2]);
    expect(worked).toBe(false);
    expect(await Ended(thread)).toEqual(["aa", "RESULT"]);
    expect(worked).toBe(true);
  });

  it("runs scheduled work in order, then ends with its result", async () => {
    const ran: number[] = [];
    const thread = new ThreadDefinition([1, 2, 3], (items: number[], { schedule, resolve }: IThreadControls<number[]>) => {
      for (const item of items)
        schedule(() => { ran.push(item); });

      schedule(() => resolve(ran));
    });

    expect(await Ended(thread)).toEqual([[1, 2, 3], "RESULT"]);
  });

  it("adds Schedule's work inside a callback to its own thread", async () => {
    const ran: string[] = [];
    const thread = new ThreadDefinition(({ schedule, resolve }: IThreadControls<string[]>) => {
      schedule(() => {
        Schedule(() => { ran.push("scheduled"); });
        ran.push("first");
      });
      schedule(() => resolve(ran));
    });

    expect(await Ended(thread)).toEqual([["first", "scheduled"], "RESULT"]);
  });

  it("ends at once on resolve: the work it has left is skipped", async () => {
    const ran: string[] = [];
    const thread = new ThreadDefinition(({ schedule, resolve }: IThreadControls<string[]>) => {
      schedule(() => {
        ran.push("before");
        // Work scheduled by work runs before the work after it
        schedule(() => { ran.push("nested"); });
      });
      schedule(() => {
        resolve(ran);
        ran.push("rest of the callback");
        schedule(() => { ran.push("scheduled after"); });
      });
      schedule(() => { ran.push("after"); });
    });

    const [data, status] = await Ended(thread);
    expect(status).toBe("RESULT");
    expect(data).toBe(ran);
    await new Promise(resolve => setTimeout(resolve, 5));
    expect(ran).toEqual(["before", "nested", "rest of the callback"]);
  });

  it("ends in the constructor on a resolve outside its scheduled work, which is skipped", async () => {
    let ran = false;
    const thread = new ThreadDefinition(({ schedule, resolve }: IThreadControls<number>) => {
      schedule(() => { ran = true; });
      resolve(1);
    });

    let end: unknown;
    thread.OnEnd((data, status) => { end = [data, status]; });
    expect(end).toEqual([1, "RESULT"]);
    await new Promise(resolve => setTimeout(resolve, 5));
    expect(ran).toBe(false);
  });

  it("runs work that schedules work depth first, as Schedule does", async () => {
    const ran: string[] = [];
    const thread = new ThreadDefinition(({ schedule, resolve }: IThreadControls<string[]>) => {
      for (const section of ["a", "b"])
        schedule(() => {
          ran.push(section);
          for (const item of [1, 2])
            schedule(() => {
              ran.push(`${section}${item}`);
              schedule(() => { ran.push(`${section}${item}.x`); });
            });
        });

      schedule(() => resolve(ran));
    });

    expect((await Ended(thread))[0]).toEqual(["a", "a1", "a1.x", "a2", "a2.x", "b", "b1", "b1.x", "b2", "b2.x"]);
  });

  it("has ended when its constructor returns when nothing is scheduled", () => {
    const thread = new ThreadDefinition(({ resolve }: IThreadControls<number>) => resolve(1));
    let end: unknown;
    thread.OnEnd((data, status) => { end = [data, status]; });
    expect(end).toEqual([1, "RESULT"]);

    // With no result either, with undefined; and a throw in the callback ends it as an error
    let none: unknown;
    new ThreadDefinition((_: IThreadControls<number>) => { }).OnEnd((data, status) => { none = [data, status]; });
    expect(none).toEqual([undefined, "RESULT"]);
    const thrown = new Error("thrown");
    let reason: unknown;
    new ThreadDefinition((_: IThreadControls<number>) => { throw thrown; }).OnEnd(data => { reason = data; });
    expect(reason).toBe(thrown);
  });

  it("ends with an error, and drops the work left", async () => {
    let ran = false;
    const reason = new Error("failed");
    const thread = new ThreadDefinition(({ schedule, error }: IThreadControls<number>) => {
      schedule(() => error(reason));
      schedule(() => { ran = true; });
    });

    expect(await Ended(thread)).toEqual([reason, "ERROR"]);
    await new Promise(resolve => setTimeout(resolve, 5));
    expect(ran).toBe(false);
  });

  it("is cancelled from outside before any of its scheduled work runs", async () => {
    let ran = false;
    const thread = new ThreadDefinition(({ schedule, resolve }: IThreadControls<number>) => {
      schedule(() => { ran = true; });
      schedule(() => resolve(1));
    });
    const ended = Ended(thread);
    thread.Cancel();

    expect(await ended).toEqual([undefined, "CANCELLED"]);
    await new Promise(resolve => setTimeout(resolve, 5));
    expect(ran).toBe(false);
  });

  it("is cancelled from inside one of its callbacks, which finishes", async () => {
    const ran: string[] = [];
    const thread: ThreadDefinition<number> = new ThreadDefinition(({ schedule }: IThreadControls<number>) => {
      schedule(() => {
        thread.Cancel();
        ran.push("after cancel");
      });
      schedule(() => { ran.push("dropped"); });
    });

    expect(await Ended(thread)).toEqual([undefined, "CANCELLED"]);
    await new Promise(resolve => setTimeout(resolve, 5));
    expect(ran).toEqual(["after cancel"]);
  });

  it("keeps the first value resolve was given", async () => {
    const thread = new ThreadDefinition(({ resolve }: IThreadControls<number>) => {
      resolve(1);
      resolve(2);
    });

    expect(await Ended(thread)).toEqual([1, "RESULT"]);
  });

  it("ends once: nothing after the first end counts", async () => {
    const ends: unknown[] = [];
    const reason = new Error("failed");
    const thread: ThreadDefinition<number> = new ThreadDefinition(({ resolve, error, schedule }: IThreadControls<number>) => {
      schedule(() => {
        error(reason);
        thread.Cancel();
        resolve(1);
        error(new Error("late"));
      });
      schedule(() => { ends.push("skipped"); });
    });
    thread.OnEnd((data, status) => ends.push([data, status]));

    await Ended(thread);
    await new Promise(resolve => setTimeout(resolve, 5));
    expect(ends).toEqual([[reason, "ERROR"]]);
  });

  it("calls OnEnd at once on a thread that has ended", async () => {
    const thread = new ThreadDefinition(({ resolve }: IThreadControls<number>) => resolve(7));
    await Ended(thread);

    let end: unknown;
    thread.OnEnd((data, status) => { end = [data, status]; });
    expect(end).toEqual([7, "RESULT"]);
  });

  it("calls OnEnd in the thread's context: a Thread callback made there runs after it, and what it schedules still runs", async () => {
    const ran: string[] = [];
    const thread = new ThreadDefinition(({ schedule, resolve }: IThreadControls<number>) => {
      schedule(() => { });
      schedule(() => resolve(1));
      schedule(() => { ran.push("skipped"); });
    });
    const ended = new Promise<void>(resolve => thread.OnEnd(() => {
      // As a store applying a commit does
      InThread(() => {
        ran.push("in thread");
        Schedule(() => { ran.push("scheduled"); });
      });
      ran.push("after");
      resolve();
    }));

    await ended;
    await new Promise(resolve => setTimeout(resolve, 5));
    expect(ran).toEqual(["after", "in thread", "scheduled"]);
  });

  it("ends as an error when a callback throws, and leaves other threads running", async () => {
    const thrown = new Error("thrown");
    const failing = new ThreadDefinition(({ schedule, resolve }: IThreadControls<number>) => {
      schedule(() => { throw thrown; });
      schedule(() => resolve(1));
    });
    const other = new ThreadDefinition(({ schedule, resolve }: IThreadControls<number>) => {
      schedule(() => { });
      schedule(() => resolve(2));
    });

    expect(await Ended(failing)).toEqual([thrown, "ERROR"]);
    expect(await Ended(other)).toEqual([2, "RESULT"]);
  });

  it("ends with undefined when its work runs out before it ends", async () => {
    const ran: number[] = [];
    const thread = new ThreadDefinition(({ schedule }: IThreadControls<number>) => {
      schedule(() => {
        ran.push(1);
        schedule(() => { ran.push(2); });
      });
    });

    expect(await Ended(thread)).toEqual([undefined, "RESULT"]);
    expect(ran).toEqual([1, 2]);
  });

  it("nests: made inside a thread's work, its work runs before the work that thread has left", async () => {
    const ran: string[] = [];
    let inner: ThreadDefinition<string> | undefined;
    let calledInConstructor: boolean | undefined;
    const outer = new ThreadDefinition(({ schedule, resolve }: IThreadControls<string>) => {
      schedule(() => {
        let called = false;
        inner = new ThreadDefinition(({ schedule, resolve }: IThreadControls<string>) => {
          called = true;
          schedule(() => { ran.push("inner work"); });
          schedule(() => resolve("inner"));
        });
        inner.OnEnd(() => ran.push("inner ended"));
        // Its callback is the outer thread's next work, not run in the constructor
        calledInConstructor = called;
        ran.push("outer work");
      });
      schedule(() => { ran.push("outer rest"); });
      schedule(() => resolve("outer"));
    });

    expect(await Ended(outer)).toEqual(["outer", "RESULT"]);
    expect(calledInConstructor).toBe(false);
    expect(ran).toEqual(["outer work", "inner work", "inner ended", "outer rest"]);
    expect(await Ended(inner!)).toEqual(["inner", "RESULT"]);
  });

  it("ending the thread it was made in doesn't end a nested thread", async () => {
    let inner: ThreadDefinition<string> | undefined;
    const outer: ThreadDefinition<string> = new ThreadDefinition(({ schedule, resolve }: IThreadControls<string>) => {
      schedule(() => {
        inner = new ThreadDefinition(({ schedule, resolve }: IThreadControls<string>) => {
          schedule(() => { });
          schedule(() => resolve("inner"));
        });
        outer.Cancel();
      });
      schedule(() => resolve("outer"));
    });

    expect(await Ended(outer)).toEqual([undefined, "CANCELLED"]);
    expect(await Ended(inner!)).toEqual(["inner", "RESULT"]);
  });

  it("a throw in a nested thread ends that thread only", async () => {
    const thrown = new Error("thrown");
    let inner: ThreadDefinition<string> | undefined;
    const outer = new ThreadDefinition(({ schedule, resolve }: IThreadControls<string>) => {
      schedule(() => {
        inner = new ThreadDefinition((_: IThreadControls<string>) => { throw thrown; });
      });
      schedule(() => resolve("outer"));
    });

    expect(await Ended(outer)).toEqual(["outer", "RESULT"]);
    expect(await Ended(inner!)).toEqual([thrown, "ERROR"]);
  });

  it("runs in slices: a timer set before its work fires before it ends", async () => {
    const order: string[] = [];
    const timer = new Promise<void>(resolve => setTimeout(() => {
      order.push("timer");
      resolve();
    }));
    const thread = new ThreadDefinition(({ schedule, resolve }: IThreadControls<number>) => {
      // About 60 ms of work in 5 ms callbacks: several 16 ms slices
      for (let x = 0; x < 12; x++)
        schedule(() => Busy(5));

      schedule(() => {
        order.push("thread");
        resolve(1);
      });
    });

    await Promise.all([timer, Ended(thread)]);
    expect(order).toEqual(["timer", "thread"]);
  });

  it("takes turns with another thread", async () => {
    const order: string[] = [];
    const Work = (name: string) => new ThreadDefinition(({ schedule, resolve }: IThreadControls<string>) => {
      for (let x = 0; x < 8; x++)
        schedule(() => Busy(5));

      schedule(() => {
        order.push(name);
        resolve(name);
      });
    });

    const start = Date.now();
    const first = Work("first");
    let secondStarted = 0;
    const second = new ThreadDefinition(({ schedule, resolve }: IThreadControls<string>) => {
      secondStarted = Date.now() - start;
      schedule(() => resolve("second"));
    });

    await Promise.all([Ended(first), Ended(second)]);
    // The second thread's first work ran after the first thread's first slice, not after all 40 ms of it
    expect(secondStarted).toBeLessThan(35);
  });
});
