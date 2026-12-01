import { describe, it, expect } from "vitest";
import { ObservableDiffTree } from "../../src/Store/Diff/observableDiffTree";
import { STATUS_PREFIX, type IProjectionStatus, type IRouteDefinitions } from "../../src/Store/Diff";
import { StoreSync } from "../../src/Store/Store/storeSync";
import { IThreadControls, ThreadDefinition } from "../../src/Utils/thread";
import { WaitFor } from "../store/worker-shim";

// Projections that return a thread (a job), with the scheduler running in slices: a job's
// output arrives after the run that started it.

/**
 * Jobs that keep running until they are opened: each started one is recorded with the value it
 * was started with, and resolves with `result(value)` once `Open` is called.
 */
function Gate(result: (value: any) => any = value => value) {
  let open = false;
  const started: any[] = [];
  const ended: any[] = [];
  return {
    started,
    /** Values whose job ran to its end */
    ended,
    Open() { open = true; },
    Close() { open = false; },
    Job: (value: any) => new ThreadDefinition(({ schedule, resolve, error }: IThreadControls<any>) => {
      started.push(value);
      const wait = () => {
        if (!open)
          return schedule(wait);

        ended.push(value);
        try { resolve(result(value)); }
        catch (err) { error(err); }
      };
      schedule(wait);
    }),
  };
}

function Tree(routes: IRouteDefinitions) {
  const tree = new ObservableDiffTree({ routes });
  let settled = 0;
  tree.OnSettled(() => { settled++; });
  return {
    tree,
    get settled() { return settled; },
    /** The statuses the last `Commit` carried, by projection key */
    statuses: {} as { [key: string]: string },
    /** Runs the projections and commits: the commit's records by root key, without the statuses */
    Commit() {
      tree.RunProjections();
      const diff = tree.Commit();
      // A status that changed is diffed inside it: read what was committed, by the roots the diff names
      this.statuses = {};
      for (const record of diff) {
        const key = String(record.path[0]);
        if (!key.startsWith(STATUS_PREFIX))
          continue;

        const status = tree.Committed(key) as IProjectionStatus;
        this.statuses[key.slice(STATUS_PREFIX.length)] = status.error ? `${status.state}: ${status.error}` : status.state;
      }

      return Object.fromEntries(diff
        .filter(record => !String(record.path[0]).startsWith(STATUS_PREFIX))
        .map(record => [record.path.join("."), "value" in record ? record.value : record.type]));
    },
  };
}

const Wait = (ms = 30) => new Promise(resolve => setTimeout(resolve, ms));

describe("DiffTree jobs", () => {
  it("writes a job's output when its thread ends, for a later commit, and runs what reads it then", async () => {
    const gate = Gate(count => count * 2);
    const t = Tree({ "/": { projections: {
      double: { reads: ["count"], projection: gate.Job },
      // Before the job's first result its output reads as undefined, as any unwritten key does
      text: { reads: ["$projection_double"], projection: (double: number | undefined) => double === undefined ? "waiting" : `double ${double}` },
      plain: { reads: ["count"], projection: (count: number) => count + 1 },
    } } });

    t.tree.WritePath("count", 2);
    // The run that starts the job commits what is synchronous, and nothing of the job
    expect(t.Commit()).toEqual({ count: 2, $projection_plain: 3, $projection_text: "waiting" });

    await Wait();
    expect(gate.started).toEqual([2]);
    expect(t.settled).toBe(0);
    expect(t.Commit()).toEqual({});

    gate.Open();
    await WaitFor(() => expect(t.settled).toBe(1));
    // Settling wrote the output; what reads it runs with the owner's next run
    expect(t.tree.ReadPath("$projection_double")).toBe(4);
    expect(t.tree.ReadPath("$projection_text")).toBe("waiting");
    expect(t.Commit()).toEqual({ $projection_double: 4, $projection_text: "double 4" });
    expect(gate.started).toEqual([2]);
  });

  it("cancels a job when its reads change, and never writes its result", async () => {
    const gate = Gate();
    const t = Tree({ "/": { projections: { copy: { reads: ["value"], projection: gate.Job } } } });

    t.tree.WritePath("value", "first");
    t.Commit();
    await Wait();
    t.tree.WritePath("value", "second");
    t.Commit();
    // A thread's callback runs as it is made: both jobs started, and the first was cancelled
    expect(gate.started).toEqual(["first", "second"]);

    gate.Open();
    await WaitFor(() => expect(t.settled).toBe(1));
    expect(gate.ended).toEqual(["second"]);
    expect(t.Commit()).toEqual({ $projection_copy: "second" });
    await Wait();
    expect(t.settled).toBe(1);
  });

  it("doesn't start a job again for the same values", async () => {
    const gate = Gate();
    const t = Tree({ "/": { projections: { copy: { reads: ["value"], projection: gate.Job } } } });

    t.tree.WritePath("value", "a");
    t.Commit();
    t.tree.WritePath("other", 1);
    t.Commit();
    t.tree.WritePath("value", "a");
    t.Commit();

    expect(gate.started).toEqual(["a"]);
    gate.Open();
    await WaitFor(() => expect(t.settled).toBe(1));
    expect(gate.started).toEqual(["a"]);
  });

  it("keeps the output when a job ends with an error, and settles", async () => {
    const gate = Gate(value => {
      if (value === "bad")
        throw new Error("bad value");

      return value;
    });
    const t = Tree({ "/": { projections: { copy: { reads: ["value"], projection: gate.Job } } } });
    gate.Open();

    t.tree.WritePath("value", "good");
    t.Commit();
    await WaitFor(() => expect(t.settled).toBe(1));
    expect(t.Commit()).toEqual({ $projection_copy: "good" });

    t.tree.WritePath("value", "bad");
    t.Commit();
    await WaitFor(() => expect(t.settled).toBe(2));
    expect(t.Commit()).toEqual({});
    expect(t.tree.ReadPath("$projection_copy")).toBe("good");

    // The next change runs it again
    t.tree.WritePath("value", "better");
    t.Commit();
    await WaitFor(() => expect(t.settled).toBe(3));
    expect(t.Commit()).toEqual({ $projection_copy: "better" });
  });

  it("writes nothing when a job ends with the output it had", async () => {
    const gate = Gate(value => ({ parity: value % 2 }));
    let reads = 0;
    const t = Tree({ "/": { projections: {
      parity: { reads: ["value"], projection: gate.Job },
      reader: { reads: ["$projection_parity"], projection: (parity: any) => (reads++, parity?.parity) },
    } } });
    gate.Open();

    t.tree.WritePath("value", 1);
    t.Commit();
    await WaitFor(() => expect(t.settled).toBe(1));
    t.Commit();
    const first = t.tree.ReadPath("$projection_parity");
    // Once with nothing, once with the first result
    expect(reads).toBe(2);

    t.tree.WritePath("value", 3);
    t.Commit();
    await WaitFor(() => expect(t.settled).toBe(2));
    expect(t.Commit()).toEqual({});
    expect(t.tree.ReadPath("$projection_parity")).toBe(first);
    expect(reads).toBe(2);
  });

  it("runs a job in a route, and the root projection that reads it after it", async () => {
    const gate = Gate(name => name.toUpperCase());
    const t = Tree({
      "/": { projections: { shout: { reads: ["/ids/$projection_upper"], projection: (upper: string | undefined) => upper ? `${upper}!` : "..." } } },
      "/ids/": { projections: { upper: { reads: ["/name"], projection: gate.Job } } },
    });
    gate.Open();

    t.tree.WritePath("/ids/open", true);
    t.tree.WritePath("name", "ada");
    expect(t.Commit()).toEqual({ name: "ada", $projection_shout: "..." });
    await WaitFor(() => expect(t.settled).toBe(1));
    // The route's output isn't posted; the root projection's is
    expect(t.Commit()).toEqual({ $projection_shout: "ADA!" });
  });

  it("takes a value on one run and a thread on the next", async () => {
    const gate = Gate(items => items.length);
    const t = Tree({ "/": { projections: {
      count: { reads: ["items"], projection: (items: any[]) => items.length < 3 ? items.length : gate.Job(items) },
    } } });
    gate.Open();

    t.tree.WritePath("items", [1, 2]);
    expect(t.Commit()).toMatchObject({ $projection_count: 2 });
    expect(t.settled).toBe(0);

    t.tree.WritePath("items", [1, 2, 3]);
    t.Commit();
    expect(t.tree.ReadPath("$projection_count")).toBe(2);
    await WaitFor(() => expect(t.settled).toBe(1));
    expect(t.Commit()).toEqual({ $projection_count: 3 });

    // A value again, while nothing runs; and a value cancels a job that does
    gate.Close();
    t.tree.WritePath("items", [1, 2, 3, 4]);
    t.Commit();
    t.tree.WritePath("items", [1]);
    expect(t.Commit()).toMatchObject({ $projection_count: 1 });
    gate.Open();
    await Wait();
    expect(t.settled).toBe(1);
    expect(t.tree.ReadPath("$projection_count")).toBe(1);
  });

  it("cancels a route's jobs when the route is deleted", async () => {
    const gate = Gate();
    const t = Tree({ "/channel/{id}": { projections: { copy: { reads: ["value"], projection: gate.Job } } } });

    t.tree.WritePath("/channel/1/value", "a");
    t.Commit();
    await Wait();
    expect(gate.started).toEqual(["a"]);

    t.tree.DeleteRoute("/channel/1/");
    gate.Open();
    await Wait();
    expect(gate.ended).toEqual([]);
    expect(t.settled).toBe(0);
    expect(t.tree.ReadPath("/channel/1/$projection_copy")).toBeUndefined();
  });

  it("cancels a job when a read goes missing, and starts it again when the same value is back", async () => {
    const gate = Gate();
    // A read is missing when its parent is: `holder`, here
    const t = Tree({ "/": { projections: { copy: { reads: ["holder.value"], projection: gate.Job } } } });

    t.tree.WritePath("holder", { value: 5 });
    t.Commit();
    await Wait();
    t.tree.DeleteRoot("holder");
    t.Commit();
    gate.Open();
    await Wait();
    expect(gate.ended).toEqual([]);
    expect(t.settled).toBe(0);

    t.tree.WritePath("holder", { value: 5 });
    t.Commit();
    await WaitFor(() => expect(t.settled).toBe(1));
    expect(gate.started).toEqual([5, 5]);
    expect(t.tree.ReadPath("$projection_copy")).toBe(5);
  });

  it("sees a read written while the job ran, on the run after it settles", async () => {
    const gate = Gate();
    const t = Tree({ "/": { projections: { copy: { reads: ["value"], projection: gate.Job } } } });

    t.tree.WritePath("value", "first");
    t.Commit();
    await Wait();
    // Written, with no run of the projections before the job ends
    t.tree.WritePath("value", "second");
    gate.Open();
    await WaitFor(() => expect(t.settled).toBe(1));
    expect(t.tree.ReadPath("$projection_copy")).toBe("first");

    t.Commit();
    await WaitFor(() => expect(t.settled).toBe(2));
    expect(gate.started).toEqual(["first", "second"]);
    expect(t.tree.ReadPath("$projection_copy")).toBe("second");
  });

  it("throws when a projection that reads its own output returns a thread", () => {
    const gate = Gate();
    const tree = new ObservableDiffTree({ routes: { "/": { projections: {
      self: { reads: ["value", "$projection_self"], projection: gate.Job },
    } } } });

    tree.WritePath("value", 1);
    expect(() => tree.RunProjections()).toThrow(/reads its own output/);
  });

  it("removes an OnSettled callback", async () => {
    const gate = Gate();
    const t = Tree({ "/": { projections: { copy: { reads: ["value"], projection: gate.Job } } } });
    let calls = 0;
    const stop = t.tree.OnSettled(() => { calls++; });
    gate.Open();

    t.tree.WritePath("value", 1);
    t.Commit();
    await WaitFor(() => expect(t.settled).toBe(1));
    expect(calls).toBe(1);

    stop();
    t.tree.WritePath("value", 2);
    t.Commit();
    await WaitFor(() => expect(t.settled).toBe(2));
    expect(calls).toBe(1);
  });

  it("reaches a StoreSync on a tree of its own, which runs the projections and commits", async () => {
    const gate = Gate(count => count * 2);
    const store = new StoreSync(new ObservableDiffTree({ routes: { "/": { projections: {
      double: { reads: ["count"], projection: gate.Job },
      text: { reads: ["$projection_double"], projection: (double: number) => `double ${double}` },
    } } } }));
    gate.Open();

    store.Write(4, "count");
    expect(store.Get("$projection_double")).toBeUndefined();
    await WaitFor(() => {
      expect(store.Get("$projection_double")).toBe(8);
      expect(store.Get("$projection_text")).toBe("double 8");
    });

    // Destroyed, the store no longer commits for the tree
    const tree = store.Tree;
    store.Destroy();
    tree.WritePath("count", 5);
    tree.RunProjections();
    tree.Commit();
    await Wait();
    expect(tree.ReadPath("$projection_double")).toBe(10);
    expect(tree.Committed("$projection_double")).toBe(8);
  });
});

describe("DiffTree statuses", () => {
  it("writes every root projection's status once in a tree without jobs, and never again", () => {
    const t = Tree({
      "/": { projections: {
        double: { reads: ["count"], projection: (count: number) => count * 2 },
        text: { reads: ["$projection_double"], projection: (double: number) => `double ${double}` },
      } },
      "/ids/": { projections: { inner: { reads: ["/count"], projection: (count: number) => count } } },
    });

    t.tree.WritePath("/ids/open", true);
    t.tree.WritePath("count", 1);
    t.Commit();
    // The root's projections only: a route isn't posted
    expect(t.statuses).toEqual({ double: "ready", text: "ready" });

    t.tree.WritePath("count", 2);
    expect(t.Commit()).toEqual({ count: 2, $projection_double: 4, $projection_text: "double 4" });
    expect(t.statuses).toEqual({});
  });

  it("is running from the commit that starts a job to the commit with its output, for what reads it too", async () => {
    const gate = Gate(count => count * 2);
    const t = Tree({ "/": { projections: {
      double: { reads: ["count"], projection: gate.Job },
      text: { reads: ["$projection_double"], projection: (double: number | undefined) => `double ${double}` },
      plain: { reads: ["count"], projection: (count: number) => count + 1 },
    } } });

    t.tree.WritePath("count", 2);
    expect(t.Commit()).toMatchObject({ $projection_plain: 3 });
    expect(t.statuses).toEqual({ double: "running", text: "running", plain: "ready" });

    gate.Open();
    await WaitFor(() => expect(t.settled).toBe(1));
    // The job's output and its own status are written together; what reads it is running until it has run
    expect(t.tree.ReadPath("$status_double")).toEqual({ state: "ready" });
    expect(t.tree.ReadPath("$status_text")).toEqual({ state: "running" });
    // A commit with no run of the projections first carries the job's output and status, and leaves the reader running
    expect(t.tree.Commit().map(record => record.path.join(".")).sort()).toEqual(["$projection_double", "$status_double.state"]);
    expect(t.Commit()).toEqual({ $projection_text: "double 4" });
    expect(t.statuses).toEqual({ text: "ready" });
  });

  it("changes for a projection that doesn't run again: the job ended with the output it had", async () => {
    const gate = Gate(value => ({ parity: value % 2 }));
    let reads = 0;
    const t = Tree({ "/": { projections: {
      parity: { reads: ["value"], projection: gate.Job },
      reader: { reads: ["$projection_parity"], projection: (parity: any) => (reads++, parity?.parity) },
    } } });
    gate.Open();
    t.tree.WritePath("value", 1);
    t.Commit();
    await WaitFor(() => expect(t.settled).toBe(1));
    t.Commit();
    expect(reads).toBe(2);

    t.tree.WritePath("value", 3);
    t.Commit();
    expect(t.statuses).toEqual({ parity: "running", reader: "running" });
    await WaitFor(() => expect(t.settled).toBe(2));
    expect(t.Commit()).toEqual({});
    expect(t.statuses).toEqual({ parity: "ready", reader: "ready" });
    expect(reads).toBe(2);
  });

  it("stays running down a chain of jobs until the last has ended", async () => {
    const first = Gate(value => `${value}a`);
    const second = Gate(value => `${value}b`);
    const t = Tree({ "/": { projections: {
      a: { reads: ["value"], projection: first.Job },
      b: { reads: ["$projection_a"], projection: (a: string | undefined) => a === undefined ? "" : second.Job(a) },
      c: { reads: ["$projection_b"], projection: (b: string) => `${b}c` },
    } } });

    t.tree.WritePath("value", "x");
    t.Commit();
    expect(t.statuses).toEqual({ a: "running", b: "running", c: "running" });

    first.Open();
    await WaitFor(() => expect(t.settled).toBe(1));
    // The first ended and the second starts in the same run: nothing below is ready in between
    t.Commit();
    expect(t.statuses).toEqual({ a: "ready" });
    expect(t.tree.Committed("$status_c")).toEqual({ state: "running" });

    second.Open();
    await WaitFor(() => expect(t.settled).toBe(2));
    expect(t.Commit()).toEqual({ $projection_b: "xab", $projection_c: "xabc" });
    expect(t.statuses).toEqual({ b: "ready", c: "ready" });
  });

  it("says why a job failed, for what reads it too, until the job runs again", async () => {
    const gate = Gate(value => {
      if (value === "bad")
        throw new Error("bad value");

      return value;
    });
    const t = Tree({ "/": { projections: {
      copy: { reads: ["value"], projection: gate.Job },
      reader: { reads: ["$projection_copy"], projection: (copy: string) => copy },
    } } });
    gate.Open();

    t.tree.WritePath("value", "bad");
    t.Commit();
    await WaitFor(() => expect(t.settled).toBe(1));
    t.Commit();
    expect(t.statuses).toEqual({ copy: "error: bad value", reader: "error: bad value" });

    t.tree.WritePath("value", "good");
    t.Commit();
    expect(t.statuses).toEqual({ copy: "running", reader: "running" });
    await WaitFor(() => expect(t.settled).toBe(2));
    t.Commit();
    expect(t.statuses).toEqual({ copy: "ready", reader: "ready" });
  });

  it("is running, not error, while one job upstream runs and another failed", async () => {
    const failing = Gate(() => { throw "no"; });
    const slow = Gate();
    const t = Tree({ "/": { projections: {
      failing: { reads: ["value"], projection: failing.Job },
      slow: { reads: ["value"], projection: slow.Job },
      both: { reads: ["$projection_failing", "$projection_slow"], projection: (a: any, b: any) => [a, b] },
    } } });
    failing.Open();

    t.tree.WritePath("value", 1);
    t.Commit();
    await WaitFor(() => expect(t.settled).toBe(1));
    t.Commit();
    expect(t.statuses).toEqual({ failing: "error: no" });
    expect(t.tree.Committed("$status_both")).toEqual({ state: "running" });

    slow.Open();
    await WaitFor(() => expect(t.settled).toBe(2));
    t.Commit();
    expect(t.statuses).toEqual({ slow: "ready", both: "error: no" });
  });

  it("follows a wildcard read's route instances as they come and go", async () => {
    const gate = Gate();
    const t = Tree({
      "/": { projections: { all: { reads: ["/channel/*/$projection_copy"], projection: (copies: object) => Object.keys(copies).length } } },
      "/channel/{id}": { projections: { copy: { reads: ["value"], projection: gate.Job } } },
    });

    t.Commit();
    expect(t.statuses).toEqual({ all: "ready" });

    t.tree.WritePath("/channel/1/value", "a");
    t.Commit();
    expect(t.statuses).toEqual({ all: "running" });
    gate.Open();
    await WaitFor(() => expect(t.settled).toBe(1));
    t.Commit();
    expect(t.statuses).toEqual({ all: "ready" });

    // A route instance made after the order was built, and deleted with its job running
    gate.Close();
    t.tree.WritePath("/channel/2/value", "b");
    t.Commit();
    expect(t.statuses).toEqual({ all: "running" });
    t.tree.DeleteRoute("/channel/2/");
    t.Commit();
    expect(t.statuses).toEqual({ all: "ready" });
  });

  it("is read-only, and left out of a keyed projection of the root's own state", () => {
    const t = Tree({ "/": { projections: {
      double: { reads: ["count"], projection: (count: number) => count * 2 },
      own: { projection: (entry: unknown, key: string) => key },
    } } });

    t.tree.WritePath("count", 1);
    t.Commit();
    t.Commit();
    expect(t.tree.ReadPath("$projection_own")).toEqual({ count: "count" });
    expect(() => t.tree.WritePath("$status_double", { state: "running" })).toThrow(/read-only/);
    expect(() => t.tree.DeleteRoot("$status_double")).toThrow(/read-only/);
  });

  it("reaches a store as any root", async () => {
    const gate = Gate(count => count * 2);
    const store = new StoreSync(new ObservableDiffTree({ routes: { "/": { projections: {
      double: { reads: ["count"], projection: gate.Job },
    } } } }));

    store.Write(4, "count");
    expect(store.Get<IProjectionStatus>("$status_double")).toEqual({ state: "running" });
    gate.Open();
    await WaitFor(() => expect(store.Get<IProjectionStatus>("$status_double")).toEqual({ state: "ready" }));
    expect(store.Get("$projection_double")).toBe(8);
  });
});
