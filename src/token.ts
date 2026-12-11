/**
 * The shared secret between this plugin and the obsearch server.
 *
 * obsearch reads `OBSEARCH_TOKEN` from its environment and, when it is set,
 * rejects every HTTP request that does not carry `Authorization: Bearer <it>`.
 * Without one, a loopback server answers any local process that posts to the
 * port, so the plugin always has a token: one is generated the first time it is
 * needed, handed to every server the plugin starts, and sent on every request.
 *
 * Kept in Obsidian's `SecretStorage`, never in `data.json`: plugin settings live
 * inside the vault and travel with it (sync, git, a shared copy), and a secret
 * that ships with the data it protects protects nothing. Same reasoning as the
 * spawn approval in `main.ts`.
 *
 * No Obsidian imports: the storage is passed in as an interface, so this runs
 * under vitest.
 */

/** Environment variable obsearch reads its shared secret from. */
export const TOKEN_ENV_VAR = "OBSEARCH_TOKEN";

/** SecretStorage id: lowercase alphanumerics and dashes only. */
export const TOKEN_SECRET_ID = "simplifind-obsearch-token";

/** obsearch refuses to start with a shorter token (`MIN_TOKEN_LENGTH` in its auth.py). */
export const MIN_TOKEN_LENGTH = 16;

/** The two methods of Obsidian's `SecretStorage` this module uses. */
export interface TokenStore {
  getSecret(id: string): string | null;
  setSecret(id: string, secret: string): void;
}

/** Thrown when the server answers 401/403: it is running, but wants a different token. */
export class ObsearchUnauthorized extends Error {
  constructor(readonly endpoint: string) {
    super(
      `obsearch at ${endpoint} rejected this plugin's access token — it was started with a ` +
        "different OBSEARCH_TOKEN. Copy the token from Settings → Simplifind → Access token " +
        "into the server's environment, or paste the server's token there.",
    );
    this.name = "ObsearchUnauthorized";
  }
}

/** 32 random bytes, base64url without padding: 43 characters, safe in a shell and a header. */
export function generateToken(): string {
  const bytes = new Uint8Array(32);
  crypto.getRandomValues(bytes);
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

/** Why a typed token would not work, or null when it will. Mirrors obsearch's own check. */
export function tokenProblem(token: string): string | null {
  const trimmed = token.trim();
  if (!trimmed) return "The token cannot be empty.";
  if (trimmed.length < MIN_TOKEN_LENGTH) {
    return `obsearch requires at least ${MIN_TOKEN_LENGTH} characters.`;
  }
  if (/\s/.test(trimmed)) return "The token cannot contain whitespace.";
  return null;
}

/** The stored token, generating and storing one on first use. */
export function getOrCreateToken(store: TokenStore): string {
  const existing = store.getSecret(TOKEN_SECRET_ID)?.trim();
  if (existing && tokenProblem(existing) === null) return existing;
  const token = generateToken();
  store.setSecret(TOKEN_SECRET_ID, token);
  return token;
}
