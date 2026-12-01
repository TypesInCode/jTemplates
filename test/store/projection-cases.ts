import { describe, it, expect, afterEach } from "vitest";
import type { IProjectionDefinitions, IRouteDefinitions } from "../../src/Store/Diff";
import { IThreadControls, ThreadDefinition } from "../../src/Utils/thread";
import { WaitFor } from "./worker-shim";

// Store wiring for DiffTree projections, shared by StoreSync (projection-test.ts) and
// StoreAsync (projection-test-async.ts). Every store call is awaited, so the same cases run
// against both. A projection's result is just another root, reached the same way any other
// write's diff reaches the store: through UpdateRootMap, keyed by $projection_<key>.

/** The part of the store API the cases use; StoreSync and StoreAsync both fit. */
export interface ProjectionStore {
  Write(data: unknown, key?: string): unknown;
  Push(key: string, ...data: unknown[]): unknown;
  Get<O>(id: string): O | undefined;
  Destroy?(): void;
}

export const KeyFunc = (val: any) => val?._id;

export const projections: IProjectionDefinitions = {
  total: {
    reads: ["items"],
    projection: (items: any[]) => items.length,
  },
  doubled: {
    reads: [`$projection_total`],
    projection: (total: number) => total * 2,
  },
  // A job: its output is written when its thread ends
  ids: {
    reads: ["items"],
    projection: (items: any[]) => new ThreadDefinition(items, (items: any[], { schedule, resolve }: IThreadControls<string[]>) => {
      const ids: string[] = [];
      for (const item of items)
        schedule(() => { ids.push(item._id); });

      schedule(() => resolve(ids));
    }),
  },
  idCount: {
    reads: [`$projection_ids`],
    // Called before the job's first result, with nothing
    projection: (ids: string[] | undefined) => ids?.length ?? 0,
  },
};

/** The projections as the root route's definitions */
export const routes: IRouteDefinitions = { "/": { projections } };

export function projectionCases(name: string, create: () => ProjectionStore) {
  describe(`${name} projections`, () => {
    const stores: ProjectionStore[] = [];
    afterEach(() => {
      stores.splice(0).forEach((s) => s.Destroy?.());
    });

    function newStore() {
      const store = create();
      stores.push(store);
      return store;
    }

    it("makes a projection's result readable through Get, at its reserved key", async () => {
      const store = newStore();
      await store.Write([{ _id: "a" }, { _id: "b" }], "items");

      expect(await store.Get("$projection_total")).toBe(2);
    });

    it("updates a projection's result as a normal write's diff flows into the store", async () => {
      const store = newStore();
      await store.Write([{ _id: "a" }], "items");
      expect(await store.Get("$projection_total")).toBe(1);

      await store.Push("items", { _id: "b" });
      expect(await store.Get("$projection_total")).toBe(2);
    });

    it("resolves a chained projection through the store, in dependency order", async () => {
      const store = newStore();
      await store.Write([{ _id: "a" }, { _id: "b" }], "items");

      expect(await store.Get("$projection_doubled")).toBe(4);
    });

    it("delivers a job's output, and what reads it, when its thread ends", async () => {
      const store = newStore();
      await store.Write([{ _id: "a" }, { _id: "b" }], "items");
      await WaitFor(() => {
        expect(store.Get("$projection_ids")).toEqual(["a", "b"]);
        expect(store.Get("$projection_idCount")).toBe(2);
      });

      await store.Push("items", { _id: "c" });
      await WaitFor(() => {
        expect(store.Get("$projection_ids")).toEqual(["a", "b", "c"]);
        expect(store.Get("$projection_idCount")).toBe(3);
      });
    });
  });
}
