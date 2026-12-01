// @vitest-environment node
import { describe, it, expect } from "vitest";

// A worker has no `window`: the scheduler and the thread object load and run without one
describe("the thread scheduler without a window", () => {
  it("loads, and runs a thread", async () => {
    expect(typeof window).toBe("undefined");
    const { ThreadDefinition } = await import("../../src/Utils/thread");
    const end = await new Promise(resolve =>
      new ThreadDefinition(2, (n: number, { schedule, resolve: done }: { schedule(work: () => void): void, resolve(value: number): void }) => {
        schedule(() => done(n * 2));
      }).OnEnd((data, status) => resolve([data, status])));

    expect(end).toEqual([4, "RESULT"]);
  });
});
