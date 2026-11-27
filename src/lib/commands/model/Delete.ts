import { Command } from '../../Command';
import type { WriteAcceptedOutput } from '../../types';

/**
 * One model to delete.
 */
export interface DeleteModelItem {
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

/** The models to delete, of any of the application's types. */
export type DeleteModelInput = DeleteModelItem[];

/** What a delete answers: {@link WriteAcceptedOutput}. */
export type DeleteModelOutput = WriteAcceptedOutput;

/**
 * Command to delete app model instances by ID, one or more in a request.
 *
 * Asynchronous: the server accepts the delete, applies it shortly after, and
 * notifies the subscribers. The command resolves with the `requestId` the
 * server gave it; while a transport connection is registered, the client's
 * `request_completed` or `request_failed` event then says how it ended. Each
 * model succeeds or fails on its own. A model that doesn't exist, or no longer
 * does, is accepted too, and then fails with `not_found`. A transient model
 * can't be deleted.
 *
 * A request takes at most the deployment's `maxBatchSize` models: 20 unless it
 * sets another, and 10 always fit. Naming the same model twice is refused
 * (`400`).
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
 * const { requestId } = await client.send(new DeleteModelCommand([
 *   { id: 'task_abc123', type: 'task' },
 *   { id: 'note_def456', type: 'note' },
 * ]));
 * ```
 */
export class DeleteModelCommand extends Command<DeleteModelInput, DeleteModelOutput> {
  constructor(input: DeleteModelInput) {
    super(input, { authEnabled: true, connection: 'optional' });
  }

  public resolveRequest() {
    return {
      method: 'DELETE' as const,
      path: '/model/',
      body: { items: this.input },
    };
  }

  public parseResponse(response: any): DeleteModelOutput {
    return response as DeleteModelOutput;
  }
}
