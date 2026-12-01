# Proposal: projections that run as jobs, and a status for every root projection

Status: phases 1 to 3 are built, not released (2026-11-30); phase 4 is built in builder-app against a copy of this build, to check the approach before a release.

- Phase 1: `Utils/scheduling.ts` reads the global scope, and `ThreadDefinition` is in `Utils/thread.ts`, exported from the `Utils` barrel as `Thread` (`test/utils/threadDefinition-test*.ts`, `thread-worker-test-async.ts`). A slice is 50 ms where there is no `window`, 16 ms where there is.
- Phase 2: a projection that returns a thread is a job (`Projections.Run`, `Start`, `Settle`, `CancelJobs`), `ObservableDiffTree.OnSettled`, and the commit on it by `HostPublisher` and by a `StoreSync` on a tree of its own (`test/diffTree/diffTree-jobs-test*.ts`, `test/store/projection-cases.ts`).
- Phase 3: `$status_<key>` for every root projection (`IProjectionStatus`, `STATUS_PREFIX`; `Projections.WriteStatuses`, `StatusOf`), read-only like a projection output (`test/diffTree/diffTree-jobs-test*.ts`, "statuses"). Three existing tests that list a first commit's keys now list the status keys too.
- Phase 4: builder-app's trace worker builds the run's flow and a what-if's states as jobs (its `worker-tree.ts`, `trace/trace-tree.ts`); what was built and measured is under "builder-app" below. Left: a trace in the browser, of the time from the run's index to Author's post.

Written from a measurement in builder-app (below).

## Summary

A projection is a plain function of what it reads: `RunProjections()` calls it, writes its output, and the next `Commit()` delivers it. One that takes seconds holds up every projection after it in the same run, and the commit behind them.

This proposal adds three things:

- **A `Thread` object** (`ThreadDefinition` in `Utils/thread.ts`, exported from the barrel as `Thread`): work in a thread context of its own, run in slices by the framework's scheduler, with a callback for how it ended and a `Cancel()`.
- **A projection can return a `Thread`.** That run of it is a job: `RunProjections()` moves on, the work runs in slices so messages are handled between them, and the output is written when the thread ends with a result. A commit delivers it then. A job whose reads change while it runs is cancelled, and the projection is called again.
- **Every root projection has a status**, at `$status_<key>` beside its `$projection_<key>`: `ready`, `running` or `error`. A projection is `running` while any projection it depends on has a job running, itself included. The tree keeps it; a view reads it to say that it is rebuilding.

```ts
const tree = new ObservableDiffTree({
  routes: {
    "/": {
      projections: {
        // Seconds of work: runs in slices, and is cancelled when `run` changes under it
        flow: {
          reads: ["run"],
          projection: run => new Thread(run, (run, { schedule, resolve, error }) => {
            const graph = NewGraph();
            for (const part of PartsOf(run))
              schedule(() => {
                try { AddPart(graph, part); }
                catch (err) { error(err); }   // ends the thread, and drops the work left
              });

            resolve(graph);                   // the result, once the work above has run
          }),
        },
        // Synchronous, and downstream of the job: `running` while `flow` is
        tree: { reads: ["$projection_flow"], projection: flow => OwnerTree(flow) },
        // Synchronous, with no job upstream: always `ready`
        summary: { reads: ["run"], projection: run => Summarise(run) },
      },
    },
  },
});

// A store reads the status as any root
store.Get<IProjectionStatus>("$status_tree");   // { state: "running" }
```

A tree whose projections never return a thread behaves as it does today. Its statuses are written once, as `ready`, and never change, so no later commit carries them.

## Motivation

builder-app's trace worker holds one tree whose projections build, in order, the run's index, its field flow, the owner tree over the flow, and the views posted to the main thread, Author's tree among them. A trace of one edit in the Author view (Chromium, the UE-01 rule set):

- the flow projection took **5.3 s**, 4.6 s of it building a graph of 928,658 nodes and 1,188,739 edges; reproduced in Node at 4.6–5.3 s, plus 0.8 s classifying it;
- the owner tree over it took 0.4 s;
- Author's tree took **4 ms**, and was posted after both, because all three run in one `RunProjections()` and reach the main thread in one commit.

The Author view reads neither the flow nor the owner tree. The graph has almost no repeated work in it (about 1,500 duplicate edges in 1.19 million), and tuning the build gave about 10%. The cost is the size of the result.

What a job changes: Author's tree is posted as soon as its own projection has run, the flow builds in slices behind it, and an edit that arrives while it builds cancels it instead of waiting for a result nobody will see. What a job doesn't change is the work: the worker still builds the graph. Not building what nothing reads is a separate question (open question 1).

The status comes from the same place. builder-app posts two statuses of its own today, by hand: whether the run's flow is built, and whether a what-if is still building. Each is a projection reading the ids of what it waits for. With jobs, every tree would need the same, so the tree keeps it.

## Design

### The thread scheduler runs in a worker

`Utils/thread.ts` keeps a queue of contexts, each a list of callbacks. `ProcessQueue` runs callbacks until a slice's time has passed (16 ms on the main thread, 50 ms where there is no `window`), then continues in a timer, so other tasks run between slices. Contexts take turns: one that still has work goes to the back of the queue.

It can't be loaded in a worker today. `Utils/scheduling.ts` reads `window.requestAnimationFrame`, `window.setTimeout` and `window.queueMicrotask` when the module is evaluated, and a worker has no `window`. The change:

- `scheduling.ts` reads `setTimeout` and `queueMicrotask` from `globalThis`, and `requestAnimationFrame` and `requestIdleCallback` only where they exist.

`SYNC_SCHEDULING` stays as it is: timers and microtasks run at once, so under it a thread has run to its end by the time its constructor returns. The one exception is a thread made inside another thread's work: the scheduler is already running, so it runs after the callback that made it, and has ended before the outer thread's constructor returns.

### `Thread`

```ts
export interface IThreadControls<T> {
  /** Adds work to this thread, as `Schedule` does inside it. The slice's time is checked between callbacks. */
  schedule(callback: () => void): void;
  /**
   * Gives the thread's result: it ends with it once its work has run out. Work scheduled after
   * this still runs first. The first call's value is the result.
   */
  resolve(value: T): void;
  /** Ends the thread with an error: the work it has left is dropped */
  error(reason: unknown): void;
}

/** How a thread ended: with the value `resolve` was given, with `Cancel`, or with `error` */
export type ThreadStatus = "RESULT" | "CANCELLED" | "ERROR";

/** Called once when a thread ends, with its result (`RESULT`), its error (`ERROR`) or undefined (`CANCELLED`) */
export type ThreadEndCallback = (data: any, status: ThreadStatus) => void;

export class ThreadDefinition<T, D extends unknown[] = []> {
  /**
   * @param args The data, then the callback, which is called here with the data and the thread's
   *   controls, in a context of the thread's own, never the caller's.
   */
  constructor(...args: [...data: D, callback: (...args: [...data: D, controls: IThreadControls<T>]) => void]);

  /**
   * Calls back when the thread ends, in the slice it ends in. On a thread that has already
   * ended, it is called at once, before this returns.
   */
  OnEnd(callback: ThreadEndCallback): void;

  /** Ends the thread from outside: the work it has left is dropped, and it ends as `CANCELLED` */
  Cancel(): void;
}
```

- **Defined as `ThreadDefinition`, exported as `Thread`.** `Utils/thread.ts` already exports a function `Thread(callback)`, which `Node/vNode.ts` uses. The class has its own name in the file, and the `Utils` barrel exports it to apps as `Thread` (`export { ThreadDefinition as Thread } from "./thread"`). Code that can't import a barrel, a worker's among it, imports `ThreadDefinition` from `Utils/thread` by that name. The examples here use the barrel's.
- **A context of its own, made current for the callback.** `Schedule` and `After` add work to whichever context is current. The constructor makes a context, sets it as the current one, and runs the callback there through `Synch`, so what the callback schedules is the thread's work and not the caller's; then the caller's context is current again. A thread made inside another thread's callback has its own work, and ending either leaves the other.
- **The callback runs in the constructor; its work runs in slices.** With work scheduled, the first slice starts in a microtask. With none, the thread has ended when the constructor returns: with the value `resolve` was given, or as an error.
- **`schedule` is `Schedule`**, passed through. It is for the thread's own code: the callback given to the constructor and the work that schedules. There, work goes before the work the thread has left, in the order scheduled, so work that schedules work runs depth first (a section, then each of its items, then the next section). Called from anywhere else it adds to whichever thread is current, as `Schedule` does: that isn't supported.
- **`resolve` names the result; the thread ends when its work has run out.** A result that is one reference filled in by the work (a graph, a list) is given to `resolve` directly, in the callback, with no `schedule` around it. The thread ends with it in the slice its last work runs in. With nothing scheduled, that is straight after the callback: the scheduler falls through to the end with no slice between. Work scheduled after `resolve`, by the callback or by other work, still runs first, so work that schedules more work can't be cut off by it.
- **`error` and `Cancel` end it at once.** Each empties the context's work list and calls the `OnEnd` callbacks; `DoWork` stops when the list is empty, so a thread ended from inside one of its callbacks stops after that callback. An `error` after `resolve` was called ends it as `ERROR`.
- **It ends once.** A call after the thread has ended does nothing.
- **A callback, not a promise.** A promise's `then` runs a microtask after the thread ends, also under `SYNC_SCHEDULING`, so whoever started the thread couldn't take a finished one's result in place. `OnEnd` is called in the slice the thread ends in, and at once when it has already ended.
- **A throw from an `OnEnd` callback** called inside the thread's own slice is thrown again in a task of its own, so it is reported and the slice goes on.
- **`OnEnd` callbacks run outside the thread's context.** A thread that ends in its own slice is the current context then, and what a callback schedules (`Thread`, `Schedule`: a store applying the commit the callback made, say) would be added to the work of a thread that has ended, and dropped with it. Found in builder-app's tests, where a tree and the store on it share a thread.
- **Error handling is the definition's.** The callbacks catch what they need to and call `error`. One net under that: a callback that throws without catching ends its thread as `error(thrown)` does. `DoWork` has no `try` today, so the throw would otherwise leave `ProcessQueue` with the wrong current context and stop every other thread's slice.
- **A thread whose work runs out before `resolve` was called** ends as `ERROR`, with an error that says so. Left running, whatever waits for it would wait for good.

A long loop is the definition's to cut up: the deadline is checked between scheduled callbacks, so each should take well under a slice. One callback per item is right when an item is heavy; for a million light ones, one per batch.

### A projection that returns a thread

Nothing is declared. A projection (`IReadsProjectionDefinition`) is called as today, and what it returns decides the run:

- **Anything but a `Thread`:** its output, written as today.
- **A `Thread`:** a job. Its output stays as it was, and the projection has a job running until the thread ends.

In `Projections.Run`, a projection is skipped by the same tests as today (its sources unchanged, a read missing, the same values). When it would run:

1. **Its running job, if any, is cancelled.** Its reads changed, so that job's result is of values nothing holds.
2. **It is called**, and the values are recorded as the values it ran with, so the same values don't call it again.
3. **If it returned a thread**, the tree takes its end with `OnEnd`, and `Run` goes on to the next projection. The projections that read its output are skipped, as they are whenever a read is unchanged. Before its first result the output is an unwritten key, which reads as `undefined` as any does: a projection that reads it is called once with `undefined`, and has to allow for it.

A read going missing (its parent is gone) cancels the job too, and the same values coming back start it again.

A projection that reads its own output can't return a thread: `Run` throws. Its result would be a change to what it read, and telling that apart from a write made while the job ran needs more than the tree keeps.

When the thread ends, in the tree's `OnEnd` callback:

1. **`CANCELLED`**, or a thread that isn't the projection's current job: nothing happens.
2. **`RESULT`:** the result is written as a projection's is: `JsonMaintainUnchanged` against the last output, promoted by `keyFunc`, registered as its own snapshot. A result with no changes leaves the last one in place. The projection's sources aren't refreshed as they are after a synchronous write: a read written while the job ran, with no run since, is seen by the next run, which starts the job again.
3. **`ERROR`:** nothing is written. The output stays as it was, and the status says why.
4. The statuses are brought up to date (below).
5. The tree reports that it settled (`OnSettled`, below). It doesn't run projections or commit itself.

A thread that has ended by the time the projection returns it (one that scheduled nothing, or any thread under `SYNC_SCHEDULING`) calls back inside `OnEnd`, so inside `Run`: its result is written before `Run` reaches the projections that read it, which are later in the order. The settle isn't reported then, since the run in progress is the one that runs them. Under `SYNC_SCHEDULING` every thread ends that way, so a job behaves exactly as a synchronous projection does and the synchronous test suites need no waits. (The exception above, a thread made inside another thread's work, is a `RunProjections` called from a thread's callback: phase 2 has to cover it.)

The same projection can return a value on one run and a thread on another: a small input computed in place, a large one as a job.

Not in this proposal: a keyed projection (`IKeyedProjectionDefinition`) returning a thread per entry.

### Who commits

`Commit()` doesn't run projections, and a tree has no timers of its own; its owner decides when both happen. A job settling keeps to that:

```ts
/** Calls back after a job's thread ended and its output or error was recorded. @returns A function that removes the callback. */
ObservableDiffTree.OnSettled(callback: () => void): () => void;
```

- **`HostPublisher` runs projections and commits** on it, as it does after a batch. A hosted tree needs nothing from the app.
- **A `StoreSync` on a tree nothing hosts** (its own, or one it was given) does the same, until it is destroyed. Over a lease the hub hosts the tree, so the host does.
- **An owner that batches its commits** (builder-app's `WorkerTree` commits once per turn) routes it into the same batch.
- **A `jt-batch` is acknowledged as today**, after its own commit. A job the batch started settles later, in a commit of its own. A client that waits for a job's result waits for its key (`Once`), or reads its status.

### A status for every root projection

Each projection of the root route has a status at `$status_<key>`:

```ts
export interface IProjectionStatus {
  state: "ready" | "running" | "error";
  /** Why, when `state` is `error`: the message of what a job upstream ended with */
  error?: string;
}

export const STATUS_PREFIX = "$status_";
```

- **What it depends on is worked out with the order.** `OrderProjections` already finds, for each projection, the projections whose outputs its reads overlap, and now keeps them on it (`deps`). A status walks them, through as many as it takes, in any route. They are rebuilt when the order is, so a wildcard read picks up the projections of the route instances it matches. Which of them have a job is read on the walk, since any projection may return a thread on any run.
- **The state is a function of that set:** `running` if any projection in it has a job running; otherwise `error` if any one's last job ended as `ERROR`; otherwise `ready`. A projection with nothing upstream that returns threads is always `ready`.
- **It is computed, not flipped.** At the end of `Run`, and each time a job settles, each root projection's state is computed and written only when it differs from what is there. Nothing is computed unless a job or an error came or went since the last time, and nothing is walked while no projection has either, so a tree without jobs pays one flag test per run and `Commit()` sees no change.
- **It commits with what it describes.** `running` is written in the run that starts the job, so it goes out with that run's synchronous outputs. A job's output and its own status are written together when it settles. What reads it stays `running` until a run has followed, since it hasn't seen the result: a commit made between the settle and that run carries the job's output as `ready` and leaves its readers `running`. So a subscriber never has `ready` over a result that is behind what it reads.
- **A projection that doesn't rerun still changes state.** A synchronous projection downstream of a job isn't called when the job starts (nothing it reads changed yet), nor when the job ends with the result it had. Its status changes in both cases, which is why the tree keeps it and the projection can't.
- **Chained jobs.** If job B reads job A's output, B's projection and what reads it are `running` from when A starts. A settling and B starting happen in one `RunProjections`, before the commit, so nothing downstream is `ready` in between.
- **Only the root route's projections have a status key.** A route is never posted, so a status there would have no reader outside the tree; a job in a route counts toward the root projections that read it. builder-app's heavy projections are in a route (`/ids/`), and the views that read them are the root's.
- **One per projection.** A keyed projection, or one that promotes keyed values (`keyFunc`), has one status for all its keys.
- **A status key is written only by the tree**, as a projection output is: a write to `$status_<key>` throws.

The first commit after a run carries a status for each root projection, once. A status that changes is diffed inside it, as any object is: `running` to `ready` is one record at `$status_<key>.state`.

A keyed projection of the root's own state leaves the status keys out, as it does the projection outputs. A projection that reads the whole root sees them. A subscriber names them as it does any root: `$status_*`, or the ones it shows. A subscription to `$projection_*` doesn't receive them.

### Stale, with a flag

While a job runs, what read its last output keeps showing it, and its status says `running`. After an edit, a tree's subscribers hold outputs of two generations for a while: the synchronous ones of the new run, and the job's and its dependents' of the last. The status is what tells them apart.

The cost is that a job's last result is held until the next one is written. For a result held outside the tree, by an id the projection outputs (builder-app's side cache), the definition decides: it can release the last one before it makes its thread.

### Cancelling

- **Reads changed:** in `Run`, above.
- **`DeleteRoute`:** the jobs of the route's projections, and its child routes', are cancelled with the route's instances.
- **Starvation.** A job that takes longer than the time between changes to its reads never finishes. In builder-app the reads are the engine's runs, which take longer than the job; a tree whose reads change faster should debounce what the job reads, not the job.

## builder-app

Built in the trace worker's tree (`src/services/trace/trace-tree.ts`), on a copy of this build in its `node_modules`:

- **The builds take a scheduler.** `fieldFlow(doc, index, schedule)` and `traceablesOf(flow, schedule)` give their work to `schedule` in pieces, a section at a time and, in a section, an object or a batch of nodes at a time, and return the graph and the classification at once, to be filled as the work runs. `schedule` defaults to running each piece as it is given, so every other caller (tests, measurements) has them whole on return, as before. The first build of this was a generator and a helper that drove it; with `schedule` being `Schedule`, work that schedules work runs depth first, in the order the function does it at once, and neither was needed. A test builds the sample's flow both ways and compares the nodes, the edges, their order and the classes.
- **A projection makes the thread and passes its `schedule` on:** the flow's work, then the classification's, then a last piece that holds the result and resolves with its id, so a build that is cancelled holds nothing.
- **A build that throws ends its thread as `ERROR`.** Its output stays, and the status keys say what was thrown: the service reads `$status_status` and `$status_whatIf` for it, where the builds used to post an error output of their own.
- **`/ids/flow` returns a thread**, and its output says which run it is of. The owner tree reads the flow alone, and takes the run from it, so the tree, the filter and the pivot are never of two runs: they stay of the run before until the flow is built.
- **The what-if is two projections.** `/ids/whatIfRun` is synchronous: the what-if's index, once it is whole and of the run drawn. It is all Author's tree reads of a what-if. `/ids/whatIf` returns a thread: the after run's flow, the states over both, the diff. Without the split, Author's tree would wait for both flows under a what-if, which is the mode it opens in.
- **`WorkerTree` routes `OnSettled` into its commit**, once per turn.
- **The status view's `flow`** is `ready` once the flow is of the run drawn. The what-if's toolbar reads `$status_whatIf`: a what-if built again for other edits of the same run reads as building, while the last one stays drawn. `TraceService.rebuilding(view)` gives any view's.
- **Tests that list a tree's committed keys** list the status keys too (four of them).
- **The unit tests run the scheduler at once** (`SYNC_SCHEDULING`), where a job ends in the run that started it and everything is as it was. One file turns it off (`src/services/trace-jobs.test.ts`): Author's tree is committed with the flow's status `none` and the owner tree's lines `running`, and the flow and the lines `ready` come together in a later commit.

Measured in Node on the UE-01 facts (928,658 nodes), the flow and its classification three times each: at once 4.9–6.2 s; on a thread 5.2–5.8 s, in 466,229 pieces of work over about 100 turns of the event loop. The thread's constructor, which runs the callback, returns in 7–22 ms. The longest hold of the thread between two turns is 87–138 ms: all but about 22 of the pieces take under 5 ms, and those 22 fall at the same places each run and grow as the graph does, up to about 60 ms, which reads as its maps growing. So the longest hold is a 50 ms slice and one of those, and finer pieces wouldn't shorten it.

Not measured: the time from the run's index to Author's post in the browser, which the trace this started from had at about 5.7 s.

## Phases

1. **The scheduler.** `scheduling.ts` off `window`; the `Thread` class, with tests: the callback gets the data and the controls, and never runs in the caller's context; `schedule` keeps order; `resolve` ends it with its value once the work has run out, work scheduled after it included, and at once when nothing is scheduled; `error` and `Cancel` drop the work left, from inside and outside; `OnEnd` is called once; `OnEnd` on a thread that has ended calls back at once; a throw nobody caught ends it as `ERROR` and leaves other threads running; running out of work is an `ERROR`; all of it under `SYNC_SCHEDULING` too, where a thread has ended when its constructor returns. The barrel exports the class as `Thread`. A check that `vNode.ts`'s use of the scheduler is unchanged.
2. **Jobs.** A returned thread in `Run`, the cancel, the settle, `OnSettled`, `HostPublisher`'s commit, `DeleteRoute`. Tests in `test/store/projection-cases.ts`, for both suites: a job's output arrives in a later commit; dependents run after it; reads changing mid-job cancel it and the first result is never written; a job that ends as `ERROR` keeps its output; a job that ends unchanged writes nothing; a job in a route feeding a root projection; a projection that returns a value on one run and a thread on the next.
3. **Statuses.** The dependencies, the computation, the reserved prefix. Tests: no status diff in a tree without jobs after its first commit; `running` in the commit that starts a job; the output and `ready` in one commit; a dependent that never reran goes `running` then `ready`; chained jobs; an error and its clearing on the next run; wildcard reads over route instances added and removed.
4. **builder-app** (built; see above), measured on the trace above: the time from the run's index to Author's post (to do, in the browser), and the worker's time to the flow's result against today's 6 s (5.2–5.8 s in Node).

## Open questions

1. **A job nothing reads.** A job could start only while some root projection downstream of it has a subscriber (`SubscriberCount`), which is demand roots' idea on the tree's side ([store-demand-roots.md](store-demand-roots.md)). It needs the views' stores to subscribe on demand; builder-app's trace store names every view today. Without it, an app stops a job by giving it a read that says whether it is wanted.
2. **The slice length (settled).** 16 ms is a frame on the main thread. Where there is no `window` (a worker, Node) a slice is 50 ms: a nested timer waits 4 ms between slices, so that is about 93% of the time working against 80%. The cost is that a message, a cancelling one among them, waits up to a slice plus the callback that is running. To check in phase 4.
3. **Errors of synchronous projections.** A throw fails the run today, and every projection after it; builder-app wraps each one (`guarded`) to post what failed. The status could carry it instead, with the tree catching per projection. It changes what a throw does, so it is its own decision.
4. **Precedence of `running` over `error`.** With one upstream job running and another ended as `ERROR`, the status says `running`, and the error shows when the first settles. The alternative is a state for both.
5. **Progress.** A thread could report how far it is, as a number in the status. Nothing asks for it yet.
6. **Keyed jobs.** A thread per entry of a keyed projection, with a status per key, if a workload needs it.
