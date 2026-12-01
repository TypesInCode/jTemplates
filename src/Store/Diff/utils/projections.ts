import { JsonMaintainUnchanged, JsonType, SetOwnProperty } from "../../../Utils/json";
import { ThreadDefinition, ThreadStatus } from "../../../Utils/thread";
import { ISnapshotState, Snapshot } from "../../Tree/snapshot";
import { IKeyedState, IKeyFunc, IProjection, IProjectionStatus, IReadSource, IRoute, IRouteSource, IWildcardMatch, IWildcardSource } from "./diffTree.types";
import { IsWildcardPath, PROJECTION_PREFIX, PropertiesOverlap, RouteAndProperty, RouteMatches, SplitRouteAndPath, STATUS_PREFIX } from "./paths";
import { RouteInstances } from "./routes";
import { ExpandWildcardPath, KeyUnchanged, ReadPath, ReadSnapshot, Remove, RouteState, WritePath } from "./state";

function WalkChanges(start: any, change: any, callback: (change: any) => boolean) {
  if (start === change)
    return;

  const lastType = JsonType(start);
  const nextType = JsonType(change);

  switch (nextType) {
    case "array": {
      if (lastType === "array") {
        for (let x = 0; x < change.length; x++)
          WalkChanges(x < start.length ? start[x] : undefined, change[x], callback)
      }
      else
        for (let x = 0; x < change.length; x++)
          WalkChanges(undefined, change[x], callback);

      break;
    }
    case "object": {
      if (!callback(change)) {
        const keys = Object.keys(change);
        if (lastType === "object")
          for (let x = 0; x < keys.length; x++)
            WalkChanges(Object.hasOwn(start, keys[x]) ? start[keys[x]] : undefined, change[keys[x]], callback);
        else
          for (let x = 0; x < keys.length; x++)
            WalkChanges(undefined, change[keys[x]], callback);
      }
      break;
    }
  }
}

/** Runs the projections of a DiffTree's route instances against its state */
export class Projections {
  // Every projection of every route instance, dependencies first, as of `orderVersion`
  private order: IProjection[] | undefined;
  private orderVersion = -1;
  /**
   * Whether a status may have changed since they were last written: a job started, ended or was
   * cancelled, an error was kept or cleared, or the order was rebuilt
   */
  private statusDirty = true;
  /** The projections whose job ended since the last run (`IProjection.unread`) */
  private unread: IProjection[] = [];

  /**
   * @param settled Called after a job's thread ended outside a `Run`, once its output or error is
   *   recorded: the projections that read it haven't run yet
   */
  constructor(private snapshot: ISnapshotState, private rootState: object, private routes: RouteInstances, private settled: () => void = () => { }) { }

  /**
   * Runs every projection of every route instance, dependencies first. A projection is skipped
   * when no route it reads through changed since its last run, when a read's parent is missing,
   * or when every read value is the same as its last run. Outputs are written to
   * `$projection_<key>` in their route without a diff, and are their own snapshots, so they're
   * never changed in place. Instead, each part of an output with no changes from the last one
   * written is replaced by the last one's object (JsonMaintainUnchanged): unchanged parts keep
   * their identity, so the projections and readers using them are skipped and `Commit` passes
   * over them. An output with no changes at all isn't written.
   *
   * A projection that returns a thread started a job. Its output stays as it was, and the run
   * goes on; its result is written when the thread ends (`Settle`). A job running when its
   * projection would run again, or when one of its reads goes missing, is cancelled. A thread
   * that has ended by the time it's returned is taken as the output it resolved with.
   * @throws When projections depend on each other in a cycle, or a projection that reads its own
   *   output returns a thread
   */
  Run() {
    // Rebuilt once after any number of instances were created or deleted
    if (this.order === undefined || this.orderVersion !== this.routes.version) {
      this.order = OrderProjections(this.routes.root);
      this.orderVersion = this.routes.version;
      this.statusDirty = true;
    }

    const order = this.order;
    for (let x = 0; x < order.length; x++) {
      const projection = order[x];
      if (this.SourcesUnchanged(projection.sources))
        continue;

      const previous = projection.sources;
      const values = this.ReadValues(projection.reads, projection.sources = new Array(projection.reads.length), previous);
      if (!values) {
        // Its job is of values that are gone; the same values coming back start it again
        if (this.Cancel(projection))
          projection.values = undefined;

        continue;
      }

      if (SameValues(projection.reads, values, projection.values))
        continue;

      const last = ReadPath(this.rootState, projection.output);
      let output;
      if (projection.keyed) {
        output = RunKeyed(projection, projection.keyed, values[0]);
        // Every entry kept its output, so the record it wrote last run still holds
        if (output === UNCHANGED) {
          projection.values = values;
          continue;
        }
      }
      else {
        // Its job, if one is running, is of the values it read last
        this.Cancel(projection);
        if (projection.error) {
          projection.error = undefined;
          this.statusDirty = true;
        }

        let result = projection.projection(...values);
        if (result instanceof ThreadDefinition) {
          const end = this.Start(projection, result);
          if (end?.status !== "RESULT") {
            // Running, or ended without a result: the output stays as it was
            end?.status === "ERROR" && (projection.error = { reason: end.data });
            projection.values = values;
            continue;
          }

          result = end.data;
        }

        // The last output is its own snapshot, so it's never changed and its parts can be shared
        output = JsonMaintainUnchanged(result, last);
        // An output with no changes leaves the last one in place, so the projections reading it
        // see the same objects and are skipped
        if (projection.values !== undefined && output === last) {
          projection.values = values;
          continue;
        }
      }

      if (projection.keyFunc)
        this.Promote(projection, projection.keyFunc, last, output);

      WritePath(this.snapshot, this.rootState, projection.output, output);
      Snapshot.Register(this.snapshot, output);

      if (projection.readsOutput) {
        // Its own output is one of its reads, so the output it just wrote isn't a change
        const read = projection.sources;
        projection.values = this.ReadValues(projection.reads, projection.sources = new Array(projection.reads.length), read);
      }
      else {
        projection.values = values;
        this.RefreshSources(projection.sources, SplitRouteAndPath(projection.output)[0]);
      }
    }

    // Every projection that reads a job ended since the last run has now seen its result
    if (this.unread.length > 0) {
      for (let x = 0; x < this.unread.length; x++)
        this.unread[x].unread = false;

      this.unread = [];
      this.statusDirty = true;
    }

    this.WriteStatuses();
  }

  /**
   * Takes a thread a projection returned as its job.
   * @returns How the thread ended, when it already has; undefined while it runs
   * @throws When the projection reads its own output: its result would be a change to what it read
   */
  private Start(projection: IProjection, thread: ThreadDefinition<any, any>) {
    if (projection.readsOutput) {
      thread.Cancel();
      throw new Error(`DiffTree projection ${projection.output} reads its own output, so it can't return a thread.`);
    }

    let end: { data: any, status: ThreadStatus } | undefined;
    let starting = true;
    projection.job = thread;
    this.statusDirty = true;
    thread.OnEnd((data, status) => {
      // Cancelled, or replaced by a later run's
      if (projection.job !== thread)
        return;

      projection.job = undefined;
      this.statusDirty = true;
      if (starting)
        end = { data, status };
      else
        this.Settle(projection, data, status);
    });
    starting = false;
    return end;
  }

  /**
   * A job's thread ended, outside a `Run`. A result is written as an output is, when it changed
   * the last one; an error is kept, and the output stays. The projection's sources aren't
   * refreshed, as `Run` does after a write: something it reads may have been written while the
   * job ran, which the next `Run` has to see.
   */
  private Settle(projection: IProjection, data: any, status: ThreadStatus) {
    if (status === "RESULT") {
      const last = ReadPath(this.rootState, projection.output);
      const output = JsonMaintainUnchanged(data, last);
      if (output !== last) {
        if (projection.keyFunc)
          this.Promote(projection, projection.keyFunc, last, output);

        WritePath(this.snapshot, this.rootState, projection.output, output);
        Snapshot.Register(this.snapshot, output);
      }
    }
    else if (status === "ERROR")
      projection.error = { reason: data };

    // Its own status follows its output now; what reads it stays running until the next run
    projection.unread = true;
    this.unread.push(projection);
    this.WriteStatuses();
    this.settled();
  }

  /**
   * Cancels a projection's job.
   * @returns Whether it had one
   */
  private Cancel(projection: IProjection) {
    const job = projection.job;
    if (!job)
      return false;

    projection.job = undefined;
    this.statusDirty = true;
    job.Cancel();
    return true;
  }

  /**
   * Brings each root projection's status (`$status_<key>`) up to date, writing only the ones
   * that changed: `running` while a job runs in a projection it depends on, itself included, or
   * one of them ended a job no run has followed; otherwise `error` when one of them ended its
   * last job with an error; otherwise `ready`.
   * Nothing is looked at unless a job or an error came or went since the last call, and
   * nothing is walked while no projection has either: then every status is `ready`.
   */
  private WriteStatuses() {
    if (!this.statusDirty || !this.order)
      return;

    this.statusDirty = false;
    let active = false;
    for (let x = 0; !active && x < this.order.length; x++)
      active = this.order[x].job !== undefined || this.order[x].error !== undefined || this.order[x].unread === true;

    const roots = this.routes.root.projections;
    for (let x = 0; x < roots.length; x++) {
      const status = active ? StatusOf(roots[x]) : READY;
      const path = `${STATUS_PREFIX}${roots[x].key}`;
      const last = ReadPath(this.rootState, path) as IProjectionStatus | undefined;
      if (last && last.state === status.state && last.error === status.error)
        continue;

      WritePath(this.snapshot, this.rootState, path, status);
      Snapshot.Register(this.snapshot, status);
    }
  }

  /**
   * Cancels the jobs of every projection at or below a route, which is being deleted. A job only
   * starts in `Run`, so each is in the order `Run` last built.
   * @param routePath A full route path, e.g. `/channel/1/`
   */
  CancelJobs(routePath: string) {
    for (let x = 0; this.order && x < this.order.length; x++)
      if (this.order[x].output.startsWith(routePath) && this.Cancel(this.order[x]))
        this.order[x].values = undefined;
  }

  /**
   * Writes each keyed value of a projection's output that changed since `last` to a root of its
   * own, `<output>_<key>`, as the same object the output holds, registered as its own snapshot;
   * removes the root of each keyed value `last` held that the output no longer does. Only the
   * outermost keyed value is promoted, and an unchanged part of the output (the same object as in
   * `last`) isn't walked: a keyed value in it still has its root.
   * @throws When two changed keyed values have the same key
   */
  private Promote(projection: IProjection, keyFunc: IKeyFunc, last: any, output: any) {
    const nextMap: { [key: string]: any } = {};
    const candidateKeys = new Set<string>();
    WalkChanges(last, output, function (change) {
      const key = keyFunc(change);
      if (key) {
        if (Object.hasOwn(nextMap, key))
          throw new Error("Duplicate keys found in projection output");

        nextMap[key] = change;
        return true;
      }

      return false;
    });

    WalkChanges(output, last, function (change) {
      const key = keyFunc(change);
      if (key) {
        candidateKeys.add(key);
        return true;
      }

      return false;
    });

    for (let key in nextMap) {
      candidateKeys.delete(key);
      WritePath(this.snapshot, this.rootState, `${projection.output}_${key}`, nextMap[key]);
      Snapshot.Register(this.snapshot, nextMap[key]);
    }

    // The output is a path, e.g. `/$projection_out`: a promoted root is a property of its route
    const [route, property] = RouteAndProperty(projection.output);
    const state = RouteState(this.rootState, route);
    for (let key of candidateKeys)
      Remove(this.snapshot, state, `${property}_${key}`);
  }

  /**
   * Whether every source a projection's reads resolved through on its last full read still has
   * the snapshot it read: a write anywhere under a value clears its cached snapshot, so then no
   * read can have changed. A wildcard read also needs the same route instances to exist.
   */
  private SourcesUnchanged(sources: (IReadSource | undefined)[] | undefined) {
    if (!sources)
      return false;

    for (let x = 0; x < sources.length; x++) {
      const source = sources[x];
      if (!source)
        return false;

      if ("matches" in source) {
        if (source.version !== this.routes.version)
          return false;

        for (let y = 0; y < source.matches.length; y++)
          if (!this.SourceUnchanged(source.matches[y]))
            return false;
      }
      else if (!this.SourceUnchanged(source))
        return false;
    }

    return true;
  }

  /**
   * Whether a source still has the snapshot it was read with. A key's value is read from the
   * state again, so a key written with a new value is a change too (see KeyUnchanged).
   */
  private SourceUnchanged(source: IRouteSource) {
    if (source.key === undefined)
      return Snapshot.Peek(this.snapshot, source.state) === source.snapshot;

    return KeyUnchanged(this.snapshot, source.state, source.key, source.snapshot);
  }

  /**
   * Takes a new snapshot of every source in the route a projection just wrote its output to that
   * the write cleared. Nothing the projection read changed between its read and the write, so
   * without this the next run would read everything again for nothing. A source of one key keeps
   * its snapshot unless the output is under that key.
   */
  private RefreshSources(sources: (IReadSource | undefined)[], outputRoute: string) {
    for (let x = 0; x < sources.length; x++) {
      const source = sources[x];
      const routes = source && ("matches" in source ? source.matches : [source]);
      for (let y = 0; routes && y < routes.length; y++) {
        const route = routes[y];
        if (route.route !== outputRoute || this.SourceUnchanged(route))
          continue;

        route.snapshot = route.key === undefined ?
          Snapshot.Get(this.snapshot, route.state) :
          Snapshot.Child(this.snapshot, route.state, route.key);
      }
    }
  }

  /**
   * Snapshots of the values at each path.
   * @param sources Filled with what each read resolved through; a read after a missing one is left undefined
   * @param previous The sources of the last full read, so a wildcard read reuses its unchanged matches
   * @returns The values, or undefined when any of them is missing
   */
  private ReadValues(paths: string[], sources: (IReadSource | undefined)[], previous?: (IReadSource | undefined)[]) {
    const values = new Array(paths.length);
    for (let x = 0; x < paths.length; x++) {
      if (IsWildcardPath(paths[x])) {
        const source = this.ReadWildcard(paths[x], previous?.[x] as IWildcardSource | undefined);
        values[x] = WildcardValue(source);
        sources[x] = source;
        continue;
      }

      const [value, found, source] = ReadSnapshot(this.snapshot, this.rootState, paths[x]);
      sources[x] = source;
      if (!found)
        return undefined;

      values[x] = value;
    }

    return values;
  }

  /**
   * Reads every route a wildcard path matches. While no route instance was added or removed since
   * the last read, the matches are the same, and a match whose route has the same snapshot keeps
   * the value it read.
   */
  private ReadWildcard(path: string, previous: IWildcardSource | undefined): IWildcardSource {
    const version = this.routes.version;
    if (previous && previous.version === version) {
      const matches = previous.matches.map(match =>
        this.SourceUnchanged(match) ? match : this.ReadMatch(match.segment, match.path));
      return { version, matches };
    }

    const paths = ExpandWildcardPath(this.rootState, path);
    const matches: IWildcardMatch[] = [];
    for (const segment in paths)
      matches.push(this.ReadMatch(segment, paths[segment]));

    return { version, matches };
  }

  private ReadMatch(segment: string, path: string): IWildcardMatch {
    const [value, found, source] = ReadSnapshot(this.snapshot, this.rootState, path);
    // An expanded path's route exists, so a source is always found
    return { ...source!, segment, path, value, found };
  }
}

/**
 * The value of a wildcard read: each match's value keyed by its segment. A match missing the
 * value is left out, so no match reads as an empty object.
 */
function WildcardValue(source: IWildcardSource) {
  const values: { [segment: string]: any } = {};
  for (let x = 0; x < source.matches.length; x++)
    if (source.matches[x].found)
      values[source.matches[x].segment] = source.matches[x].value;

  return values;
}

/** Whether every read value is the same as its last run; a wildcard read compares each matched value */
function SameValues(paths: string[], values: any[], lastValues: any[] | undefined) {
  if (!lastValues)
    return false;

  for (let x = 0; x < values.length; x++)
    if (values[x] !== lastValues[x] && !(IsWildcardPath(paths[x]) && SameEntries(values[x], lastValues[x])))
      return false;

  return true;
}

function SameEntries(values: { [segment: string]: any }, lastValues: { [segment: string]: any }) {
  const keys = Object.keys(values);
  if (keys.length !== Object.keys(lastValues).length)
    return false;

  for (let x = 0; x < keys.length; x++)
    if (!Object.hasOwn(lastValues, keys[x]) || values[keys[x]] !== lastValues[keys[x]])
      return false;

  return true;
}

const READY: IProjectionStatus = { state: "ready" };

/**
 * A projection's status from the projections it depends on (`deps`, through as many as it
 * takes), itself included: a job running in any of them comes before an error in any. One of
 * the others whose job ended with no run since counts as running: this one hasn't read its result.
 */
function StatusOf(projection: IProjection): IProjectionStatus {
  let error: { reason: unknown } | undefined;
  const seen = new Set<IProjection>([projection]);
  const stack = [projection];
  for (let next = stack.pop(); next; next = stack.pop()) {
    if (next.job || (next.unread && next !== projection))
      return { state: "running" };

    error ??= next.error;
    for (let x = 0; next.deps && x < next.deps.length; x++)
      if (!seen.has(next.deps[x])) {
        seen.add(next.deps[x]);
        stack.push(next.deps[x]);
      }
  }

  if (!error)
    return READY;

  const reason = error.reason;
  return { state: "error", error: reason instanceof Error ? reason.message : String(reason) };
}

/** What `RunKeyed` returns when no entry's output changed and none was added or removed */
const UNCHANGED = Symbol("UNCHANGED");

/**
 * A keyed projection's output for a record: each entry's output, from its last run when its value
 * is the same, and without the entries it returns undefined for. A value that isn't an object or
 * array reads as an empty record.
 * @returns The output, or `UNCHANGED` when it would hold the same entries as the last one written
 */
function RunKeyed(projection: IProjection, state: IKeyedState, record: any) {
  const entries = new Map<string, { value: any, output: any }>();
  const output: { [key: string]: any } = {};
  let changed = projection.values === undefined;
  const keys = JsonType(record) === "value" ? [] : Object.keys(record);
  for (let x = 0; x < keys.length; x++) {
    const key = keys[x];
    if (state.routeState && (key.startsWith(PROJECTION_PREFIX) || key.startsWith(STATUS_PREFIX)))
      continue;

    const value = record[key];
    const last = state.entries.get(key);
    // A new output keeps every part of the last one with no changes (see Run)
    const entry = last && last.value === value ? last : { value, output: JsonMaintainUnchanged(projection.projection(value, key), last?.output) };

    entries.set(key, entry);
    changed ||= entry !== last && entry.output !== last?.output;
    if (entry.output !== undefined)
      SetOwnProperty(output, key, entry.output);
  }

  // A key that's gone changes the output unless it was left out of it
  for (const [key, last] of state.entries)
    if (!entries.has(key) && last.output !== undefined)
      changed = true;

  state.entries = entries;
  return changed ? output : UNCHANGED;
}

function CollectProjections(route: IRoute, byRoute: Map<string, IProjection[]>) {
  for (let x = 0; x < route.projections.length; x++) {
    const [outputRoute] = SplitRouteAndPath(route.projections[x].output);
    let projections = byRoute.get(outputRoute);
    projections || byRoute.set(outputRoute, projections = []);
    projections.push(route.projections[x]);
  }

  for (const child of route.childRoutes.values())
    CollectProjections(child, byRoute);
}

/**
 * Topologically sorts every projection under a route: a projection depends on every other
 * projection whose output overlaps one of its reads, so that projection is sorted earlier.
 * @throws When projections depend on each other in a cycle
 */
function OrderProjections(rootRoute: IRoute) {
  const byRoute = new Map<string, IProjection[]>();
  CollectProjections(rootRoute, byRoute);

  const order: IProjection[] = [];
  const state = new Map<IProjection, "visiting" | "done">();
  // The projections of every route a wildcard read's route matches, found once per read route
  const wildcardCandidates = new Map<string, IProjection[][]>();
  const CandidatesOf = (readRoute: string) => {
    let candidates = wildcardCandidates.get(readRoute);
    if (!candidates) {
      candidates = [];
      for (const [outputRoute, projections] of byRoute)
        if (RouteMatches(readRoute, outputRoute))
          candidates.push(projections);

      wildcardCandidates.set(readRoute, candidates);
    }

    return candidates;
  };

  function Visit(projection: IProjection, stack: string[]) {
    if (state.get(projection) === "done") return;
    if (state.get(projection) === "visiting")
      throw new Error(`DiffTree projection cycle detected: ${stack.concat(projection.output).join(" -> ")}`);

    state.set(projection, "visiting");
    const deps: IProjection[] = projection.deps = [];
    const next = stack.concat(projection.output);
    // A keyed projection of its route's own state reads none of the route's projection outputs
    for (let x = 0; !projection.keyed?.routeState && x < projection.reads.length; x++) {
      const [readRoute, readProperty] = SplitRouteAndPath(projection.reads[x]);
      // A wildcard read can match outputs in any number of routes; the others only in their own
      const routeCandidates = IsWildcardPath(projection.reads[x]) ? CandidatesOf(readRoute) : [byRoute.get(readRoute) ?? []];

      for (const candidates of routeCandidates)
        for (let y = 0; y < candidates.length; y++)
          if (candidates[y] !== projection && PropertiesOverlap(readProperty, SplitRouteAndPath(candidates[y].output)[1])) {
            deps.push(candidates[y]);
            Visit(candidates[y], next);
          }
    }

    state.set(projection, "done");
    order.push(projection);
  }

  for (const projections of byRoute.values())
    for (let x = 0; x < projections.length; x++)
      Visit(projections[x], []);

  return order;
}
