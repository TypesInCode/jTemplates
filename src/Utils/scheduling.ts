const IMMEDIATE_OVERRIDE = typeof process !== "undefined" ?
  process.env.SYNC_SCHEDULING === 'true' :
  false;

// The global scope: a window's or a worker's. A worker has no `window`, and no
// requestAnimationFrame or requestIdleCallback on every platform: those are undefined there.
const scope = globalThis as unknown as Window;

export const _requestAnimationFrame: typeof window.requestAnimationFrame = IMMEDIATE_OVERRIDE ?
  function immediateRequestAnimationFrame(callback: FrameRequestCallback) {
    callback(0);
    return 0;
  } : scope.requestAnimationFrame;

export const _setTimeout: typeof window.setTimeout = IMMEDIATE_OVERRIDE ?
  function immediateSetTimeout(handler: TimerHandler, timeout?: number, ...args: any[]) {
    if (typeof handler === "function")
      handler(...args);

    return 0;
  } as typeof window.setTimeout : scope.setTimeout as typeof window.setTimeout;

export const _queueMicrotask: typeof window.queueMicrotask = IMMEDIATE_OVERRIDE ?
  function immediateQueueMicrotask(callback: VoidFunction) {
    callback();
  } : scope.queueMicrotask;

export const _requestIdleCallback: typeof window.requestIdleCallback = IMMEDIATE_OVERRIDE ?
  function immediateRequestIdleCallback(callback: IdleRequestCallback, options?: IdleRequestOptions) {
    callback({ didTimeout: false, timeRemaining: () => 0 });
    return 0;
  } as typeof window.requestIdleCallback : scope.requestIdleCallback ?? (scope.setTimeout as unknown as typeof window.requestIdleCallback);
