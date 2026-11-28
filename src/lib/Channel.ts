import { SubscribeOutput } from './commands/subscription/Subscribe';
import type { CountInput } from './commands/model/Count';
import { AppModel, ModelIdentity, ScopedModelQuery, JsonPatch } from './types';
import { NexxusClient } from './Client';

import EventEmitter from 'eventemitter3';
import * as dot from 'dot-prop';

/**
 * A channel's events. The last argument of each, `requestId`, names the write
 * that made the change ({@link WriteAcceptedOutput}), on the client that sent
 * it; on every other client it is `undefined`.
 */
interface ChannelEvents {
  /** On a transient channel, `model` is passed on and not kept: `get` won't find it. */
  model_created: (model: AppModel, requestId?: string) => void;
  /**
   * `model` is the channel's own copy, already changed. `previous` holds what
   * each changed field held before, keyed by the patches' paths
   * (`details.age`) — or, after a resync, whose `patches` are empty, by
   * top-level field. `version` and `updatedAt` are left out.
   */
  model_updated: (model: AppModel, patches: JsonPatch[], previous: Record<string, any>, requestId?: string) => void;
  model_deleted: (model: ModelIdentity, requestId?: string) => void;
}

/**
 * The read-only public face of a {@link Channel} handed to consumers: query the
 * current items and subscribe to changes, but no mutation. The mutators and
 * `emit` live only on the concrete `Channel`, which the client keeps internally.
 *
 * Compile-time encapsulation — a deliberate cast could still reach the concrete
 * class; that's an accepted trade-off for a TS SDK.
 */
export type ReadonlyChannel = Pick<
  Channel,
  'getName' | 'transient' | 'get' | 'has' | 'size' | 'remoteCount' | 'entries' | 'on' | 'once' | 'off' | typeof Symbol.iterator
>;

export class Channel extends EventEmitter<ChannelEvents> {
  /**
   * Fields every write changes. Left out of `model_updated`'s `previous`: they
   * say that a model changed, not how.
   */
  private static readonly UNTRACKED_FIELDS = new Set([ 'version', 'updatedAt' ]);

  /**
   * Whether the channel is on a transient model. Those are never stored, so
   * the channel keeps nothing: it passes on `model_created` for each one
   * created while subscribed, and stays empty. They are never updated or
   * deleted.
   */
  public readonly transient: boolean;

  private name: string;
  private readonly items: Map<string, AppModel> = new Map();
  /**
   * The descriptor that identifies this channel — the subscribe request minus
   * its pagination, which only shaped the first page. Kept so the channel can
   * derive its own count request. `id`, when set, marks an id-scoped channel.
   */
  private readonly subscription: ScopedModelQuery;
  private countExecutor?: (query: CountInput) => Promise<number>;

  constructor(input: SubscribeOutput, subscription: ScopedModelQuery) {
    super();
    this.name = input.data.channel;
    this.subscription = subscription;
    // A stored model's reply always has a first page, if an empty one; a
    // transient model's has none.
    this.transient = input.data.items === undefined;

    for (const item of input.data.items ?? []) {
      this.items.set(item.id, item);
    }
  }

  /**
   * Wires the capability used by {@link remoteCount} to reach the server. Called
   * by the client when it registers the channel; not part of {@link ReadonlyChannel}.
   * @internal
   */
  public setCountExecutor(fn: (query: CountInput) => Promise<number>): void {
    this.countExecutor = fn;
  }

  /**
   * The number of models the server currently holds for this channel's
   * subscription criteria (`type` + `userId` + `filter`), independent of the
   * local view / page size — contrast with {@link size}, the count held locally.
   *
   * For an id-scoped subscription this resolves locally to {@link size} (0 or 1):
   * the count endpoint has no `id` parameter, so a request would count the whole
   * model set rather than the single targeted instance. The local view is kept
   * accurate by real-time events.
   *
   * A transient channel resolves locally too, to 0: the server stores none of
   * its models, and refuses to count them.
   */
  public async remoteCount(): Promise<number> {
    if (this.transient || this.subscription.id !== undefined) {
      return this.size;
    }

    if (!this.countExecutor) {
      throw new Error('Channel is not attached to a client');
    }

    // Named rather than spread: count takes a deliberately narrower query, so a
    // field later added to the descriptor must not reach it by default.
    const { type, userId, filter } = this.subscription;

    return this.countExecutor({ type, userId, filter });
  }

  public [Symbol.iterator](): Iterator<AppModel> {
    return this.items.values();
  }

  /**
   * Iterate `[id, model]` pairs, mirroring `Map.entries()` — use when you need
   * each model's id alongside it. (The default iterator yields models only.)
   */
  public entries(): IterableIterator<[string, AppModel]> {
    return this.items.entries();
  }

  /**
   * Insert or replace a full model, version-guarded: writes only when the model
   * is new or strictly newer than the local copy (newer wins; equal/older is
   * dropped). Emits `model_created` when the item is new to the channel,
   * otherwise `model_updated`, with no patches and the fields that differ from
   * the copy it replaced. Used for create events and GET-based resyncs.
   * A transient channel keeps nothing, and only emits `model_created`.
   * `requestId`, the write's that made the change, goes on the event.
   */
  public upsert(model: AppModel, requestId?: string): void {
    if (this.transient) {
      this.emit('model_created', model, requestId);

      return;
    }

    const current = this.items.get(model.id);

    if (current && Channel.isStale(model, current)) {
      return;
    }

    this.items.set(model.id, model);

    if (current) {
      this.emit('model_updated', model, [], Channel.changedFields(current, model), requestId);
    } else {
      this.emit('model_created', model, requestId);
    }
  }

  /**
   * Apply an update event's patches (in order) to an existing model and stamp
   * its new version, then emit `model_updated` with what the patched fields
   * held before. The caller (client) only invokes this when `version` is
   * exactly one ahead of the local copy; missing/gapped objects are resynced
   * via `upsert` instead.
   *
   * Returns `false` when a patch can't be applied exactly — an `append` to a
   * field with no value yet, say, whose type only the schema knows. The copy is
   * then put back as it was and nothing is emitted: it is behind the server,
   * and the caller must re-read it rather than build on it.
   *
   * `requestId`, the write's that made the change, goes on the event.
   */
  public applyPatches(id: string, patches: JsonPatch[], version: number, requestId?: string): boolean {
    const obj = this.items.get(id);

    if (!obj) {
      return false;
    }

    const before = Channel.snapshotFields(obj, patches);

    for (const patch of patches) {
      if (!this.applyPatch(obj, patch)) {
        Channel.restoreFields(obj, before);

        return false;
      }
    }

    obj.version = version;

    this.emit('model_updated', obj, patches, Channel.previousValues(before, patches), requestId);

    return true;
  }

  /**
   * Remove a model from the channel; emits `model_deleted` only if it was
   * actually present (so consumers aren't notified about items outside their view).
   * `requestId`, the write's that deleted it, goes on the event.
   */
  public remove(model: ModelIdentity, requestId?: string): boolean {
    const existed = this.items.delete(model.id);

    if (existed) {
      this.emit('model_deleted', model, requestId);
    }

    return existed;
  }

  public has(itemId: string): boolean {
    return this.items.has(itemId);
  }

  public get(itemId: string): AppModel | undefined {
    return this.items.get(itemId);
  }

  public get size(): number {
    return this.items.size;
  }

  public getName(): string {
    return this.name;
  }

  /**
   * Whether `incoming` is no newer than `current` and should be dropped.
   *
   * Ordering needs a version on both sides. Only stored models get here — a
   * transient channel keeps nothing — and the writer stamps every one, so a
   * model without a version isn't expected. If one comes, it can't be ordered,
   * and is let through.
   */
  private static isStale(incoming: AppModel, current: AppModel): boolean {
    if (incoming.version === undefined || current.version === undefined) {
      return false;
    }

    return incoming.version <= current.version;
  }

  /**
   * The top-level fields the patches touch, as they are before any of them
   * applies. Copied: patches change arrays and nested objects in place, and a
   * later patch can change a field an earlier one did.
   */
  private static snapshotFields(obj: AppModel, patches: JsonPatch[]): Record<string, any> {
    const before: Record<string, any> = {};

    for (const field of new Set(patches.flatMap(patch => patch.path.map(Channel.topLevelField)))) {
      before[field] = structuredClone(obj[field]);
    }

    return before;
  }

  /** Put back the fields {@link snapshotFields} took, removing those it found without a value. */
  private static restoreFields(obj: AppModel, before: Record<string, any>): void {
    for (const [ field, value ] of Object.entries(before)) {
      if (value === undefined) {
        delete obj[field];
      } else {
        obj[field] = value;
      }
    }
  }

  /** What each path the patches name held before they applied, read from the snapshot. */
  private static previousValues(before: Record<string, any>, patches: JsonPatch[]): Record<string, any> {
    const previous: Record<string, any> = {};

    for (const path of patches.flatMap(patch => patch.path)) {
      if (!Channel.UNTRACKED_FIELDS.has(Channel.topLevelField(path))) {
        previous[path] = dot.getProperty(before, path);
      }
    }

    return previous;
  }

  /**
   * The top-level fields in which two copies of a model differ, with what
   * `before` held — `undefined` for a field it didn't have. For a resync, which
   * has no patches to name them.
   */
  private static changedFields(before: AppModel, after: AppModel): Record<string, any> {
    const previous: Record<string, any> = {};

    for (const field of new Set([ ...Object.keys(before), ...Object.keys(after) ])) {
      if (!Channel.UNTRACKED_FIELDS.has(field) && !Channel.sameValue(before[field], after[field])) {
        previous[field] = before[field];
      }
    }

    return previous;
  }

  /** Deep equality for JSON values: primitives, arrays and plain objects. */
  private static sameValue(a: unknown, b: unknown): boolean {
    if (a === b) {
      return true;
    }

    if (typeof a !== 'object' || typeof b !== 'object' || a === null || b === null || Array.isArray(a) !== Array.isArray(b)) {
      return false;
    }

    const keys = Object.keys(a);

    return keys.length === Object.keys(b).length
      && keys.every(key => Object.hasOwn(b, key) && Channel.sameValue((a as Record<string, unknown>)[key], (b as Record<string, unknown>)[key]));
  }

  /** The top-level field a dot path is under: `details` for `details.age`. */
  private static topLevelField(path: string): string {
    return path.split('.')[0];
  }

  /**
   * Apply one patch in place. Returns `false` when the copy can't follow it
   * exactly; paths before the one that failed stay applied.
   */
  private applyPatch(obj: AppModel, patch: JsonPatch): boolean {
    const { op, path, value } = patch;

    // Ensure path and value arrays have the same length
    if (path.length !== value.length) {
      NexxusClient.logger.warn('channel: path and value arrays length mismatch', { label: 'channel', channel: this.name, type: obj.type, id: obj.id, op });
      return false;
    }

    for (let i = 0; i < path.length; i++) {
      const fieldPath = path[i];
      const fieldValue = value[i];

      try {
        switch (op) {
          case 'replace':
            // Replace the value at the given path
            dot.setProperty(obj, fieldPath, fieldValue);
            break;

          case 'append':
            // Append to an array or string at the given path
            {
              const currentValue = dot.getProperty(obj, fieldPath);

              // No value yet: the server creates an array or a string, and only
              // the schema says which. Not a fault — the caller re-reads.
              if (currentValue === undefined || currentValue === null) {
                return false;
              }

              if (Array.isArray(currentValue)) {
                const arr = currentValue as any[];
                arr.push(fieldValue);
              } else if (typeof currentValue === 'string') {
                dot.setProperty(obj, fieldPath, currentValue + (fieldValue as string));
              } else {
                NexxusClient.logger.warn('channel: cannot append to non-array/non-string field', { label: 'channel', channel: this.name, type: obj.type, id: obj.id, op, path: fieldPath });
                return false;
              }
            }
            break;

          case 'prepend':
            // Prepend to an array or string at the given path; a field with no
            // value yet can't be followed, as with `append`
            {
              const currentValue = dot.getProperty(obj, fieldPath);

              if (currentValue === undefined || currentValue === null) {
                return false;
              }

              if (Array.isArray(currentValue)) {
                const arr = currentValue as any[];
                arr.unshift(fieldValue);
              } else if (typeof currentValue === 'string') {
                dot.setProperty(obj, fieldPath, (fieldValue as string) + currentValue);
              } else {
                NexxusClient.logger.warn('channel: cannot prepend to non-array/non-string field', { label: 'channel', channel: this.name, type: obj.type, id: obj.id, op, path: fieldPath });
                return false;
              }
            }
            break;

          case 'incr':
            // Increment a numeric value. A field with no value counts as 0, as
            // it does on the server.
            {
              const currentValue = dot.getProperty(obj, fieldPath) ?? 0;
              if (typeof currentValue === 'number') {
                dot.setProperty(obj, fieldPath, currentValue + (fieldValue as number));
              } else {
                NexxusClient.logger.warn('channel: cannot increment non-numeric field', { label: 'channel', channel: this.name, type: obj.type, id: obj.id, op, path: fieldPath });
                return false;
              }
            }
            break;

          case 'decr':
            // Decrement a numeric value. A field with no value counts as 0.
            {
              const currentValue = dot.getProperty(obj, fieldPath) ?? 0;
              if (typeof currentValue === 'number') {
                dot.setProperty(obj, fieldPath, currentValue - (fieldValue as number));
              } else {
                NexxusClient.logger.warn('channel: cannot decrement non-numeric field', { label: 'channel', channel: this.name, type: obj.type, id: obj.id, op, path: fieldPath });
                return false;
              }
            }
            break;

          case 'remove':
            // Take elements out of an array: `{ v }` removes every element equal
            // to `v`, `{ i }` the element at index `i`. A field with no value, or
            // an index past the end, removes nothing — as on the server.
            {
              const currentValue = dot.getProperty(obj, fieldPath);

              if (currentValue === undefined || currentValue === null) {
                break;
              }

              if (!Array.isArray(currentValue)) {
                NexxusClient.logger.warn('channel: cannot remove from non-array field', { label: 'channel', channel: this.name, type: obj.type, id: obj.id, op, path: fieldPath });
                return false;
              }

              const arr = currentValue as any[];

              if (Number.isInteger(fieldValue?.i) && fieldValue.i >= 0) {
                arr.splice(fieldValue.i, 1);
              } else if (fieldValue !== null && typeof fieldValue === 'object' && 'v' in fieldValue) {
                for (let k = arr.length - 1; k >= 0; k--) {
                  if (arr[k] === fieldValue.v) {
                    arr.splice(k, 1);
                  }
                }
              } else {
                NexxusClient.logger.warn('channel: invalid remove value', { label: 'channel', channel: this.name, type: obj.type, id: obj.id, op, path: fieldPath });
                return false;
              }
            }
            break;

          default:
            NexxusClient.logger.warn('channel: unknown patch operation', { label: 'channel', channel: this.name, type: obj.type, id: obj.id, op, path: fieldPath });
            return false;
        }
      } catch (error) {
        NexxusClient.logger.warn('channel: failed to apply patch operation', { label: 'channel', channel: this.name, type: obj.type, id: obj.id, op, path: fieldPath, error: error instanceof Error ? error.message : String(error) });
        return false;
      }
    }

    return true;
  }
}
