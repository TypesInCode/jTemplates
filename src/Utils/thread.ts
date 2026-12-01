import { IList, INode, List } from "./list";
import { _queueMicrotask, _setTimeout } from "./scheduling";

/**
 * A threading utility for managing asynchronous and synchronous callbacks
 * in an efficient manner, similar to how requestIdleCallback works but with
 * more control over execution timing.
 *
 * Only the following functions result in actual thread processing:
 * - Synch() - executes callbacks synchronously or asynchronously based on context
 * - Thread() - schedules callbacks that may run synchronously or asynchronously
 * - ThreadAsync() - creates async operations that return promises
 *
 * Schedule() and After() are scheduling functions that add work to the queue,
 * but don't trigger processing themselves. They only take effect when called
 * within a callback passed to one of the three processing functions above.
 *
 * Example usage:
 * ```typescript
 * import { Schedule, Thread, ThreadAsync } from './thread';
 *
 * // Run a callback in the next tick
 * Thread(() => {
 *   console.log('This runs in thread context');
 *   // Schedule work to be done after this callback
 *   Schedule(() => {
 *     console.log('This runs asynchronously after the thread callback');
 *   });
 * });
 *
 * // Create an async operation that returns a promise
 * ThreadAsync(async () => {
 *   const result = await someAsyncOperation();
 *   console.log('Result:', result);
 * }).then(completed => {
 *   console.log('Async operation completed:', completed);
 * });
 *
 * // Create a callback wrapper
 * const wrappedCallback = Callback((data: string) => {
 *   console.log('Received data:', data);
 * });
 *
 * // Schedule the wrapped callback (this will be processed by Thread)
 * Thread(() => {
 *   wrappedCallback('Hello World');
 * });
 * ```
 */

/**
 * Type definition for thread callback functions
 */
type ThreadCallback = { (async: boolean): void };

interface IThreadContext {
  /**
   * Indicates whether the current thread is asynchronous
   */
  async: boolean;

  /**
   * The node that represents the end of work in the current context
   */
  workEndNode: INode<ThreadCallback>;

  /**
   * The list of callbacks to be executed in this context
   */
  workList: IList<ThreadCallback>;
}

// Constants
/**
 * The maximum time allowed for work execution in milliseconds
 */
const workTimeMs = typeof window === "undefined" ? 50 : 16;

/**
 * Queue of thread contexts that need processing
 */
const contextQueue: IList<IThreadContext> = List.Create();

// State variables
let threadContext: IThreadContext = null;
let timeoutRunning = false;

/**
 * Calculates the remaining time until the deadline
 * @param this - The deadline object
 * @returns The remaining time in milliseconds
 */
function timeRemaining(this: { end: number }) {
  return this.end - Date.now();
}

/**
 * Creates a deadline object for time management
 * @returns An IdleDeadline object with timeRemaining function
 */
function createDeadline() {
  return {
    end: Date.now() + workTimeMs,
    timeRemaining,
  } as unknown as IdleDeadline;
}

/**
 * Processes the queue of thread contexts, executing callbacks within the time limit
 * @param deadline - The deadline for execution
 */
function ProcessQueue(deadline: IdleDeadline = createDeadline()) {
  let ctx: IThreadContext;
  while (deadline.timeRemaining() > 0 && (ctx = List.Pop(contextQueue)))
    DoWork(ctx, deadline);

  if (contextQueue.size > 0) _setTimeout(ProcessQueue);
  else timeoutRunning = false;
}

/**
 * Schedules work for a thread context to be processed
 * @param ctx - The thread context to schedule
 */
function ScheduleWork(ctx: IThreadContext) {
  List.Add(contextQueue, ctx);

  if (timeoutRunning) return;

  timeoutRunning = true;
  _queueMicrotask(ProcessQueue);
}

/**
 * Invokes a callback in the specified thread context
 * @param ctx - The thread context
 * @param callback - The callback to invoke
 */
function Invoke(ctx: IThreadContext, callback: ThreadCallback) {
  const parent = ctx.workEndNode;
  ctx.workEndNode = ctx.workList.head;
  callback(true);
  ctx.workEndNode = parent;
}

/**
 * Executes work for a specific thread context within a deadline
 * @param ctx - The thread context to execute work for
 * @param deadline - The deadline for execution (default: createDeadline())
 */
function DoWork(ctx: IThreadContext, deadline = createDeadline()) {
  const parentContext = threadContext;
  threadContext = ctx;

  const async = ctx.async;
  let callback: ThreadCallback;
  while (
    async === ctx.async &&
    deadline.timeRemaining() > 0 &&
    (callback = List.Pop(ctx.workList))
  )
    Invoke(ctx, callback);

  if (ctx.workList.size > 0) ScheduleWork(ctx);

  threadContext = parentContext;
}

/**
 * Creates a new thread context
 * @returns A new IThreadContext object
 */
function CreateContext(): IThreadContext {
  return {
    async: false,
    workEndNode: null,
    workList: List.Create(),
  };
}

/**
 * Schedules a callback to be executed in the appropriate context
 * @param callback - The callback function to schedule
 * @param before - Whether to add the callback before existing ones
 * @param async - Whether this is an asynchronous operation
 */
function ScheduleCallback(
  callback: ThreadCallback,
  before: boolean,
  async: boolean,
) {
  threadContext = threadContext || CreateContext();
  threadContext.async = threadContext.async || async;

  if (before)
    List.AddBefore(threadContext.workList, threadContext.workEndNode, callback);
  else if (threadContext.workEndNode)
    List.AddAfter(threadContext.workList, threadContext.workEndNode, callback);
  else threadContext.workEndNode = List.Add(threadContext.workList, callback);
}

/**
 * Executes a callback synchronously without using threading
 * @param callback - The callback to execute
 */
function SynchWithoutThread(callback: ThreadCallback) {
  callback(false);
  if (threadContext)
    if (threadContext.async) ScheduleWork(threadContext);
    else DoWork(threadContext);

  threadContext = null;
}

/**
 * Schedules a callback to run asynchronously
 * @param callback - The callback function to schedule
 */
export function Schedule(callback: ThreadCallback) {
  ScheduleCallback(callback, true, true);
}

/**
 * Schedules a callback to run after existing callbacks in the same context
 * @param callback - The callback function to schedule
 */
export function After(callback: ThreadCallback) {
  ScheduleCallback(callback, false, false);
}

/**
 * Creates a wrapper function that schedules callbacks to run asynchronously
 * @param callback - The original callback function
 * @returns A wrapped function that schedules execution
 */
export function Callback<A = void, B = void, C = void, D = void>(
  callback: (a: A, b: B, c: C, d: D) => void,
) {
  return function (a?: A, b?: B, c?: C, d?: D) {
    Schedule(function () {
      callback(a, b, c, d);
    });
  };
}

/**
 * Flag to track if we're currently in a synchronous callback
 */
var inSynchCallback = false;

/**
 * Executes a callback synchronously or asynchronously based on context
 * @param callback - The callback function to execute
 */
export function Synch(callback: ThreadCallback) {
  if (threadContext || inSynchCallback) callback(false);
  else {
    inSynchCallback = true;
    SynchWithoutThread(callback);
    inSynchCallback = false;
  }
}

/**
 * Schedules a callback that can run either synchronously or asynchronously
 * @param callback - The callback function to schedule
 */
export function Thread(callback: ThreadCallback) {
  if (threadContext) ScheduleCallback(callback, true, false);
  else Synch(callback);
}

/**
 * Creates an asynchronous thread operation that returns a promise
 * @param callback - The callback function to execute
 * @returns A promise that resolves when the callback completes
 */
export function ThreadAsync(callback: ThreadCallback) {
  return new Promise<boolean>((resolve) =>
    Thread(function (async) {
      callback(async);
      Thread(resolve);
    })
  );
}

/** What a `ThreadDefinition`'s callback is given, after its data, to run the thread with */
export interface IThreadControls<T> {
  /**
   * Adds work to the thread: `Schedule`, with the work skipped once the thread has ended. Call it
   * only from the thread's own code (the callback given to the constructor, and the work it
   * schedules), where it adds before the work the thread has left, in the order scheduled, so
   * work that schedules work runs depth first. The slice's time is checked between callbacks, so
   * each should take well under a slice.
   */
  schedule(callback: () => void): void;
  /**
   * Ends the thread with its result, at once: the work it has left is skipped. To end after the
   * work, schedule the call after it. A thread whose work runs out without it ends with
   * undefined.
   */
  resolve(value: T): void;
  /** Ends the thread with an error: the work it has left is skipped */
  error(reason: unknown): void;
}

/** How a thread ended: with `resolve`, with `Cancel`, or with `error` */
export type ThreadStatus = "RESULT" | "CANCELLED" | "ERROR";

/**
 * Called once when a thread ends, with its result (`RESULT`), its error (`ERROR`) or
 * undefined (`CANCELLED`)
 */
export type ThreadEndCallback = (data: any, status: ThreadStatus) => void;

/** A `ThreadDefinition`'s callback: the thread's data, then its controls */
export type ThreadWork<T, D extends unknown[]> = (...args: [...data: D, controls: IThreadControls<T>]) => void;

/**
 * Work run in slices: other tasks run between them, and other threads take turns with it.
 * Exported to apps as `Thread` (the `Utils` barrel).
 *
 * - **It attaches to the thread it is made in**, as `Thread` does. Made outside any thread, its
 *   callback runs in the constructor, with the data and the thread's controls, and the work it
 *   cuts off with `schedule` runs in slices of a context of its own, the first in a microtask;
 *   with nothing scheduled, it has ended when the constructor returns. Made inside a thread's
 *   work, its callback is that thread's next work, and what it schedules runs before the work
 *   that thread has left: threads nest.
 * - **It ends once**, and its `OnEnd` callbacks are called: with `resolve`'s value (`RESULT`),
 *   with `error` (`ERROR`) or with `Cancel` (`CANCELLED`), each skipping the work it has left;
 *   or, when its work runs out first, with undefined (`RESULT`). Anything after that does
 *   nothing. Ending a thread doesn't end the threads made inside it.
 * - **A callback that throws** ends the thread as `error(thrown)` does, so the scheduler, and
 *   the other threads, still run.
 *
 * Under `SYNC_SCHEDULING` the scheduled work runs inside the constructor too, so a thread made
 * outside any other has ended when it returns.
 *
 * @example
 * const thread = new ThreadDefinition(rows, (rows: Row[], { schedule, resolve }: IThreadControls<number[]>) => {
 *   const costs: number[] = [];
 *   for (const row of rows)
 *     schedule(() => { costs.push(Cost(row)); });
 *
 *   schedule(() => resolve(costs));   // the result, once the work above has run
 * });
 * thread.OnEnd((data, status) => status === "RESULT" && Show(data));
 */
export class ThreadDefinition<T = unknown, D extends unknown[] = []> {
  private status: ThreadStatus | undefined;
  private data: unknown;
  private callbacks: ThreadEndCallback[] = [];

  /**
   * @param args The data, then the callback (`ThreadWork`), which is called with the data and
   *   the thread's controls.
   */
  constructor(...args: [...data: D, callback: ThreadWork<T, D>]) {
    const callback = args[args.length - 1] as ThreadWork<T, D>;
    const data = args.slice(0, -1) as D;

    const controls: IThreadControls<T> = {
      schedule: (work: () => void) => Schedule(() => this.Run(work)),
      resolve: (value) => this.End(value, "RESULT"),
      error: (reason) => this.End(reason, "ERROR"),
    };

    Thread(() => {
      this.Run(() => callback(...data, controls));
      // After the work scheduled above: a thread that didn't end itself ends with undefined
      Thread(() => this.End(undefined, "RESULT"));
    });
  }

  /**
   * Runs a piece of the thread's work, unless it has ended. A throw ends the thread as an error
   * here: one that left `DoWork` would leave the scheduler with this context current and its
   * queue marked as running, and nothing scheduled after it would run.
   */
  private Run(work: () => void) {
    if (this.status !== undefined)
      return;

    try {
      work();
    }
    catch (err) {
      this.End(err, "ERROR");
    }
  }

  /**
   * Calls back when the thread ends, in the slice and the thread context it ends in. On a thread
   * that has already ended, it is called at once, before this returns.
   */
  OnEnd(callback: ThreadEndCallback) {
    if (this.status === undefined)
      this.callbacks.push(callback);
    else
      callback(this.data, this.status);
  }

  /** Ends the thread from outside: the work it has left is skipped, and it ends as `CANCELLED` */
  Cancel() {
    this.End(undefined, "CANCELLED");
  }

  private End(data: unknown, status: ThreadStatus) {
    if (this.status !== undefined)
      return;

    this.status = status;
    this.data = data;

    const callbacks = this.callbacks;
    this.callbacks = [];

    for (let x = 0; x < callbacks.length; x++)
      callbacks[x](data, status);
  }
}
