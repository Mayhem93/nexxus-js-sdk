import { Command } from '../../Command';
import { Channel, type ReadonlyChannel } from '../../Channel';
import type { AppModel, Paginated, ScopedModelQuery } from '../../types';

/**
 * Input for creating a subscription: what to subscribe to, plus how to page the
 * first batch of items.
 */
export type SubscribeInput = ScopedModelQuery & Paginated;

/**
 * Subscription response
 */
export interface SubscribeOutput {
  data: {
    /**
     * The channel's key, which routes real-time updates to it. An unsubscribe
     * answers with the same key.
     * @example "nxx:subscription:myapp:task"
     */
    channel: string;

    /**
     * The first page of models matching the subscription criteria, `[]` when
     * none do. Absent for a transient model, which is never stored.
     */
    items?: AppModel[];
  };
}

/**
 * Command to subscribe to a channel and receive its first page of data.
 *
 * The subscription is made on this client's transport connection, and updates
 * arrive over it. So call `initTransport()` first: with no connection
 * registered, the command fails before sending anything. The subscription ends
 * when the connection closes — and if the connection closes while subscribing,
 * the server answers `DeviceNotConnectedException`.
 *
 * A transient model is never stored, so its channel keeps nothing and has no
 * history: it passes on `model_created` for each model created while
 * subscribed, and {@link ReadonlyChannel.transient} is `true`. A subscription
 * to one takes `userId` and `filter`; `id`, `limit` and `offset` are refused
 * with `InvalidParametersException` (`400`), and nothing is subscribed.
 *
 * For a one-off query with no subscription and no channel, use
 * {@link SearchCommand} instead.
 *
 * @example
 * ```typescript
 * const client = new NexxusClient({ baseUrl: 'http://localhost:3000', appId: 'myapp', store });
 * await client.send(new AuthLocalCommand({ username, password }));
 * await client.initTransport();
 *
 * // Subscribe to all tasks — the result is a live Channel
 * const channel = await client.send(new SubscribeCommand({
 *   type: 'task',
 *   limit: 10,
 *   offset: 0
 * }));
 * console.log('Channel ID:', channel.getName());
 * console.log('Tasks held locally:', channel.size);
 * ```
 *
 * @example
 * ```typescript
 * // Subscribe to a specific user's tasks
 * const command = new SubscribeCommand({
 *   type: 'task',
 *   userId: 'user_abc123',
 *   limit: 10
 * });
 * ```
 *
 * @example
 * ```typescript
 * // Subscribe to a specific task by ID
 * const command = new SubscribeCommand({
 *   type: 'task',
 *   id: 'task_abc123'
 * });
 * ```
 *
 * @example
 * ```typescript
 * // Subscribe with filter for high-priority tasks
 * const command = new SubscribeCommand({
 *   type: 'task',
 *   filter: {
 *     priority: 'high'
 *   },
 *   limit: 20
 * });
 * ```
 *
 * @example
 * ```typescript
 * // Complex filter with AND/OR operators
 * const command = new SubscribeCommand({
 *   type: 'task',
 *   filter: {
 *     $or: [
 *       { status: { in: ['todo', 'in_progress'] } },
 *       { priority: 'high' }
 *     ]
 *   },
 *   limit: 10
 * });
 * ```
 */
export class SubscribeCommand extends Command<SubscribeInput, ReadonlyChannel> {
  constructor(input: SubscribeInput) {
    super(input, { authEnabled: true, connection: 'required' });
  }

  public resolveRequest() {
    const { type, ...rest } = this.input;

    return {
      method: 'POST' as const,
      path: '/subscription/',
      // The subscription routes call the model type `model` on the wire.
      body: { model: type, ...rest },
    };
  }

  public parseResponse(response: any): ReadonlyChannel {
    // The channel keeps the descriptor that identifies it — the input minus
    // pagination, which only shaped the first page. It needs that descriptor to
    // derive its own count request, and a caller needs it to unsubscribe.
    const { limit: _limit, offset: _offset, ...subscription } = this.input;

    return new Channel(response as SubscribeOutput, subscription);
  }
}
