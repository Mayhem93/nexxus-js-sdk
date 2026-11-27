import { Command } from '../../Command';
import type { JsonPatch, WriteAcceptedOutput } from '../../types';

/**
 * One model to update: which, and the patches to apply to it. They apply in
 * order, as one write, and the model succeeds or fails as a whole; subscribers
 * get one `model_updated` for it.
 */
export interface UpdateModelItem {
  /**
   * Model instance ID being updated
   */
  id: string;

  /**
   * Model type (e.g., "task", "project")
   */
  type: string;

  /**
   * JsonPatch operations to apply, in order
   */
  patches: JsonPatch[];
}

/** The models to update, of any of the application's types. */
export type UpdateModelInput = UpdateModelItem[];

/** What an update answers: {@link WriteAcceptedOutput}. */
export type UpdateModelOutput = WriteAcceptedOutput;

/**
 * Command to update app model instances using custom JsonPatch operations, one
 * or more models in a request.
 *
 * Asynchronous: the server accepts the update, applies it shortly after, and
 * notifies the subscribers. The command resolves with the `requestId` the
 * server gave it; while a transport connection is registered, the client's
 * `request_completed` or `request_failed` event then says how it ended. Each
 * model succeeds or fails on its own. A model that doesn't exist is accepted
 * too, and then fails with `not_found`.
 *
 * A request takes at most the deployment's `maxBatchSize` patches, counted
 * over all its models: 20 unless it sets another, and 10 always fit. Naming
 * the same model twice is refused (`400`).
 *
 * A write the message queue doesn't confirm fails with
 * `ServiceUnavailableException` (`503`) and can be retried. One that was
 * accepted but fails to apply is retried for a few seconds, so its event can
 * arrive late; if it keeps failing, it's dropped, and `request_failed` says so.
 *
 * The server checks the whole request before writing anything, and refuses it
 * over the first item it finds wrong, with that item's place at the start of
 * the message (`items[1].patches[0]: …`). A body over the deployment's size
 * limit (64 KiB unless it sets another) fails with `PayloadTooLargeException`
 * (`413`).
 *
 * @example
 * ```typescript
 * const client = new NexxusClient({ baseUrl: 'http://localhost:3000', appId: 'myapp', store });
 * // …after authenticating. The stored token is attached automatically.
 *
 * // Replace two fields, then increment a counter: one write
 * const { requestId } = await client.send(new UpdateModelCommand([
 *   {
 *     id: 'task_abc123',
 *     type: 'task',
 *     patches: [
 *       { op: 'replace', path: ['status', 'priority'], value: ['completed', 'low'] },
 *       { op: 'incr', path: ['viewCount'], value: [1] },
 *     ],
 *   },
 * ]));
 * ```
 *
 * @example
 * ```typescript
 * // Two models: append a tag to one (one element per path); from the other,
 * // remove every 'archived' tag, then the first remaining one
 * const command = new UpdateModelCommand([
 *   { id: 'task_abc123', type: 'task', patches: [{ op: 'append', path: ['tags'], value: ['urgent'] }] },
 *   { id: 'task_def456', type: 'task', patches: [{ op: 'remove', path: ['tags', 'tags'], value: [{ v: 'archived' }, { i: 0 }] }] },
 * ]);
 * ```
 */
export class UpdateModelCommand extends Command<UpdateModelInput, UpdateModelOutput> {
  constructor(input: UpdateModelInput) {
    super(input, { authEnabled: true, connection: 'optional' });
  }

  public resolveRequest() {
    return {
      method: 'PUT' as const,
      path: '/model/',
      body: { items: this.input },
    };
  }

  public parseResponse(response: any): UpdateModelOutput {
    return response as UpdateModelOutput;
  }
}
