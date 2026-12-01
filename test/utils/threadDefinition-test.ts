import { describe, it, expect } from "vitest";
import { IThreadControls, ThreadDefinition } from "../../src/Utils/thread";

// Under SYNC_SCHEDULING, a thread's work runs inside its constructor
describe("ThreadDefinition (sync scheduling)", () => {
  it("has ended when its constructor returns", () => {
    const ran: number[] = [];
    const thread = new ThreadDefinition([1, 2, 3], (items: number[], { schedule, resolve }: IThreadControls<number[]>) => {
      for (const item of items)
        schedule(() => { ran.push(item); });

      schedule(() => resolve(ran));
    });

    let end: unknown;
    thread.OnEnd((data, status) => { end = [data, status]; });
    expect(end).toEqual([[1, 2, 3], "RESULT"]);
  });

  it("ends as an error for error and a throw, and with undefined for work that runs out", () => {
    const reason = new Error("failed");
    const ends: unknown[] = [];
    new ThreadDefinition(({ error }: IThreadControls<number>) => error(reason))
      .OnEnd((data, status) => ends.push([data, status]));
    new ThreadDefinition(({ schedule }: IThreadControls<number>) => schedule(() => { throw reason; }))
      .OnEnd((data, status) => ends.push([data, status]));
    new ThreadDefinition((_: IThreadControls<number>) => { })
      .OnEnd((data, status) => ends.push([data, status]));

    expect(ends).toEqual([[reason, "ERROR"], [reason, "ERROR"], [undefined, "RESULT"]]);
  });

  it("does nothing on Cancel once it has ended", () => {
    const thread = new ThreadDefinition(({ resolve }: IThreadControls<number>) => resolve(1));
    thread.Cancel();

    let end: unknown;
    thread.OnEnd((data, status) => { end = [data, status]; });
    expect(end).toEqual([1, "RESULT"]);
  });

  it("made inside another thread's work, runs its scheduled work before that thread's constructor returns", () => {
    let inner: ThreadDefinition<string> | undefined;
    let innerEndedInside: boolean | undefined;
    const outer = new ThreadDefinition(({ schedule, resolve }: IThreadControls<string>) => {
      schedule(() => {
        inner = new ThreadDefinition(({ schedule, resolve }: IThreadControls<string>) => {
          schedule(() => { });
          schedule(() => resolve("inner"));
        });
        let ended = false;
        inner.OnEnd(() => { ended = true; });
        innerEndedInside = ended;
      });
      schedule(() => resolve("outer"));
    });

    const ends: unknown[] = [];
    outer.OnEnd(data => ends.push(data));
    inner!.OnEnd(data => ends.push(data));
    // Inside the outer thread's work the inner one hadn't run yet; both have once the outer constructor returns
    expect(innerEndedInside).toBe(false);
    expect(ends).toEqual(["outer", "inner"]);
  });
});
