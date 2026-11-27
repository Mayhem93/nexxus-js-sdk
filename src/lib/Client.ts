import type {
  NexxusClientConfig,
  TransportModelEventData,
  TransportErrorData,
  TransportDisconnect,
  TransportRegisterAck,
  DisconnectedEvent,
  ReconnectingEvent,
  SessionEndReason,
  SessionEndedEvent,
  ResyncReason,
  RequestOutcomeEvent,
  RequestFailure,
  TransportRequestCompletedData,
  TransportRequestFailedData,
} from './types';
import { Command } from './Command';
import { HttpHandler } from './HttpHandler';
import { Channel, type ReadonlyChannel } from './Channel';
import { GetModelCommand } from './commands/model/Get';
import { CountCommand } from './commands/model/Count';
import { RefreshCommand } from './commands/session/Refresh';
import { LogoutCommand } from './commands/session/Logout';
import { WsClient } from './ws/WsClient';
import { NexxusError, NexxusTransportError, NexxusTransportClosedError } from './errors';
import { createLogger, configureLogger } from './logger';
import { IdentityStore, createDefaultStore, type StoredIdentity, type StoredIdentityPatch } from './storage';
import EventEmitter from 'eventemitter3';
import type { Logger, ILogObj } from 'tslog';

/** The client's events about how a write ended. */
type RequestOutcomeName = 'request_completed' | 'request_failed';

/**
 * Main Nexxus API client.
 *
 * Keeps its own session alive: the access token is refreshed before it
 * expires, and a request refused for an expired token is refreshed and retried
 * once. Across browser tabs sharing one store, refreshes take turns under the
 * store's lock, because the server ends a session whose refresh token two
 * holders present.
 *
 * Events:
 * - `connected` — `initTransport()` opened the realtime transport and
 *   registered the device on it.
 * - `disconnected` ({@link DisconnectedEvent}) — the transport closed, from
 *   either end; `willReconnect` says whether the client reconnects on its own.
 * - `reconnecting` ({@link ReconnectingEvent}) — a reconnect attempt is
 *   scheduled.
 * - `reconnected` — an automatic reconnect registered a new connection. The
 *   old connection's subscriptions went with it: subscribe again.
 * - `session_ended` ({@link SessionEndedEvent}) — the session is over and the
 *   user has to sign in again. The device id is kept; the transport is closed.
 * - `request_completed` ({@link RequestOutcomeEvent}) — a create, update or
 *   delete went through, and its subscribers were told: every item of it, or
 *   some.
 * - `request_failed` ({@link RequestOutcomeEvent}) — all or some of its items
 *   failed, and weren't applied. The log lines say why.
 * - `error` — a background operation failed.
 *
 * The two request events come only for a write sent while a transport
 * connection was registered, and only while it stays open. Each fires at most
 * once per request, possibly before the write's command resolves. When some
 * items went through and some failed, both fire, in either order.
 */
export class NexxusClient extends EventEmitter {
  /**
   * The SDK's logger, shared by every client in the process and by the SDK's
   * own classes. Logs to stdout/console by default; attach more transports
   * (file, remote shipping, …) here as needed for your environment.
   *
   * Created when the SDK loads, so it exists before any client does. A
   * client's `logging` config sets its level and format; with several clients
   * in one process, the last one constructed with a `logging` config decides.
   *
   * SDK classes that log through it import this module, which imports them
   * back, so they read it inside methods only: at their module top level or
   * in a static initializer it may not be defined yet.
   */
  public static readonly logger: Logger<ILogObj> = createLogger();

  /** Fraction of an access token's lifetime after which it is refreshed. */
  private static readonly REFRESH_AT = 0.9;

  /**
   * Waits between attempts when a refresh cannot reach the server. Short on
   * purpose: a network failure can hide a response lost after the server had
   * already rotated the token, and the old token is only accepted for about ten
   * seconds after that — a retry has to land inside that window.
   */
  private static readonly NETWORK_RETRY_DELAYS_MS = [ 1000, 3000 ];

  /** How long to wait before trying again after a scheduled refresh fails. */
  private static readonly RETRY_AFTER_FAILURE_MS = 30_000;

  /** `setTimeout` treats a longer delay as zero. */
  private static readonly MAX_TIMER_MS = 2 ** 31 - 1;

  /** Close code the transport uses when the device's session was ended by logout. */
  private static readonly CLOSE_LOGGED_OUT = 4001;

  /**
   * Close code for a connection evicted because its device went over the
   * application's connection cap. Never reconnected: the new connection would
   * evict the device's next-oldest in turn.
   */
  private static readonly CLOSE_EVICTED = 4003;

  /**
   * Close code for a frame from the client over the transport's size limit —
   * in practice an access token grown with the user's `details`. Never
   * reconnected: the next connection would send the same token.
   */
  private static readonly CLOSE_MESSAGE_TOO_BIG = 1009;

  /** Close code for a server instance that can't take connections right now. */
  private static readonly CLOSE_TRY_AGAIN_LATER = 1013;

  /** Wait before each automatic reconnect attempt. */
  private static readonly RECONNECT_DELAY_MS = 2_000;

  /** Limit on one reconnect attempt: opening the socket and registering on it. */
  private static readonly RECONNECT_ATTEMPT_TIMEOUT_MS = 2_000;

  /** Longest wait between attempts, reached by doubling after consecutive `1013`s. */
  private static readonly RECONNECT_MAX_DELAY_MS = 30_000;

  /**
   * The limit on any request made under the session lock that sets none of its
   * own — sign-in, registration, device registration, logout. A request that
   * hung would otherwise hold the lock, and with it every other session change
   * (refreshes included), until the platform gave up on the connection.
   *
   * Generous on purpose. These requests are not retried, and a registration
   * that times out after the server did create the account leaves the client
   * without it: trying again then fails with `UserAlreadyExistsException`. The
   * longer the limit, the rarer that is; this one still bounds the lock.
   * Refresh keeps its own, shorter limit, fitted to the window in which the
   * server accepts the previous refresh token.
   */
  private static readonly SESSION_REQUEST_TIMEOUT_MS = 15_000;

  /**
   * How many reported writes are remembered, to drop the server's repeats of
   * their frames. Repeats come soon after the first.
   */
  private static readonly REPORTED_REQUESTS_KEPT = 100;

  private config: NexxusClientConfig;
  private httpHandler: HttpHandler;
  private channels: Map<string, Channel> = new Map();
  private wsClient: WsClient | null = null;

  private readonly store: IdentityStore;
  /**
   * The hot copy of what the store holds. The store is the durable record;
   * this is what every request reads, so a send does not pay for a disk or
   * `localStorage` round trip.
   */
  private identity?: StoredIdentity;
  /** In-flight first load, memoized so concurrent sends share one read. */
  private identityLoad?: Promise<StoredIdentity>;

  /** The refresh in progress, which every concurrent caller joins. */
  private refreshing?: Promise<void>;
  private refreshTimer?: ReturnType<typeof setTimeout>;
  private readonly stopWatchingStore: () => void;
  private readonly stopWatchingVisibility?: () => void;
  private closed = false;

  /**
   * The access token the live connection runs on — the one it registered with,
   * or the last one moved onto it. Unset while no connection is registered.
   */
  private transportToken?: string;
  /**
   * The id the worker gave the live connection when it registered. Its
   * subscriptions are made and removed under it. Unset while no connection is
   * registered.
   */
  private connectionId?: string;
  /**
   * A registered connection that closed without this client closing it — the
   * server or the network did. Named in the next `register` as
   * `previousConnectionId`, so the server ends it at once rather than holding
   * it, subscriptions and all, until it notices.
   */
  private lostConnectionId?: string;

  /** The wait before the next reconnect attempt, while one is pending. */
  private reconnectTimer?: ReturnType<typeof setTimeout>;
  /** Cancels the reconnect attempt under way. */
  private reconnectAbort?: AbortController;
  /** Attempts scheduled since the connection was lost. */
  private reconnectAttempt = 0;
  /** The wait before the next attempt; grows only over consecutive `1013`s. */
  private reconnectDelayMs = NexxusClient.RECONNECT_DELAY_MS;

  /**
   * The writes already reported, oldest first, each with the events reported
   * for it; at most {@link REPORTED_REQUESTS_KEPT}.
   */
  private readonly reportedRequests = new Map<string, Set<RequestOutcomeName>>();

  constructor(config: NexxusClientConfig) {
    super();

    this.config = { ...config };

    if (this.config.logging) {
      configureLogger(NexxusClient.logger, this.config.logging);
    }

    this.httpHandler = new HttpHandler();
    // Throws on Node when none was given, rather than silently running without
    // persistence — which costs a device record per process.
    this.store = this.config.store ?? createDefaultStore();

    if (!this.store.isPersistent()) {
      NexxusClient.logger.warn(
        'Identity store is not persistent — this client will register a new device on every run.',
        { label: 'identity' }
      );
    }

    // Another tab signing in, refreshing or logging out rewrites the shared
    // record. Following it keeps this tab from ever presenting a refresh token
    // that has been replaced — which the server treats as theft.
    this.stopWatchingStore = this.store.onChange(this.config.appId, stored => this.adopt(stored ?? {}));
    this.stopWatchingVisibility = this.watchVisibility();

    if (this.config.transportUri) {
      this.wsClient = new WsClient({ url: this.config.transportUri});
      this.wsClient.on('closed', (event: TransportDisconnect, closedByClient: boolean) => this.onTransportClosed(event, closedByClient));
      this.wsClient.on('transport_error', (error: TransportErrorData) => this.onTransportError(error));
      this.wsClient.on('token_refreshed', () => {
        NexxusClient.logger.debug('transport: now running on the refreshed access token', { label: 'transport' });
      });
      this.wsClient.on('request_completed', (completed: TransportRequestCompletedData) => this.onRequestCompleted(completed));
      this.wsClient.on('request_failed', (failed: TransportRequestFailedData) => this.onRequestFailed(failed));
    }
  }

  /**
   * Open the realtime transport and claim this client's device on it.
   *
   * Needs a token, not a device id: the worker reads the device out of the
   * verified claims. So authenticate — or, on an application without
   * authentication, register a device — before calling this.
   *
   * Once registered, the connection is moved onto every newer access token the
   * client gets, so it keeps going across refreshes without reconnecting. If
   * the server or the network drops it later, the client reconnects on its own
   * (see `reconnected`); this call takes over from a reconnect under way.
   *
   * @throws {NexxusTransportError} when the worker refuses the registration.
   *   If it refused because the session is over, `session_ended` fires too.
   * @throws {NexxusTransportClosedError} when the connection closes before the
   *   worker answers — `1013` means try again later.
   * @throws {Error} when the socket fails to open. A browser keeps the reason
   *   to its console, so there the message only names the address.
   */
  public async initTransport(): Promise<void> {
    if (!this.wsClient) {
      return;
    }

    this.stopReconnecting();

    await this.prepareTransport();
    await this.openTransport();

    this.emit('connected');
  }

  /**
   * Close the realtime transport, and stop reconnecting. `disconnected` fires
   * once it has closed.
   */
  public disconnectTransport(): void {
    this.stopReconnecting();
    this.wsClient?.disconnect();
  }

  /**
   * Release everything the client holds open: the transport, the refresh
   * schedule, and the identity store. A Node process will not exit while the
   * store's handle is open, so call this before expecting one to.
   *
   * A closed client emits nothing further — not even `disconnected` for the
   * connection this closes.
   */
  public async close(): Promise<void> {
    this.closed = true;
    this.cancelScheduledRefresh();
    this.stopWatchingStore();
    this.stopWatchingVisibility?.();
    this.disconnectTransport();

    await this.store.close();
  }

  /**
   * Executes a command against the Nexxus API.
   *
   * A command that sends the access token gets one that isn't past due, and if
   * the server still refuses it as expired, the client refreshes and retries
   * the command once. Commands that change the session — sign-in, registration,
   * refresh, logout — run under the session lock, one at a time per device.
   *
   * @param command - Command instance to execute
   * @returns Typed command output
   */
  public async send<TInput, TOutput>(command: Command<TInput, TOutput>): Promise<TOutput> {
    if (command.authEnabled()) {
      await this.ensureFresh();
    }

    const sentToken = (await this.loadIdentity()).token;

    try {
      return await this.dispatch(command);
    } catch (error) {
      // The one refusal a client can resolve itself.
      if (!command.authEnabled() || !NexxusClient.isErrorNamed(error, 'UserTokenExpiredException') || !this.identity?.refreshToken) {
        throw error;
      }

      await this.refresh(sentToken);

      return this.dispatch(command);
    }
  }

  /**
   * What the client currently knows about itself — its device, tokens and user.
   *
   * A copy: mutating it changes nothing. Use {@link setIdentity} to write.
   */
  public async getIdentity(): Promise<Readonly<StoredIdentity>> {
    return { ...await this.loadIdentity() };
  }

  /**
   * Write into the stored identity by hand.
   *
   * Rarely needed — every route that issues a token already feeds this
   * automatically. It exists for a token obtained out of band, such as one
   * handed over from a server-rendered page.
   *
   * A patch: a value sets a field, `null` removes it, and a field left out (or
   * `undefined`) keeps its stored value.
   *
   * Setting `token` stamps `receivedAt` with the current time, since the refresh
   * is scheduled from it. Pass `receivedAt` too if the token is not fresh.
   */
  public async setIdentity(patch: StoredIdentityPatch): Promise<void> {
    await this.withSessionLock(() => this.applyIdentity(patch));
  }

  /**
   * Forget everything, device included.
   *
   * The next authentication then registers a **new device** — there is no
   * stored id left to hint with. To sign out but keep the device, use
   * {@link logout}.
   *
   * Closes the transport too: its connection was registered with the session
   * being forgotten.
   */
  public async clearIdentity(): Promise<void> {
    await this.withSessionLock(async () => {
      await this.store.clear(this.config.appId);
      this.setCached({});
    });
  }

  /**
   * Refresh the session now instead of waiting for the schedule.
   *
   * Rarely needed — the client refreshes on its own before the access token
   * expires. Use it when you want fresh claims sooner: after
   * `UpdateUserCommand`, say, since a new access token carries the user as
   * currently stored. If another tab refreshes first, its result is used.
   */
  public async refreshSession(): Promise<void> {
    const { token, refreshToken } = await this.loadIdentity();

    if (!refreshToken) {
      throw new Error('No session to refresh — sign in first.');
    }

    await this.refresh(token);
  }

  /**
   * Sign out: end the session on the server, drop both tokens here, keep the
   * device, and close the transport. Emits `session_ended`.
   *
   * The tokens are dropped even when the server can't be reached — the user
   * asked to be signed out, and a failed request must not leave the session
   * usable on this machine. The error is rethrown afterwards, since the session
   * may then live on server-side until it expires.
   */
  public async logout(): Promise<void> {
    let hadSession = false;
    let failure: unknown;

    await this.withSessionLock(async () => {
      const { token, refreshToken } = await this.loadIdentity();

      hadSession = token !== undefined || refreshToken !== undefined;

      try {
        if (refreshToken) {
          await this.execute(new LogoutCommand({}));
        }
      } catch (error) {
        failure = error;
      }

      // Closes the transport too: see setCached.
      await this.applyIdentity({ token: null, refreshToken: null });
    });

    if (hadSession) {
      this.emit('session_ended', { reason: 'logged_out' } satisfies SessionEndedEvent);
    }

    if (failure) {
      throw failure;
    }
  }

  public getChannel(channelId: string): ReadonlyChannel | undefined {
    return this.channels.get(channelId);
  }

  public getChannels(): Iterable<ReadonlyChannel> {
    return this.channels.values();
  }

  // --- requests ------------------------------------------------------------

  /**
   * Send a command: under the session lock if it changes the session,
   * otherwise directly.
   */
  private dispatch<TInput, TOutput>(command: Command<TInput, TOutput>): Promise<TOutput> {
    return NexxusClient.changesSession(command)
      ? this.withSessionLock(() => this.executeLocked(command))
      : this.execute(command);
  }

  /**
   * Whether a command changes the session — sign-in, registration, refresh,
   * logout. Exactly the commands that implement `extractIdentity`, and exactly
   * the ones that run under the session lock.
   */
  private static changesSession<TInput, TOutput>(command: Command<TInput, TOutput>): boolean {
    return command.extractIdentity !== undefined;
  }

  /**
   * Execute a command that changes the session; the caller holds the lock.
   *
   * A refused refresh token means the session is over, whichever path found
   * out — so the tokens are dropped here, once, rather than at each caller.
   */
  private async executeLocked<TInput, TOutput>(command: Command<TInput, TOutput>): Promise<TOutput> {
    try {
      return await this.execute(command);
    } catch (error) {
      if (NexxusClient.isErrorNamed(error, 'InvalidRefreshTokenException')) {
        await this.endSessionLocked('refresh_rejected');
      }

      throw error;
    }
  }

  /** One round trip: build the request, send it, and take in what came back. */
  private async execute<TInput, TOutput>(command: Command<TInput, TOutput>): Promise<TOutput> {
    // Taken first: a request that needs a connection, with none to name, is
    // refused before it is built, let alone sent. One that only names it, a
    // write, goes without while none is registered.
    const connection = command.connection();
    const connectionId = connection === 'required' ? this.registeredConnectionId()
      : connection === 'optional' ? this.connectionId
      : undefined;
    const identity = await this.loadIdentity();
    const requestConfig = command.resolveRequest({ config: this.config, identity });

    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
      'nxx-app-id': this.config.appId,
      ...requestConfig.headers,
    };

    // No device header: the device is a signed claim inside the token, and a
    // header asserting one would be ignored.
    if (identity.token && command.authEnabled()) {
      headers['Authorization'] = `Bearer ${identity.token}`;
    }

    if (connectionId !== undefined) {
      headers['nxx-connection-id'] = connectionId;
    }

    const request = {
      method: requestConfig.method,
      path: `${this.config.baseUrl}${requestConfig.path}`,
      headers,
      body: requestConfig.body ? JSON.stringify(requestConfig.body) : undefined,
      // A request made under the session lock is always bounded; a command's
      // own limit (refresh's shorter one) takes precedence.
      timeoutMs: command.timeoutMs()
        ?? (NexxusClient.changesSession(command) ? NexxusClient.SESSION_REQUEST_TIMEOUT_MS : undefined),
    };

    const response = await this.httpHandler.handle(request);
    const parsedBody = response.body ? JSON.parse(response.body) : {};

    // Before parseResponse, so a command that throws while shaping its output
    // still leaves the client holding the token it was just issued.
    const learned = command.extractIdentity?.(parsedBody);

    if (learned) {
      await this.applyIdentity(learned);
    }

    const released = command.releasedChannel?.(parsedBody);

    if (released) {
      this.channels.delete(released);
    }

    const result = command.parseResponse(parsedBody);

    if (result instanceof Channel) {
      result.setCountExecutor((query) => this.send(new CountCommand(query)));
      this.channels.set(result.getName(), result);
    }

    return result;
  }

  // --- identity ------------------------------------------------------------

  /**
   * Read the stored record once, then serve it from memory.
   *
   * The promise is memoized rather than the value, so several sends racing on
   * a cold client share a single read instead of each starting their own.
   */
  private loadIdentity(): Promise<StoredIdentity> {
    if (this.identity) {
      return Promise.resolve(this.identity);
    }

    if (!this.identityLoad) {
      this.identityLoad = this.store.load(this.config.appId).then(stored => {
        // Only if nothing newer arrived — another tab's write — while reading.
        // `{}` rather than null for a first run, so callers can read
        // `identity.deviceId` without a guard.
        if (!this.identity) {
          this.setCached(stored ?? {});
        }

        return this.identity!;
      });
    }

    return this.identityLoad;
  }

  /**
   * Replace the cached record. The one place it changes, so the refresh
   * schedule and the live connection always follow the token actually held —
   * whether this client refreshed it, another tab did, or a sign-in replaced it.
   *
   * Losing the token closes the transport. However it went — a logout, a
   * refused refresh, another tab, a cleared identity — the session is over
   * here, and its connection must not go on delivering its events.
   */
  private setCached(identity: StoredIdentity): void {
    const previousToken = this.identity?.token;

    this.identity = identity;
    this.scheduleRefresh();

    if (identity.token !== undefined && identity.token !== previousToken) {
      this.moveTransportOnto(identity.token);
    } else if (identity.token === undefined && previousToken !== undefined) {
      this.disconnectTransport();
    }
  }

  /**
   * Take on the record as it stands in the store — because another holder
   * wrote it, or at the start of a locked operation. If that holder ended the
   * session, this client's session is over too.
   */
  private adopt(stored: StoredIdentity): void {
    const hadSession = this.identity?.refreshToken !== undefined;

    this.setCached(stored);

    if (hadSession && stored.refreshToken === undefined) {
      this.emit('session_ended', { reason: 'ended_elsewhere' } satisfies SessionEndedEvent);
    }
  }

  /**
   * Fold what a response taught us into the cached record and persist it. The
   * caller holds the session lock.
   *
   * Both halves go through `IdentityStore.merge`, so the copy in memory and the
   * copy on disk can't disagree about what a missing field means.
   */
  private async applyIdentity(learned: StoredIdentityPatch): Promise<void> {
    const patch = NexxusClient.stampTokenAge(learned);

    this.setCached(IdentityStore.merge(await this.loadIdentity(), patch));

    await this.store.save(this.config.appId, patch);
  }

  /**
   * Keep `receivedAt` describing the access token it sits beside: a new token
   * is stamped with the local time it arrived, and removing the token removes
   * its age with it.
   *
   * Done here, where every token arrives — sign-in, registration, refresh, or
   * one set by hand — so none of those paths can forget it. A patch that sets
   * `receivedAt` itself is left alone.
   */
  private static stampTokenAge(patch: StoredIdentityPatch): StoredIdentityPatch {
    if (patch.token === undefined || patch.receivedAt !== undefined) {
      return patch;
    }

    return { ...patch, receivedAt: patch.token === null ? null : NexxusClient.nowSeconds() };
  }

  // --- session -------------------------------------------------------------

  /**
   * Run `fn` holding the store's session lock, after catching up with whatever
   * another holder wrote while this one waited for it.
   *
   * Everything that changes the session goes through here — refreshes,
   * sign-ins, registrations, logout, identity written by hand — so they happen
   * one at a time per device, each starting from the record as it really is.
   */
  private withSessionLock<T>(fn: () => Promise<T>): Promise<T> {
    return this.store.lock(this.config.appId, async () => {
      this.adopt((await this.store.load(this.config.appId)) ?? {});

      return fn();
    });
  }

  /**
   * Make sure `stale` is replaced by a newer access token.
   *
   * Concurrent callers share one refresh. Inside the lock, if the stored token
   * is no longer `stale`, another holder has already replaced it — the lock
   * adopted theirs on the way in — and no second refresh is sent.
   */
  private refresh(stale: string | undefined): Promise<void> {
    if (!this.refreshing) {
      this.refreshing = this.withSessionLock(() => this.refreshLocked(stale))
        .finally(() => {
          this.refreshing = undefined;
        });
    }

    return this.refreshing;
  }

  private async refreshLocked(stale: string | undefined): Promise<void> {
    const { token, refreshToken } = this.identity ?? {};

    if (token !== stale) {
      return;
    }

    if (!refreshToken) {
      throw new Error('No session to refresh — sign in first.');
    }

    for (let attempt = 0; ; attempt++) {
      try {
        await this.executeLocked(new RefreshCommand({}));

        return;
      } catch (error) {
        const wait = NexxusClient.NETWORK_RETRY_DELAYS_MS[attempt];

        // Only a failure to reach the server is retried, and only quickly. An
        // answer from the server — a refusal included — is final.
        if (!NexxusClient.isNetworkError(error) || wait === undefined) {
          throw error;
        }

        await new Promise(resolve => setTimeout(resolve, wait));
      }
    }
  }

  /**
   * Drop both tokens — closing the transport with them — keep the device, and
   * say so. The caller holds the lock.
   */
  private async endSessionLocked(reason: SessionEndReason): Promise<void> {
    await this.applyIdentity({ token: null, refreshToken: null });

    this.emit('session_ended', { reason } satisfies SessionEndedEvent);
  }

  /**
   * End the session from outside the lock — if there is still one to end. A
   * logout this client made itself is also reported back by the transport, and
   * by then there is nothing left, so it is not announced twice.
   */
  private endSession(reason: SessionEndReason): Promise<void> {
    return this.withSessionLock(async () => {
      const { token, refreshToken } = this.identity ?? {};

      if (token !== undefined || refreshToken !== undefined) {
        await this.endSessionLocked(reason);
      }
    });
  }

  /**
   * Make sure the access token about to be sent is not past due.
   *
   * Past its refresh point but still valid, the refresh runs alongside and the
   * request goes out with the current token — the usual case after a timer ran
   * late. Past expiry, the request waits, since it would only be refused; with
   * `waitIfDue` it waits from the refresh point already.
   */
  private async ensureFresh(waitIfDue = false): Promise<void> {
    const identity = await this.loadIdentity();
    const timing = NexxusClient.tokenTiming(identity);
    const now = NexxusClient.nowSeconds();

    if (!timing || now < timing.refreshAt) {
      return;
    }

    const refreshing = this.refresh(identity.token);

    if (waitIfDue || now >= timing.expiresAt) {
      await refreshing;
    } else {
      refreshing.catch(error => this.logRefreshFailure(error));
    }
  }

  /** Arm the timer for the held token's refresh point, or after `delayMs`. */
  private scheduleRefresh(delayMs?: number): void {
    this.cancelScheduledRefresh();

    if (this.closed) {
      return;
    }

    let wait = delayMs;

    if (wait === undefined) {
      const timing = NexxusClient.tokenTiming(this.identity);

      if (!timing) {
        return;
      }

      wait = (timing.refreshAt - NexxusClient.nowSeconds()) * 1000;
    }

    const timer = setTimeout(() => this.onRefreshDue(), Math.min(Math.max(wait, 0), NexxusClient.MAX_TIMER_MS));

    // Never keep a Node process alive just to refresh a token nobody is using.
    (timer as { unref?: () => void }).unref?.();

    this.refreshTimer = timer;
  }

  private cancelScheduledRefresh(): void {
    if (this.refreshTimer !== undefined) {
      clearTimeout(this.refreshTimer);
      this.refreshTimer = undefined;
    }
  }

  private onRefreshDue(): void {
    this.refreshTimer = undefined;

    this.refresh(this.identity?.token).catch(error => {
      this.logRefreshFailure(error);

      // Still signed in means the failure was transient: try again soon, while
      // the current token has life left. A refused session has no tokens left
      // to schedule, and ends here.
      if (this.identity?.refreshToken !== undefined) {
        this.scheduleRefresh(NexxusClient.RETRY_AFTER_FAILURE_MS);
      }
    });
  }

  private logRefreshFailure(error: unknown): void {
    NexxusClient.logger.warn('session: refresh failed', {
      label: 'session',
      error: error instanceof Error ? `${error.name}: ${error.message}` : String(error),
    });
  }

  /**
   * In a browser, check the schedule whenever the page becomes visible again.
   * Background tabs and sleep delay timers, so a refresh can be overdue by the
   * time the user comes back.
   */
  private watchVisibility(): (() => void) | undefined {
    if (typeof document === 'undefined' || typeof document.addEventListener !== 'function') {
      return undefined;
    }

    const onVisibilityChange = () => {
      if (document.visibilityState === 'visible') {
        this.ensureFresh().catch(error => this.logRefreshFailure(error));
      }
    };

    document.addEventListener('visibilitychange', onVisibilityChange);

    return () => document.removeEventListener('visibilitychange', onVisibilityChange);
  }

  /**
   * When the held access token is due for refresh and when it expires, in
   * local UNIX seconds — or `null` when there is nothing to schedule: no
   * token, no refresh token to renew it with, or a token that isn't a readable
   * JWT.
   *
   * Measured from when the token arrived, using the token's own lifetime
   * (`exp − iat`). Never `exp` against the local clock: device clocks drift.
   */
  private static tokenTiming(identity: StoredIdentity | undefined): { refreshAt: number; expiresAt: number } | null {
    if (!identity?.token || !identity.refreshToken) {
      return null;
    }

    const lifetime = NexxusClient.tokenLifetime(identity.token);

    if (lifetime === null) {
      return null;
    }

    // An unknown arrival time means an unknown age. Treating the token as
    // expired costs one refresh; guessing could cost a refused request.
    const receivedAt = identity.receivedAt ?? 0;

    return {
      refreshAt: receivedAt + NexxusClient.REFRESH_AT * lifetime,
      expiresAt: receivedAt + lifetime,
    };
  }

  /**
   * A JWT's payload, or `null` if the token isn't one. Decoded, not verified:
   * the client only uses it to decide *when* to do something, and the server
   * verifies every token it is handed.
   */
  private static tokenClaims(token: string): Record<string, unknown> | null {
    const payload = token.split('.')[1];

    if (!payload) {
      return null;
    }

    try {
      const base64 = payload.replace(/-/g, '+').replace(/_/g, '/');
      const binary = atob(base64.padEnd(base64.length + (4 - base64.length % 4) % 4, '='));
      const claims: unknown = JSON.parse(new TextDecoder().decode(Uint8Array.from(binary, char => char.charCodeAt(0))));

      return claims !== null && typeof claims === 'object' ? claims as Record<string, unknown> : null;
    } catch {
      return null;
    }
  }

  /** A JWT's `exp − iat`, in seconds, or `null` if it can't be read. */
  private static tokenLifetime(token: string): number | null {
    const claims = NexxusClient.tokenClaims(token);

    if (typeof claims?.exp !== 'number' || typeof claims.iat !== 'number') {
      return null;
    }

    const lifetime = claims.exp - claims.iat;

    return lifetime > 0 ? lifetime : null;
  }

  /**
   * Whether two tokens name the same device. One that can't be read gets the
   * benefit of the doubt: the worker has the final word, and refuses a token
   * for another device without dropping the connection.
   */
  private static sameDevice(a: string, b: string): boolean {
    const deviceA = NexxusClient.tokenClaims(a)?.deviceId;
    const deviceB = NexxusClient.tokenClaims(b)?.deviceId;

    return deviceA === undefined || deviceB === undefined || deviceA === deviceB;
  }

  private static nowSeconds(): number {
    return Math.floor(Date.now() / 1000);
  }

  private static isErrorNamed(error: unknown, name: string): boolean {
    return error instanceof NexxusError && error.name === name;
  }

  /** The request never completed, or ran out of time — see `HttpHandler`. */
  private static isNetworkError(error: unknown): boolean {
    return error instanceof NexxusError && error.statusCode === 0;
  }

  // --- transport -----------------------------------------------------------

  /**
   * Make sure there is a token to register with, and that it has life left in
   * it: one restored from storage may be past due, and the worker refuses an
   * expired one.
   */
  private async prepareTransport(): Promise<void> {
    await this.ensureFresh(true);

    if (!(await this.loadIdentity()).token) {
      throw new Error(
        'A token is required before initializing the transport. Authenticate, or register a device on an application without authentication.'
      );
    }
  }

  /**
   * Open the socket and register this client's device on it. Aborting `signal`
   * stops wherever this has got to, and closes the socket.
   */
  private async openTransport(signal?: AbortSignal): Promise<void> {
    const ws = this.wsClient!;
    const closeSocket = () => ws.disconnect();

    signal?.addEventListener('abort', closeSocket, { once: true });

    try {
      const opening = (async () => {
        await ws.connect(this.handleChannelMessage.bind(this));
        await this.registerTransport(signal);
      })();

      await (signal ? Promise.race([opening, NexxusClient.whenAborted(signal)]) : opening);
    } catch (error) {
      // A connection whose device isn't registered receives nothing. An aborted
      // one is closed already — and closing again now could hit the socket of
      // whoever aborted it to connect themselves.
      if (!signal?.aborted) {
        ws.disconnect();
      }

      throw error;
    } finally {
      signal?.removeEventListener('abort', closeSocket);
    }
  }

  /** A promise that rejects with the signal's reason once it aborts. */
  private static whenAborted(signal: AbortSignal): Promise<never> {
    return new Promise((_, reject) => {
      if (signal.aborted) {
        reject(signal.reason);

        return;
      }

      signal.addEventListener('abort', () => reject(signal.reason), { once: true });
    });
  }

  /**
   * Claim this client's device on the open connection and wait for the verdict.
   *
   * A token that expired on the way is refreshed and the device registered
   * again, once — on the same connection, which stays open. A session the
   * worker says is over, or a device that no longer exists, ends the session
   * here too: no refresh can fix either.
   */
  private async registerTransport(signal?: AbortSignal): Promise<void> {
    for (let attempt = 0; ; attempt++) {
      // An abandoned registration must not go on to register on a socket that
      // is no longer its own.
      signal?.throwIfAborted();

      const { token } = await this.loadIdentity();

      if (!token) {
        throw new Error('No token to register the transport with — sign in again.');
      }

      try {
        const { connectionId } = await this.awaitRegistration(token, signal);

        this.transportToken = token;
        this.connectionId = connectionId;
        // Ended server-side as part of this registration.
        this.lostConnectionId = undefined;

        return;
      } catch (error) {
        if (!(error instanceof NexxusTransportError)) {
          throw error;
        }

        if (error.code === 'TOKEN_EXPIRED' && attempt === 0) {
          await this.refresh(token);

          continue;
        }

        if (error.code === 'SESSION_ENDED' || error.code === 'DEVICE_NOT_FOUND') {
          await this.endSession('transport_rejected');
        }

        throw error;
      }
    }
  }

  /**
   * The registered connection's id, for a command about its subscriptions.
   * Without one there is nothing for the server to attach them to, so the
   * command is refused here rather than sent to be refused with a `400`.
   */
  private registeredConnectionId(): string {
    if (this.connectionId === undefined) {
      throw new Error(
        'No transport connection is registered — call initTransport() first. Subscriptions belong to a connection, and end when it closes.'
      );
    }

    return this.connectionId;
  }

  /**
   * Send `register` and settle on the worker's verdict: its ack, carrying the
   * connection's id, or the refusal. A refusal arrives as an error frame rather
   * than a failed ack, and the connection can also close first — every outcome
   * is listened for before the frame goes out, so none can race ahead or leave
   * this waiting forever. Aborting `signal` stops the wait, and stops listening.
   */
  private awaitRegistration(token: string, signal?: AbortSignal): Promise<TransportRegisterAck> {
    const ws = this.wsClient!;

    return new Promise<TransportRegisterAck>((resolve, reject) => {
      if (signal?.aborted) {
        reject(signal.reason);

        return;
      }

      const settle = () => {
        ws.off('registered', onRegistered);
        ws.off('transport_error', onError);
        ws.off('closed', onClosed);
        signal?.removeEventListener('abort', onAbort);
      };
      const onRegistered = (ack: TransportRegisterAck) => {
        settle();
        resolve(ack);
      };
      const onError = (error: TransportErrorData) => {
        settle();
        reject(new NexxusTransportError(error));
      };
      const onClosed = (event: TransportDisconnect) => {
        settle();
        reject(new NexxusTransportClosedError(event));
      };
      const onAbort = () => {
        settle();
        reject(signal!.reason);
      };

      ws.on('registered', onRegistered);
      ws.on('transport_error', onError);
      ws.on('closed', onClosed);
      signal?.addEventListener('abort', onAbort, { once: true });

      try {
        ws.register(token, this.lostConnectionId);
      } catch (error) {
        // Closing already: a server instance that can't take connections closes
        // a new socket as soon as it opens. Its close code is what to report —
        // still to come while the socket is closing, or just in.
        if (ws.isClosing()) {
          return;
        }

        settle();

        const closed = ws.getLastClose();

        reject(closed ? new NexxusTransportClosedError(closed) : error);
      }
    });
  }

  /**
   * Move the live connection onto a newer access token, so it keeps going past
   * the old one's expiry without reconnecting.
   *
   * Only onto a token for the same device. After registering a new device the
   * connection still belongs to the previous one, and the worker would refuse
   * the new device's token.
   */
  private moveTransportOnto(token: string): void {
    const current = this.transportToken;

    if (!this.wsClient || current === undefined || token === current) {
      return;
    }

    if (!NexxusClient.sameDevice(token, current)) {
      NexxusClient.logger.debug('transport: the new token names another device; the connection keeps its registration', { label: 'transport' });

      return;
    }

    try {
      this.wsClient.refreshAccessToken(token);
      this.transportToken = token;
    } catch (error) {
      NexxusClient.logger.warn('transport: could not send the refreshed access token', {
        label: 'transport',
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  /**
   * An error frame on a registered connection — in practice, a refused
   * `refresh_access_token`. The connection keeps running on the token it had
   * until that one expires, so it is worth a warning rather than an action.
   * Refusals of `register` are handled where registration waits for them.
   */
  private onTransportError(error: TransportErrorData): void {
    if (this.transportToken === undefined) {
      return;
    }

    NexxusClient.logger.warn('transport: frame refused', { label: 'transport', code: error.code, error: error.message });
  }

  /**
   * The connection closed, from either end. Its subscriptions closed with it.
   * A registered connection the client didn't close itself is remembered, for
   * the next registration to end — and reconnected, unless the close says not
   * to come back.
   *
   * A logout close (4001) ends the session here too — unless this client's own
   * logout already did, in which case there is nothing left to end.
   */
  private onTransportClosed(event: TransportDisconnect, closedByClient: boolean): void {
    const wasRegistered = this.transportToken !== undefined;

    if (wasRegistered && !closedByClient) {
      this.lostConnectionId = this.connectionId;
    }

    this.transportToken = undefined;
    this.connectionId = undefined;

    // A connection that never registered was never announced as connected, and
    // a closed client announces nothing: this close is the one `close()` began.
    if (!wasRegistered || this.closed) {
      return;
    }

    const willReconnect = !closedByClient && this.reconnectsAfter(event.code);

    this.emit('disconnected', { ...event, willReconnect } satisfies DisconnectedEvent);

    if (event.code === NexxusClient.CLOSE_LOGGED_OUT) {
      this.endSession('logged_out').catch(error => {
        NexxusClient.logger.warn('transport: could not end the session after a logout close', {
          label: 'transport',
          error: error instanceof Error ? error.message : String(error),
        });
      });
    }

    if (willReconnect) {
      this.stopReconnecting();
      this.scheduleReconnect();
    }
  }

  /**
   * Whether a connection the server or the network closed with `code` is
   * reconnected. Not after a logout, which ended the session; nor after an
   * eviction: the new connection would evict the device's next-oldest in turn,
   * and the connections of one device would take turns evicting each other;
   * nor after a frame too large, since the next connection would send the
   * same token.
   */
  private reconnectsAfter(code: number): boolean {
    return this.config.reconnect !== false
      && code !== NexxusClient.CLOSE_LOGGED_OUT
      && code !== NexxusClient.CLOSE_EVICTED
      && code !== NexxusClient.CLOSE_MESSAGE_TOO_BIG;
  }

  /**
   * Wait, then make the next reconnect attempt. The timer is not unref'd: while
   * the client is reconnecting, it keeps a Node process alive the way the open
   * socket did.
   */
  private scheduleReconnect(): void {
    const delayMs = this.reconnectDelayMs;

    this.reconnectAttempt++;
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = undefined;
      this.attemptReconnect().catch(error => {
        NexxusClient.logger.error('transport: reconnecting failed', {
          label: 'transport',
          error: error instanceof Error ? error.message : String(error),
        });
      });
    }, delayMs);

    this.emit('reconnecting', { attempt: this.reconnectAttempt, delayMs } satisfies ReconnectingEvent);
  }

  /**
   * One reconnect attempt: what `initTransport()` does, with the open-and-
   * register part limited in time. The limit starts once the token is fresh,
   * because a refresh has a limit of its own.
   */
  private async attemptReconnect(): Promise<void> {
    const attempt = new AbortController();

    this.reconnectAbort = attempt;

    try {
      await this.prepareTransport();
      attempt.signal.throwIfAborted();

      const timer = setTimeout(() => attempt.abort(new NexxusError({
        name: 'TimeoutError',
        message: `The reconnect attempt timed out after ${NexxusClient.RECONNECT_ATTEMPT_TIMEOUT_MS} ms`,
        statusCode: 0,
      })), NexxusClient.RECONNECT_ATTEMPT_TIMEOUT_MS);

      try {
        await this.openTransport(attempt.signal);
      } finally {
        clearTimeout(timer);
      }
    } catch (error) {
      // Stopped: the app took over, or the client closed. Theirs to go on from.
      if (this.reconnectAbort !== attempt) {
        return;
      }

      this.reconnectAbort = undefined;
      this.afterFailedReconnect(error);

      return;
    }

    // Stopped just as it registered: whoever stopped it decides what's next.
    if (this.reconnectAbort !== attempt) {
      return;
    }

    this.reconnectAbort = undefined;
    this.reconnectAttempt = 0;
    this.reconnectDelayMs = NexxusClient.RECONNECT_DELAY_MS;
    this.emit('reconnected');
  }

  /**
   * After a failed attempt, try again later — or stop, when the session ended
   * or the attempt closed with a code that is never reconnected.
   */
  private afterFailedReconnect(error: unknown): void {
    const closedWith = error instanceof NexxusTransportClosedError ? error.code : undefined;

    if (closedWith !== undefined && !this.reconnectsAfter(closedWith)) {
      const { code, reason } = error as NexxusTransportClosedError;

      this.stopReconnecting();
      this.emit('disconnected', { code, reason, willReconnect: false } satisfies DisconnectedEvent);

      return;
    }

    // No token means no session to register: a refusal ended it, or something
    // else did meanwhile — and `session_ended` has said so.
    if (this.identity?.token === undefined) {
      this.stopReconnecting();

      return;
    }

    NexxusClient.logger.debug('transport: reconnect attempt failed', {
      label: 'transport',
      attempt: this.reconnectAttempt,
      error: error instanceof Error ? error.message : String(error),
    });

    this.reconnectDelayMs = closedWith === NexxusClient.CLOSE_TRY_AGAIN_LATER
      ? Math.min(this.reconnectDelayMs * 2, NexxusClient.RECONNECT_MAX_DELAY_MS)
      : NexxusClient.RECONNECT_DELAY_MS;
    this.scheduleReconnect();
  }

  /** Cancel the pending attempt or the one under way, and start over next time. */
  private stopReconnecting(): void {
    const attempt = this.reconnectAbort;

    clearTimeout(this.reconnectTimer);
    this.reconnectTimer = undefined;
    this.reconnectAbort = undefined;
    this.reconnectAttempt = 0;
    this.reconnectDelayMs = NexxusClient.RECONNECT_DELAY_MS;

    attempt?.abort(new Error('Reconnecting was stopped'));
  }

  // --- write requests ------------------------------------------------------

  /**
   * A write that named this connection went through, every item of it or the
   * ones listed: say so, once.
   */
  private onRequestCompleted({ requestId }: TransportRequestCompletedData): void {
    if (this.isFirstReport(requestId, 'request_completed')) {
      this.emit('request_completed', { requestId } satisfies RequestOutcomeEvent);
    }
  }

  /**
   * A write that named this connection failed, every item of it or the ones
   * listed. The failure is reported once, and each failed item logged with the
   * server's message, which the event doesn't carry. `not_notified` isn't a
   * failure: those items went through, only their subscribers weren't told. So
   * it's logged, not reported, and a frame naming nothing else fires nothing.
   */
  private onRequestFailed(failed: TransportRequestFailedData): void {
    const { requestId } = failed;
    // Without `items`, the reason is every item's.
    const failures: (RequestFailure & { index?: number })[] = 'items' in failed ? failed.items : [ failed ];
    const unnotified = failures.filter(({ reason }) => reason === 'not_notified');
    const failedItems = failures.filter(({ reason }) => reason !== 'not_notified');

    for (const { index, message } of unnotified) {
      NexxusClient.logger.warn('request: went through, but its subscribers were not told', { label: 'request', requestId, index, error: message });
    }

    if (failedItems.length === 0 || !this.isFirstReport(requestId, 'request_failed')) {
      return;
    }

    for (const { index, reason, message } of failedItems) {
      NexxusClient.logger.warn('request: failed', { label: 'request', requestId, index, reason, error: message });
    }

    this.emit('request_failed', { requestId } satisfies RequestOutcomeEvent);
  }

  /**
   * Whether an event is news for the request, remembering it if so. The server
   * can send a frame more than once, so each event fires once per request; a
   * write whose items went different ways gets both. Repeats come soon after
   * the first, so the last {@link REPORTED_REQUESTS_KEPT} requests are enough.
   */
  private isFirstReport(requestId: string, event: RequestOutcomeName): boolean {
    const reported = this.reportedRequests.get(requestId);

    if (reported?.has(event)) {
      return false;
    }

    if (reported) {
      reported.add(event);

      return true;
    }

    this.reportedRequests.set(requestId, new Set([ event ]));

    if (this.reportedRequests.size > NexxusClient.REPORTED_REQUESTS_KEPT) {
      // A map keeps insertion order: the first is the oldest.
      const [ oldest ] = this.reportedRequests.keys();

      this.reportedRequests.delete(oldest);
    }

    return true;
  }

  // --- channels ------------------------------------------------------------

  /**
   * Route a model event to the channels it names. `requestId`, set on the
   * connection whose write made the change, goes with it to the channel's
   * event, through a resync too.
   */
  private handleChannelMessage(payload: TransportModelEventData): void {
    const { channels, requestId } = payload.metadata;

    switch (payload.event) {
      case 'model_created': {
        const { model } = payload;
        this.dispatchToChannels(channels, (channel) => channel.upsert(model, requestId));
        break;
      }

      case 'model_updated': {
        const { model, patches } = payload;
        this.dispatchToChannels(channels, (channel) => {
          const local = channel.get(model.id);

          if (!local) {
            // Not in our view slice — fetch the full current object rather
            // than guess.
            void this.resync(channel, model.type, model.id, 'not_in_channel', requestId);
          } else if (local.version === undefined) {
            // Held without a version to order this delta against, so fetch it
            // too. (A version-less copy was previously dropped here in silence:
            // `undefined + 1` is NaN, so every comparison below failed.)
            void this.resync(channel, model.type, model.id, 'no_version', requestId);
          } else if (model.version === local.version + 1) {
            if (!channel.applyPatches(model.id, patches, model.version, requestId)) {
              // A patch the copy can't follow exactly — an `append` to a field
              // with no value yet, say — so fetch the object instead.
              void this.resync(channel, model.type, model.id, 'patch_not_applied', requestId);
            }
          } else if (model.version > local.version + 1) {
            // Missed at least one update — resync instead of applying a stale delta.
            void this.resync(channel, model.type, model.id, 'version_gap', requestId);
          }
          // else: model.version <= local.version -> stale/duplicate, ignore.
        });
        break;
      }

      case 'model_deleted': {
        const { model } = payload;
        this.dispatchToChannels(channels, (channel) => channel.remove(model, requestId));
        break;
      }
    }
  }

  /**
   * Fetch the current full model and version-guarded-upsert it into the channel.
   * Used when an update can't be applied to the channel's copy; `reason` says
   * why ({@link ResyncReason}) and goes on the log lines. `requestId`, the
   * update's, goes on the channel's event.
   * Fire-and-forget: failures surface via the client 'error' event, and the next
   * update for the object re-triggers a resync, so it self-heals.
   */
  private async resync(channel: Channel, type: string, id: string, reason: ResyncReason, requestId?: string): Promise<void> {
    // NexxusClient.logger.debug('resync: fetching model', { label: 'resync', reason, type, id, channel: channel.getName() });

    try {
      const { data } = await this.send(new GetModelCommand({ id, type }));
      channel.upsert(data, requestId);
      NexxusClient.logger.debug('resync: upserted', { label: 'resync', reason, type, id, channel: channel.getName() });
    } catch (error) {
      NexxusClient.logger.error('resync: failed', { label: 'resync', reason, type, id, channel: channel.getName(), error: error instanceof Error ? error.message : String(error) });
      this.emit('error', error);
    }
  }

  /**
   * Runs `fn` for every locally-held channel whose key appears in the
   * server-provided list. Channels this client doesn't hold are ignored.
   */
  private dispatchToChannels(channelKeys: string[], fn: (channel: Channel) => void): void {
    for (const key of channelKeys) {
      const channel = this.channels.get(key);

      if (channel) {
        fn(channel);
      }
    }
  }
}
