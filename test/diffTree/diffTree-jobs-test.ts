import { describe, it, expect } from "vitest";
import { ObservableDiffTree } from "../../src/Store/Diff/observableDiffTree";
import { IThreadControls, ThreadDefinition } from "../../src/Utils/thread";

// Under SYNC_SCHEDULING a thread has ended when it is returned, so a job is taken as its
// output in the run that called it, as a synchronous projection's is.

const Job = (work: (value: any) => any) => (value: any) =>
  new ThreadDefinition(({ schedule, resolve, error }: IThreadControls<any>) => {
    schedule(() => {
      try { resolve(work(value)); }
      catch (err) { error(err); }
    });
  });

describe("DiffTree jobs (sync scheduling)", () => {
  it("writes a job's output, and runs what reads it, in the run that started it", () => {
    const tree = new ObservableDiffTree({ routes: { "/": { projections: {
      double: { reads: ["count"], projection: Job(count => count * 2) },
      text: { reads: ["$projection_double"], projection: (double: number) => `double ${double}` },
    } } } });
    let settled = 0;
    tree.OnSettled(() => { settled++; });

    tree.WritePath("count", 2);
    tree.RunProjections();
    expect(tree.ReadPath("$projection_double")).toBe(4);
    expect(tree.ReadPath("$projection_text")).toBe("double 4");
    // The run in progress ran what reads it: nothing is left for the owner
    expect(settled).toBe(0);

    tree.WritePath("count", 3);
    tree.RunProjections();
    expect(tree.ReadPath("$projection_text")).toBe("double 6");
  });

  it("keeps the output when a job ends with an error, and runs it again on the next change", () => {
    const tree = new ObservableDiffTree({ routes: { "/": { projections: {
      copy: { reads: ["value"], projection: Job(value => {
        if (value === "bad")
          throw new Error("bad value");

        return value;
      }) },
    } } } });

    tree.WritePath("value", "good");
    tree.RunProjections();
    tree.WritePath("value", "bad");
    tree.RunProjections();
    expect(tree.ReadPath("$projection_copy")).toBe("good");

    tree.WritePath("value", "better");
    tree.RunProjections();
    expect(tree.ReadPath("$projection_copy")).toBe("better");
  });

  it("promotes a job's keyed values", () => {
    const tree = new ObservableDiffTree({ routes: { "/": { projections: {
      people: { reads: ["names"], projection: Job((names: string[]) => names.map(name => ({ id: name }))), keyFunc: (value: any) => value?.id },
    } } } });

    tree.WritePath("names", ["ada", "bob"]);
    tree.RunProjections();
    expect(tree.ReadPath("$projection_people_ada")).toEqual({ id: "ada" });
  });

  it("has every status ready after a run whose jobs ended in it, and error for one that failed", () => {
    const tree = new ObservableDiffTree({ routes: { "/": { projections: {
      copy: { reads: ["value"], projection: Job(value => {
        if (value === "bad")
          throw new Error("bad value");

        return value;
      }) },
      reader: { reads: ["$projection_copy"], projection: (copy: string) => copy },
    } } } });

    tree.WritePath("value", "good");
    tree.RunProjections();
    expect(tree.ReadPath("$status_copy")).toEqual({ state: "ready" });
    expect(tree.ReadPath("$status_reader")).toEqual({ state: "ready" });

    tree.WritePath("value", "bad");
    tree.RunProjections();
    expect(tree.ReadPath("$status_copy")).toEqual({ state: "error", error: "bad value" });
    expect(tree.ReadPath("$status_reader")).toEqual({ state: "error", error: "bad value" });

    tree.WritePath("value", "better");
    tree.RunProjections();
    expect(tree.ReadPath("$status_reader")).toEqual({ state: "ready" });
  });
});
