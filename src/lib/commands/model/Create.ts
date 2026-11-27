import { Command } from '../../Command';
import type { WriteAcceptedOutput } from '../../types';

/**
 * Fields the server sets on every model it creates. The command refuses an item
 * containing any of them before it's sent.
 */
const SERVER_SET_FIELDS = ['id', 'createdAt', 'updatedAt', 'version', 'appId', 'userId'] as const;

/**
 * One model to create. The fields the server sets are typed `never`, so an
 * item carrying one doesn't compile.
 */
export interface CreateModelItem extends Partial<Record<(typeof SERVER_SET_FIELDS)[number], never>> {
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

/** The models to create, of any of the application's types. */
export type CreateModelInput = CreateModelItem[];

/** What a create answers: {@link WriteAcceptedOutput}. */
export type CreateModelOutput = WriteAcceptedOutput;

/**
 * Command to create app model instances, one or more in a request.
 *
 * Asynchronous: the server accepts the create, applies it shortly after, and
 * notifies the subscribers. The command resolves with the `requestId` the
 * server gave it; while a transport connection is registered, the client's
 * `request_completed` or `request_failed` event then says how it ended. Each
 * model succeeds or fails on its own.
 *
 * The models can be of different types, but transient and stored ones can't
 * be created in the same request. A request takes at most the deployment's
 * `maxBatchSize` models: 20 unless it sets another, and 10 always fit.
 *
 * A write the message queue doesn't confirm fails with
 * `ServiceUnavailableException` (`503`) and can be retried. One that was
 * accepted but fails to apply is retried for a few seconds, so its event can
 * arrive late; if it keeps failing, it's dropped, and `request_failed` says so.
 *
 * The server sets `id`, `createdAt`, `updatedAt`, `version`, `appId` and
 * `userId` itself — `userId` to the authenticated user. An item containing any
 * of them throws here, before it's sent.
 *
 * The server checks the whole request before writing anything, and refuses it
 * over the first item it finds wrong, with that item's place at the start of
 * the message (`items[1]: …`). A field the model's schema doesn't declare, or a
 * value of the wrong type, is an `InvalidParametersException` (`400`). A body
 * over the deployment's size limit (64 KiB unless it sets another) fails with
 * `PayloadTooLargeException` (`413`).
 *
 * @example
 * ```typescript
 * const client = new NexxusClient({ baseUrl: 'http://localhost:3000', appId: 'myapp', store });
 * // …after authenticating. The stored token is attached automatically.
 * const { requestId } = await client.send(new CreateModelCommand([
 *   { type: 'task', title: 'Complete documentation', status: 'todo', priority: 'high' },
 *   { type: 'note', text: 'Write OpenAPI specs for all routes' },
 * ]));
 * ```
 */
export class CreateModelCommand extends Command<CreateModelInput, CreateModelOutput> {
  constructor(input: CreateModelInput) {
    super(input, { authEnabled: true, connection: 'optional' });

    for (const [ index, item ] of input.entries()) {
      // Present means sent: JSON leaves out a field that is `undefined`.
      const sent = SERVER_SET_FIELDS.filter(field => item[field] !== undefined);

      if (sent.length > 0) {
        throw new Error(`items[${index}]: Field(s) "${sent.join('", "')}" are set by the server and can't be sent`);
      }
    }
  }

  public resolveRequest() {
    return {
      method: 'POST' as const,
      path: '/model/',
      body: { items: this.input },
    };
  }

  public parseResponse(response: any): CreateModelOutput {
    return response as CreateModelOutput;
  }
}
