import { Command } from '../../Command';
import type { JsonPatch, WriteAcceptedOutput } from '../../types';

/**
 * Input for updating a model instance using JsonPatch
 */
export interface UpdateModelInput {
  /**
   * Model type (e.g., "task", "project")
   */
  type: string;

  /**
   * JsonPatch operations to apply
   */
  patch: JsonPatch;

  /**
   * Model instance ID being updated (used in URL path)
   */
  id: string;
}

/** What an update answers: {@link WriteAcceptedOutput}. */
export type UpdateModelOutput = WriteAcceptedOutput;

/**
 * Command to update a model instance using custom JsonPatch operations
 *
 * Asynchronous: the server accepts the update, applies it shortly after, and
 * notifies the subscribers. The command resolves with the `requestId` the
 * server gave it; while a transport connection is registered, the client's
 * `request_completed` or `request_failed` event then says how it ended. An
 * instance that doesn't exist is accepted too, and the update then fails with
 * `not_found`.
 *
 * A write the message queue doesn't confirm fails with
 * `ServiceUnavailableException` (`503`) and can be retried. One that was
 * accepted but fails to apply is retried for a few seconds, so its event can
 * arrive late; if it keeps failing, it's dropped, and `request_failed` says so.
 *
 * A body over the deployment's size limit (64 KiB unless it sets another)
 * fails with `PayloadTooLargeException` (`413`).
 *
 * @example
 * ```typescript
 * const client = new NexxusClient({ baseUrl: 'http://localhost:3000', appId: 'myapp', store });
 * // …after authenticating. The stored token is attached automatically.
 *
 * // Replace multiple fields
 * const command = new UpdateModelCommand({
 *   id: 'task_abc123',
 *   type: 'task',
 *   patch: {
 *     op: 'replace',
 *     path: ['status', 'priority'],
 *     value: ['completed', 'low']
 *   }
 * });
 * const { requestId } = await client.send(command);
 * ```
 *
 * @example
 * ```typescript
 * // Increment a counter
 * const command = new UpdateModelCommand({
 *   id: 'task_abc123',
 *   type: 'task',
 *   patch: {
 *     op: 'incr',
 *     path: ['viewCount'],
 *     value: [1]
 *   }
 * });
 * ```
 *
 * @example
 * ```typescript
 * // Append an element to an array (one element per path)
 * const command = new UpdateModelCommand({
 *   id: 'task_abc123',
 *   type: 'task',
 *   patch: {
 *     op: 'append',
 *     path: ['tags'],
 *     value: ['urgent']
 *   }
 * });
 * ```
 *
 * @example
 * ```typescript
 * // Remove from an array: every 'archived' tag, then the first remaining one
 * const command = new UpdateModelCommand({
 *   id: 'task_abc123',
 *   type: 'task',
 *   patch: {
 *     op: 'remove',
 *     path: ['tags', 'tags'],
 *     value: [{ v: 'archived' }, { i: 0 }]
 *   }
 * });
 * ```
 */
export class UpdateModelCommand extends Command<UpdateModelInput, UpdateModelOutput> {
  constructor(input: UpdateModelInput) {
    super(input, { authEnabled: true, connection: 'optional' });
  }

  public resolveRequest() {
    return {
      method: 'PUT' as const,
      path: `/model/${this.input.id}`,
      body: {
        type: this.input.type,
        patch: this.input.patch,
      },
    };
  }

  public parseResponse(response: any): UpdateModelOutput {
    return response as UpdateModelOutput;
  }
}
