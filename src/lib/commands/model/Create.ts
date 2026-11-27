import { Command } from '../../Command';
import type { WriteAcceptedOutput } from '../../types';

/**
 * Fields the server sets on every model it creates. The command refuses a body
 * containing any of them before it's sent.
 */
const SERVER_SET_FIELDS = ['id', 'createdAt', 'updatedAt', 'version', 'appId', 'userId'] as const;

/**
 * Input for creating a new model instance. The fields the server sets are
 * typed `never`, so a body carrying one doesn't compile.
 */
export interface CreateModelInput extends Partial<Record<(typeof SERVER_SET_FIELDS)[number], never>> {
  /**
   * Model type defined in the application schema
   * @example "task"
   */
  type: string;

  /**
   * Custom model data fields based on application schema
   */
  [key: string]: any;
}

/** What a create answers: {@link WriteAcceptedOutput}. */
export type CreateModelOutput = WriteAcceptedOutput;

/**
 * Command to create a new app model instance
 *
 * Asynchronous: the server accepts the create, applies it shortly after, and
 * notifies the subscribers. The command resolves with the `requestId` the
 * server gave it; while a transport connection is registered, the client's
 * `request_completed` or `request_failed` event then says how it ended.
 *
 * A write the message queue doesn't confirm fails with
 * `ServiceUnavailableException` (`503`) and can be retried. One that was
 * accepted but fails to apply is retried for a few seconds, so its event can
 * arrive late; if it keeps failing, it's dropped, and `request_failed` says so.
 *
 * The server sets `id`, `createdAt`, `updatedAt`, `version`, `appId` and
 * `userId` itself — `userId` to the authenticated user. A body containing any
 * of them throws here, before it's sent.
 *
 * The server refuses a field the model's schema doesn't declare, or a value of
 * the wrong type, with `InvalidParametersException` (`400`); the reason is in
 * the message. A body over the deployment's size limit (64 KiB unless it sets
 * another) fails with `PayloadTooLargeException` (`413`).
 *
 * @example
 * ```typescript
 * const client = new NexxusClient({ baseUrl: 'http://localhost:3000', appId: 'myapp', store });
 * // …after authenticating. The stored token is attached automatically.
 * const command = new CreateModelCommand({
 *   type: 'task',
 *   title: 'Complete documentation',
 *   description: 'Write OpenAPI specs for all routes',
 *   status: 'todo',
 *   priority: 'high',
 *   dueDate: '2026-02-15T00:00:00.000Z'
 * });
 * const { requestId } = await client.send(command);
 * ```
 */
export class CreateModelCommand extends Command<CreateModelInput, CreateModelOutput> {
  constructor(input: CreateModelInput) {
    super(input, { authEnabled: true, connection: 'optional' });

    // Present means sent: JSON leaves out a field that is `undefined`.
    const sent = SERVER_SET_FIELDS.filter(field => input[field] !== undefined);

    if (sent.length > 0) {
      throw new Error(`Field(s) "${sent.join('", "')}" are set by the server and can't be sent`);
    }
  }

  public resolveRequest() {
    return {
      method: 'POST' as const,
      path: '/model/',
      body: this.input,
    };
  }

  public parseResponse(response: any): CreateModelOutput {
    return response as CreateModelOutput;
  }
}
