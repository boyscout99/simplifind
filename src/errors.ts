/**
 * Transport errors shared by the client and the server manager.
 *
 * Kept free of `obsidian` so `server-process.ts` can tell them apart without
 * pulling in `requestUrl`, which is what keeps that module unit-testable.
 */

/** Thrown when obsearch cannot be reached, so the UI can name the endpoint. */
export class ObsearchUnreachable extends Error {
  constructor(
    readonly endpoint: string,
    readonly cause?: unknown,
  ) {
    super(
      `Can't reach obsearch at ${endpoint} — is 'obsearch serve --transport http' running?`,
    );
    this.name = "ObsearchUnreachable";
  }
}

/**
 * Thrown when something answers at the endpoint, but not as obsearch.
 *
 * A 404 or 400 to `initialize` cannot mean a stale session — none was sent —
 * so the port belongs to another program (or the path is wrong). A subclass
 * of {@link ObsearchUnreachable} so every view that already handles "can't
 * reach obsearch" keeps working; the server manager tells them apart, because
 * spawning onto an occupied port can only fail to bind.
 */
export class ObsearchEndpointOccupied extends ObsearchUnreachable {
  constructor(
    endpoint: string,
    readonly status: number,
  ) {
    super(endpoint);
    this.message =
      `Something at ${endpoint} answered HTTP ${status}, but it is not obsearch — ` +
      "another program is probably using that port. Stop it, or change the endpoint's port.";
    this.name = "ObsearchEndpointOccupied";
  }
}
