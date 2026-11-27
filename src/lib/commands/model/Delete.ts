import { Command } from '../../Command';
import type { WriteAcceptedOutput } from '../../types';

/**
 * Input for deleting a model instance
 */
export interface DeleteModelInput {
  /**
   * Unique identifier of the model instance
   * @example "task_abc123"
   */
  id: string;

  /**
   * Model type (e.g., "task", "project")
   * @example "task"
   */
  type: string;
}

/** What a delete answers: {@link WriteAcceptedOutput}. */
export type DeleteModelOutput = WriteAcceptedOutput;

/**
 * Command to delete a model instance by ID
 *
 * Asynchronous: the server accepts the delete, applies it shortly after, and
 * notifies the subscribers. The command resolves with the `requestId` the
 * server gave it; while a transport connection is registered, the client's
 * `request_completed` or `request_failed` event then says how it ended. An
 * instance that doesn't exist, or no longer does, is accepted too, and the
 * delete then fails with `not_found`.
 *
 * A write the message queue doesn't confirm fails with
 * `ServiceUnavailableException` (`503`) and can be retried. One that was
 * accepted but fails to apply is retried for a few seconds, so its event can
 * arrive late; if it keeps failing, it's dropped, and `request_failed` says so.
 *
 * @example
 * ```typescript
 * const client = new NexxusClient({ baseUrl: 'http://localhost:3000', appId: 'myapp', store });
 * // …after authenticating. The stored token is attached automatically.
 * const command = new DeleteModelCommand({
 *   id: 'task_abc123',
 *   type: 'task'
 * });
 * const { requestId } = await client.send(command);
 * ```
 */
export class DeleteModelCommand extends Command<DeleteModelInput, DeleteModelOutput> {
  constructor(input: DeleteModelInput) {
    super(input, { authEnabled: true, connection: 'optional' });
  }

  public resolveRequest() {
    return {
      method: 'DELETE' as const,
      path: `/model/${this.input.id}`,
      body: {
        type: this.input.type,
      },
    };
  }

  public parseResponse(response: any): DeleteModelOutput {
    return response as DeleteModelOutput;
  }
}
