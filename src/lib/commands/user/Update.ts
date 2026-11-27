import { Command } from '../../Command';
import type { JsonPatch } from '../../types';

/**
 * The patches to apply to the user's profile: in order, as one write.
 */
export type UpdateUserInput = JsonPatch[];

/**
 * User update response
 */
export interface UpdateUserOutput {
  /**
   * Update confirmation message
   */
  message: string;
}

/**
 * Command to update authenticated user's profile using JsonPatch.
 *
 * The patches apply in order, as one write. A request takes at most the
 * deployment's `maxBatchSize` patches: 20 unless it sets another, and 10
 * always fit. An error names the patch it's about (`patches[1]: …`).
 *
 * **Paths the server refuses** (`400`):
 * - `username`, `userType`, `authProviders`, `devices`, `createdAt`, `updatedAt`
 * - anything under a `details.$…` key — those namespaces belong to auth
 *   strategies. Prefix-matched, so a strategy added later is covered too.
 *
 * Patching `password` hashes it server-side, and on an account that had none
 * (one created through an OAuth provider) also adds `local` to
 * `authProviders`. It can only be set with `replace`, to a non-empty string;
 * anything else is a `400`.
 *
 * Fails with `NotFoundException` (`404`) when the account no longer exists:
 * it was deleted while this client's access token was still valid.
 *
 * **The change is not visible through `GetUserCommand` until the client
 * authenticates again.** `/user/me` reads the token, not the database, and the
 * token was minted before this patch.
 *
 * Details travel inside every access token, so the next token grows with them.
 * Keep them small: the realtime transport closes a connection whose frame is
 * over its size limit (16 KiB unless the deployment raises it) with `1009`,
 * and the client doesn't reconnect a token that outgrew it.
 *
 * @example
 * ```typescript
 * const result = await client.send(new UpdateUserCommand([
 *   { op: 'replace', path: ['details.firstName', 'details.lastName'], value: ['Jonathan', 'Doe Jr.'] },
 *   { op: 'append', path: ['details.tags'], value: ['runner'] },
 * ]));
 * console.log(result.message);
 * ```
 */
export class UpdateUserCommand extends Command<UpdateUserInput, UpdateUserOutput> {
  constructor(input: UpdateUserInput) {
    super(input, { authEnabled: true });
  }

  public resolveRequest() {
    return {
      method: 'PUT' as const,
      path: '/user/',
      body: { patches: this.input },
    };
  }

  public parseResponse(response: any): UpdateUserOutput {
    return response as UpdateUserOutput;
  }
}
