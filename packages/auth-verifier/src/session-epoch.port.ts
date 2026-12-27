export const SESSION_EPOCH = Symbol('SESSION_EPOCH');

/** A user's epoch: raising it, which only the user service does, revokes every access token minted before. */
export interface SessionEpochReader {
  /** null when the user does not exist. */
  current(userId: string): Promise<number | null>;
}
