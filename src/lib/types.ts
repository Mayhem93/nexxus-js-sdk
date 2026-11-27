import type { IdentityStore } from './storage';

/**
 * Configuration for the Nexxus client
 */
export interface NexxusClientConfig {
  /**
   * Base URL of the Nexxus API (e.g., 'http://localhost:3000')
   */
  baseUrl: string;

  /**
   * Transport URI for real-time updates (e.g., ws://localhost:7000)
   */
  transportUri?: string;

  /**
   * Reconnect the realtime transport on its own after the server or the
   * network drops it — every 2 seconds, until a connection registers again.
   * On by default; `false` leaves reconnecting to you.
   */
  reconnect?: boolean;

  /**
   * Application identifier (required header: nxx-app-id)
   */
  appId: string;

  /**
   * Where the client persists what it knows about itself: its device id and
   * token. Defaults to `localStorage` in the browser; on Node there is no
   * default, because a store needs a path and the SDK will not guess one.
   *
   * Loaded once and cached in memory, not re-read per request. Without
   * persistence the server issues a new device on every run and the user's
   * device list fills with duplicates, so one store per client — never shared
   * between processes.
   */
  store?: IdentityStore;

  /**
   * Level and format for the SDK's logger, `NexxusClient.logger`. It always
   * logs to stdout/console; attach additional transports (file in Node,
   * network shipping in the browser, etc.) on it.
   *
   * The logger is shared by every client in the process: the last one
   * constructed with a `logging` config sets its level and format.
   */
  logging?: LoggingConfig;
}

/**
 * Log levels, low → high severity (mirrors the underlying logger's set).
 */
export type LogLevel = 'silly' | 'trace' | 'debug' | 'info' | 'warn' | 'error' | 'fatal';

/**
 * Level and format for the SDK's logger, `NexxusClient.logger`.
 */
export interface LoggingConfig {
  /**
   * Minimum level to emit. Default: `'info'`.
   */
  level?: LogLevel;

  /**
   * Output format — `'text'` is human-readable (pretty), `'json'` is structured.
   * Default: `'text'` in the browser, `'json'` in Node.
   */
  format?: 'json' | 'text';
}

/**
 * HTTP request metadata
 */
export interface HttpRequest {
  /** The methods the API allows, cross-origin included. */
  method: 'GET' | 'POST' | 'PUT' | 'DELETE';
  path: string;
  headers: Record<string, string>;
  body?: string;

  /**
   * Give up after this many milliseconds, response body included. Unset means
   * no limit beyond the platform's own.
   */
  timeoutMs?: number;
}

/**
 * HTTP response metadata
 */
export interface HttpResponse {
  statusCode: number;
  headers: Record<string, string>;
  body: string;
}

/**
 * A device record as the device routes return it. Nothing in it says whether
 * the device has a connection open: no route does.
 */
export interface Device {
  id: string;

  appId: string;

  name: string;

  /** Absent on an application without authentication, where a device has no owner. */
  userId?: string;

  /**
   * When a connection of the device last registered, or a sign-in last reused
   * the device, as an **ISO 8601 string** — the one date in the API that is not
   * an integer UNIX timestamp. A connection closing doesn't change it. Absent
   * until one of them happens.
   */
  lastSeen?: string;
}

/**
 * FilterQuery DSL — matches on fields a model declares `filterable: true`.
 * Leaf entries are `field: value`; `$and` and `$or` nest.
 */
export interface FilterQuery {
  /** Equality operator */
  eq?: any;

  /** Not equal operator */
  ne?: any;

  /** Greater than operator */
  gt?: any;

  /** Greater than or equal operator */
  gte?: any;

  /** Less than operator */
  lt?: any;

  /** Less than or equal operator */
  lte?: any;

  /** In array operator */
  in?: any[];

  /** AND logical operator */
  $and?: FilterQuery[];

  /** OR logical operator */
  $or?: FilterQuery[];

  /** Field path with nested operators */
  [field: string]: any;
}

/**
 * The query fields every model-facing read shares.
 *
 * Subscribe, unsubscribe, search and count all narrow a model type the same
 * way, and the server validates them through one shared code path — so they
 * are described once here rather than restated per command.
 *
 * The SDK calls the model type `type` everywhere. The wire does not: the
 * subscription routes name it `model`, count sends `type` in the body, and
 * search puts it in the URL. That difference is each command's to handle in
 * `resolveRequest`, not the caller's to remember.
 */
export interface ModelQuery {
  /**
   * A model type the application's schema declares. Subscribing additionally
   * requires one not marked `subscribable: false`.
   * @example "task"
   */
  type: string;

  /**
   * Restrict to models owned by a specific user (that user's id).
   * Only usable on an application with authentication.
   */
  userId?: string;

  /**
   * FilterQuery DSL for advanced filtering. Only fields the model declares
   * `filterable: true` can be matched.
   */
  filter?: FilterQuery;
}

/**
 * A {@link ModelQuery} that can also target one instance by id.
 *
 * Everything but count, which has no `id` parameter — a count is over a
 * matching set, and counting one known instance is not a question worth
 * asking. The server drops the field rather than ignoring it, so it cannot be
 * smuggled in.
 *
 * This is also exactly what identifies a subscription: the channel key is
 * derived from these four fields, which is why it doubles as the unsubscribe
 * input and as the descriptor a `Channel` keeps.
 */
export interface ScopedModelQuery extends ModelQuery {
  /**
   * Restrict to a single model instance.
   * Cannot be used together with `userId`.
   */
  id?: string;
}

/**
 * Pagination, for the routes that return a page of items — subscribe and
 * search. Unsubscribe and count take neither: one matches a stored descriptor,
 * the other counts a whole set.
 */
export interface Paginated {
  /**
   * Maximum number of items to return. Defaults to the application's
   * `defaultLimit`, and may not exceed its `maxLimit`.
   * @minimum 1
   */
  limit?: number;

  /**
   * Number of items to skip.
   * @default 0
   * @minimum 0
   */
  offset?: number;
}

/**
 * What a caller can say about the device it is running on.
 *
 * Developer-supplied, and legitimately so: the SDK cannot know what an
 * installation should be called, and a product may well let the user name it.
 * Expected to grow as the API accepts more device information.
 *
 * The device **id** is deliberately absent, and should never be added here. An
 * id asks the server to reuse a device the caller already owns, which is the
 * client's business, not the developer's — it comes out of the identity store
 * and is attached to authentication calls only.
 */
export interface DeviceInfo {
  /**
   * Human-readable name, shown in the user's device list.
   *
   * Applied only when a device is actually created. It takes no part in
   * matching an existing one, and changing it later does not rename a device
   * that already exists — that goes through the device update route.
   */
  name?: string;
}

/**
 * The two tokens a session is made of. Every route that issues or renews a
 * session returns at least these.
 */
export interface SessionTokens {
  /**
   * The access token, sent as `Authorization: Bearer` on every request. Short-
   * lived — the application decides, an hour by default.
   */
  token: string;

  /**
   * Exchanged for the next pair before the access token expires, and replaced
   * each time it is. Long-lived and revocable; opaque to the client.
   */
  refreshToken: string;
}

/**
 * Why a session ended, as reported by the client's `session_ended` event.
 *
 * - `refresh_rejected` — the server refused the refresh token: the session
 *   expired, was ended by logout elsewhere, or its token was replayed.
 * - `transport_rejected` — the realtime transport refused to register the
 *   device, because its session is over or the device no longer exists.
 * - `logged_out` — the device logged out: this client did, or the transport
 *   closed the connection because another holder of the device did.
 * - `ended_elsewhere` — another holder of the same store dropped the session;
 *   in practice another browser tab logging out, or having its refresh refused.
 *
 * All of them mean the same thing to the application: sign in again.
 */
export type SessionEndReason = 'refresh_rejected' | 'transport_rejected' | 'logged_out' | 'ended_elsewhere';

/** Payload of the client's `session_ended` event. */
export interface SessionEndedEvent {
  reason: SessionEndReason;
}

/**
 * What every route that authenticates a caller returns: the session's tokens,
 * the device they are bound to, and the user they name.
 *
 * `POST /auth/{strategy}` and `POST /user/register` share this shape — a
 * registration now returns a usable session, so there is no register-then-login
 * sequence and both can share a response handler.
 *
 * `device.name` reflects what the server stored, which is the name sent at
 * creation time — not necessarily the one just sent, since a reused device
 * keeps the name it already had.
 */
export interface SessionResponse extends SessionTokens {
  device: {
    id: string;
    name: string;
  };

  user: {
    id: string;
    username: string;
  };

  /**
   * Whether this request created the account: `true` for a new registration,
   * or a first sign-in through an OAuth provider; `false` for any other
   * sign-in — including a registration with a username that already exists
   * and that account's password, which signs in to it.
   */
  accountCreated: boolean;
}

/**
 * JsonPatch operation types.
 */
export type PatchOperation = 'replace' | 'append' | 'prepend' | 'incr' | 'decr' | 'remove';

/**
 * Application model instance
 */
export interface AppModel {
  /**
   * Unique model instance identifier
   */
  id: string;

  /**
   * Model type as defined in application schema
   */
  type: string;

  /**
   * Application ID this model belongs to
   */
  appId: string;

  /**
   * ID of the user who owns this model (optional for some model types)
   */
  userId?: string;

  /**
   * When the model was created, as an integer UNIX timestamp in **seconds** —
   * multiply by 1000 before handing it to `new Date()`.
   */
  createdAt: number;

  /**
   * When the model was last updated, as an integer UNIX timestamp in
   * **seconds**.
   */
  updatedAt: number;

  /**
   * Monotonically-increasing per-document version, assigned by the database
   * adapter on every write. Channels use it for gap detection / dedup when
   * applying realtime updates.
   *
   * Absent on a model declared `transient`: those skip the writer and are
   * never stored, so nothing ever stamps one. They are also create-only, so a
   * transient model is never the subject of an update that would need it.
   */
  version?: number;

  /**
   * Custom fields based on application schema
   */
  [key: string]: any;
}

/**
 * Nexxus's own patch shape — not RFC 6902. `path` and `value` are parallel
 * arrays, so one patch can touch several fields at once.
 *
 * One type for both directions: what `UpdateModelCommand` and
 * `UpdateUserCommand` send, and what a `model_updated` event delivers. The
 * server uses a single schema for all three, and the transport's patches are
 * that same shape with the server-side metadata stripped.
 *
 * Narrowed by `op`: a `remove` patch's values are {@link JsonPatchRemoveValue}s,
 * every other operation's are field values.
 */
export type JsonPatch =
  | JsonPatchOf<Exclude<PatchOperation, 'remove'>, any>
  | JsonPatchOf<'remove', JsonPatchRemoveValue>;

/**
 * The fields of a {@link JsonPatch} whose operation is `Op` and whose values
 * are `Value`s.
 */
interface JsonPatchOf<Op extends PatchOperation, Value> {
  /**
   * - `replace`: set the field
   * - `append` / `prepend`: add an element to the end / start of an array, or
   *   text to the end / start of a string
   * - `incr` / `decr`: add to / subtract from a number or a date
   * - `remove`: take elements out of an array — see {@link JsonPatchRemoveValue}
   *
   * A field with no value yet starts as 0 for `incr` / `decr`, and as an empty
   * array or string for `append` / `prepend`; `remove` leaves it alone.
   */
  op: Op;

  /**
   * Dot-separated field paths, e.g. `details.age`. Each must be declared in
   * the target's schema.
   */
  path: string[];

  /**
   * One value per `path`, in the same order and of the same length.
   *
   * A date may be sent as a UNIX timestamp in **seconds** or as a parseable
   * date string; both are stored as seconds. Never milliseconds — `Date.now()`
   * would land some fifty thousand years in the future. For `incr` / `decr` on
   * a date, the value is the number of seconds to move it by.
   */
  value: Value[];
}

/**
 * The value of a `remove` patch, one per path:
 *
 * - `{ v }` removes every element equal to `v`. Arrays of strings, numbers,
 *   booleans or dates only; a date is given as for any other value.
 * - `{ i }` removes the element at zero-based index `i`, and nothing when the
 *   array is shorter. The only way to remove from an array of objects.
 *
 * Several removals in one patch apply in order, each to what the one before it
 * left: `path: ['tags', 'tags'], value: [{ v: 'archived' }, { i: 0 }]` removes
 * every `'archived'`, then the first element that remains.
 */
export type JsonPatchRemoveValue = { v: string | number | boolean } | { i: number };

/**
 * Identity fields shared by updated/deleted events. (The full model is only
 * sent on create.)
 */
export interface ModelIdentity {
  id: string;
  type: string;
  appId: string;

  /**
   * The user who owns the record — the one who created it — which isn't
   * necessarily the one who made this change. Absent on an application without
   * authentication.
   */
  userId?: string;
}

/** Channels (subscription getKey() values) an event was routed to. */
export interface TransportMetadata {
  channels: string[];

  /**
   * The write that made the change ({@link WriteAcceptedOutput}). Only on the
   * connection that sent it: every other connection gets the event without it.
   */
  requestId?: string;
}

/**
 * Inner payload for a created model — the `data` of the wire envelope.
 */
export interface TransportModelCreatedData {
  event: 'model_created';
  model: AppModel;
  metadata: TransportMetadata;
}

/**
 * Inner payload for an updated model. All patches target the same `model` and
 * should be applied in order. `model.version` is the post-update version stamp;
 * the channel applies the patches only when it's exactly one ahead of the local
 * copy (otherwise it resyncs via GET, or ignores a stale/duplicate event).
 */
export interface TransportModelUpdatedData {
  event: 'model_updated';

  /**
   * Always carries `version`, unlike {@link AppModel} — only stored models can
   * be updated, and every stored write is stamped.
   */
  model: ModelIdentity & { version: number };

  /**
   * Carry no metadata of their own: every patch here targets `model`, whose
   * identity and matched channels are hoisted to the event level.
   */
  patches: JsonPatch[];

  metadata: TransportMetadata;
}

/**
 * Inner payload for a deleted model.
 */
export interface TransportModelDeletedData {
  event: 'model_deleted';
  model: ModelIdentity;
  metadata: TransportMetadata;
}

/**
 * Union of the model-change inner payloads forwarded to channel routing.
 */
export type TransportModelEventData =
  | TransportModelCreatedData
  | TransportModelUpdatedData
  | TransportModelDeletedData;

/**
 * Why the client fetched a model instead of applying an update to a channel's
 * copy, as logged on its `resync` lines.
 *
 * - `not_in_channel` — the channel doesn't hold the object; it's outside the
 *   page the subscription loaded, for instance.
 * - `no_version` — the channel holds the object without a version, so there is
 *   nothing to order the update against.
 * - `version_gap` — the update is more than one version ahead of the copy: at
 *   least one update was missed.
 * - `patch_not_applied` — the copy couldn't follow a patch exactly, such as an
 *   `append` to a field with no value yet.
 */
export type ResyncReason = 'not_in_channel' | 'no_version' | 'version_gap' | 'patch_not_applied';

/**
 * What a create, update or delete answers. The server accepts the write and
 * applies it shortly after, so the change isn't readable yet when this
 * arrives.
 *
 * `requestId` is the id the server gave the write. While a transport
 * connection is registered, the write names it, and the client's
 * `request_completed` or `request_failed` event then carries the id, as do
 * the channel events the write causes on that connection.
 */
export interface WriteAcceptedOutput {
  message: string;
  requestId: string;
}

/**
 * Payload of the client's `request_completed` and `request_failed` events: the
 * write they're about. A write whose items went different ways gets both.
 */
export interface RequestOutcomeEvent {
  /** The id the write's command resolved with ({@link WriteAcceptedOutput}). */
  requestId: string;
}

/**
 * Why a write, or one item of it, failed, as a `request_failed` frame says.
 *
 * - `not_found` — the record to update or delete doesn't exist: it never did,
 *   or it was deleted.
 * - `invalid` — the write can't be carried out, however often it's sent.
 * - `error` — it kept failing on the server until the server gave up on it.
 * - `not_notified` — the write went through, but its subscribers weren't told.
 *   The client logs it, and reports no failure.
 *
 * Left open to other strings, so a reason added server-side later doesn't make
 * the type lie.
 */
export type RequestFailureReason = 'not_found' | 'invalid' | 'error' | 'not_notified' | (string & {});

/** How a write, or one item of it, failed. */
export interface RequestFailure {
  reason: RequestFailureReason;

  /** What went wrong, for humans. */
  message: string;
}

/** An item of a write that failed, by its place in the request's items, from 0. */
export interface RequestItemFailure extends RequestFailure {
  index: number;
}

/**
 * Server → client: a write the connection sent went through, and its
 * subscribers were told: every item of it, or the items listed.
 */
export interface TransportRequestCompletedData extends RequestOutcomeEvent {
  event: 'request_completed';

  /** The places of the items that went through, when not all did. */
  items?: number[];
}

/**
 * Server → client: a write the connection sent failed. Either every item of it
 * failed the same way (`reason` and `message`), or the items listed failed,
 * each its own way (`items`). When some items went through, a
 * `request_completed` comes too, before or after this.
 */
export type TransportRequestFailedData = RequestOutcomeEvent & { event: 'request_failed' } & (RequestFailure | { items: RequestItemFailure[] });

/**
 * Server → client acknowledgement of a `refresh_access_token` frame. A
 * `register` frame's adds the connection's id — {@link TransportRegisterAck}.
 */
export interface TransportAck {
  success: boolean;
  message?: string;
}

/**
 * Server → client acknowledgement of a `register` frame.
 *
 * `connectionId` names the connection this socket now is: a device can hold
 * several at once, one per socket, and subscriptions belong to one of them.
 * Every socket gets its own id, so a reconnect gets a new one.
 */
export interface TransportRegisterAck extends TransportAck {
  connectionId: string;
}

/**
 * What a transport error frame's `code` says went wrong. Branch on this, never
 * on the message — messages are for humans and may change.
 *
 * - `TOKEN_EXPIRED` — the token sent had already expired. Refresh it and send
 *   it again; the connection stays open.
 * - `SESSION_ENDED` — the device's session is over: it logged out, or its
 *   refresh session ran out. Refreshing won't help; sign in again.
 * - `DEVICE_NOT_FOUND` — the device the token names no longer exists.
 * - `INVALID_PARAMETERS` — anything else wrong with the frame or its token.
 * - `INTERNAL_SERVER_ERROR` — the worker failed.
 *
 * Left open to other strings, so a code added server-side later doesn't make
 * the type lie.
 */
export type TransportErrorCode =
  | 'TOKEN_EXPIRED'
  | 'SESSION_ENDED'
  | 'DEVICE_NOT_FOUND'
  | 'INVALID_PARAMETERS'
  | 'INTERNAL_SERVER_ERROR'
  | (string & {});

/** Server → client error frame. */
export interface TransportErrorData {
  message: string;
  code: TransportErrorCode;
}

/**
 * Every server → client message is a `{ event, data }` envelope. This is the
 * discriminated union of all frames the transport can send.
 */
export type TransportServerMessage =
  | { event: 'register'; data: TransportRegisterAck }
  | { event: 'refresh_access_token'; data: TransportAck }
  | { event: 'error'; data: TransportErrorData }
  | { event: 'model_created'; data: TransportModelCreatedData }
  | { event: 'model_updated'; data: TransportModelUpdatedData }
  | { event: 'model_deleted'; data: TransportModelDeletedData }
  | { event: 'request_completed'; data: TransportRequestCompletedData }
  | { event: 'request_failed'; data: TransportRequestFailedData };

/**
 * Client → server frames. Both carry an access token — never the refresh
 * token, which goes to the refresh and logout routes only.
 *
 * - `register` claims, on this connection, the device the token names. A
 *   device id alone is not accepted: the worker verifies the token and reads
 *   the device from its claims, so a client can only register its own.
 *   `previousConnectionId` names a connection of the device that closed
 *   without the client closing it; the server ends it, with its
 *   subscriptions, before this one registers. Left out when there is none —
 *   `null` is refused.
 * - `refresh_access_token` moves an already registered connection onto a newer
 *   token for the same device, so it keeps going without reconnecting.
 */
export type TransportClientMessage =
  | { event: 'register'; data: { token: string; previousConnectionId?: string } }
  | { event: 'refresh_access_token'; data: { token: string } };

/**
 * How a transport connection closed: its WebSocket close code and reason. The
 * client's `disconnected` event carries it, as {@link DisconnectedEvent}.
 *
 * The server closes with its own codes when it ends a connection:
 * - `4001` (`logged_out`) — a logout ended the device's session and closed
 *   every connection of the device. The client ends its session too, and
 *   doesn't reconnect.
 * - `4002` (`token_expired`) — the connection's access token expired before a
 *   newer one reached it. The client reconnects, refreshing first.
 * - `4003` (`evicted`) — the device went over its application's connection
 *   cap, and this was its oldest connection. Not reconnected: the new
 *   connection would evict the device's next-oldest in turn.
 * - `4004` (`register_timeout`) — the connection didn't register in time: 30
 *   seconds unless the deployment sets otherwise. It closes the socket before
 *   `register` is answered, so this surfaces as a `NexxusTransportClosedError`;
 *   reconnect attempts give up sooner on their own, and keep trying.
 * - `1009` (no reason) — a frame from the client was over the transport's size
 *   limit, 16 KiB unless the deployment raises it. In practice the access
 *   token, which grows with the user's `details`: sent in `register`, it
 *   surfaces as a `NexxusTransportClosedError`; moved onto a live connection,
 *   as a `disconnected`. Not reconnected: the next connection would send the
 *   same token.
 * - `1012` (`service_restart`) — the server instance is shutting down, or can
 *   no longer deliver events. The client reconnects.
 * - `1013` (`try_again_later`) — the server instance can't take connections
 *   right now. It closes a new socket before `register` is answered, so this
 *   surfaces as a `NexxusTransportClosedError`, not a `disconnected`;
 *   reconnect attempts wait longer after each one.
 *
 * `1006` is a close without a close frame: the network dropped, or the server
 * cut off a connection that stopped answering its pings. The client
 * reconnects. Any other code is an ordinary close, the client's own included.
 *
 * Whatever the code, the connection's subscriptions closed with it. The
 * device's other connections keep theirs.
 */
export interface TransportDisconnect {
  code: number;
  reason: string;
}

/** Payload of the client's `disconnected` event. */
export interface DisconnectedEvent extends TransportDisconnect {
  /**
   * Whether the client will reconnect on its own: `true` after the server or
   * the network dropped the connection; `false` after a close the client made,
   * a logout (`4001`), an eviction (`4003`), a frame too large (`1009`), or
   * with `reconnect: false`.
   *
   * Reconnecting that stops because an attempt was closed with `4001`, `4003`
   * or `1009` is reported by one more `disconnected`, with `false`.
   */
  willReconnect: boolean;
}

/** Payload of the client's `reconnecting` event. */
export interface ReconnectingEvent {
  /** Which attempt this is since the connection was lost, from 1. */
  attempt: number;

  /** How long the client waits before making it, in milliseconds. */
  delayMs: number;
}
