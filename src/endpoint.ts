/**
 * Endpoint validation, shared by the client and the spawner.
 *
 * Its own module, with no imports at all, because both sides need it and they
 * cannot import each other: `mcp-client.ts` pulls in `obsidian`, while
 * `server-process.ts` is deliberately free of it so its logic stays testable.
 *
 * One setting, two different risks. Connecting *outward* to a non-loopback
 * endpoint sends queries and note paths to someone else's machine in plaintext.
 * Binding a *served* vault to a non-loopback address is the larger action: the
 * server speaks plain HTTP, so even with its access token the token and every
 * note it returns would cross the network in cleartext.
 * Callers treat the two differently; this module only reports the facts.
 */

export interface EndpointCheck {
  /** The URL parses and uses a scheme we can speak. */
  valid: boolean;
  /** The host resolves to this machine, so traffic never leaves it. */
  loopback: boolean;
  /** Why it was rejected, phrased for a settings-page warning. */
  reason?: string;
}

/**
 * Hosts that cannot leave the machine.
 *
 * The whole `127.0.0.0/8` block, not just `127.0.0.1` — every address in it is
 * a loopback address, and `127.0.0.2` is as local as `127.0.0.1`. `localhost`
 * is included because that is what people actually type; it is resolver-defined
 * rather than guaranteed, but treating it as remote would be surprising and
 * every real system maps it to loopback.
 */
export function isLoopbackHost(host: string): boolean {
  // `URL.hostname` keeps the brackets on IPv6 literals; the bare form shows up
  // when a caller passes a host it parsed itself.
  const bare = host.replace(/^\[|\]$/g, "").toLowerCase();
  if (bare === "localhost" || bare === "::1") return true;
  const v4 = bare.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (!v4) return false;
  const octets = v4.slice(1).map(Number);
  if (octets.some((n) => n > 255)) return false;
  return octets[0] === 127;
}

/**
 * Check an endpoint the user typed.
 *
 * Never throws: it is called from a settings `onChange`, where every
 * intermediate keystroke is an invalid URL and an exception would be noise.
 */
export function validateEndpoint(endpoint: string): EndpointCheck {
  const text = endpoint.trim();
  if (!text) return { valid: false, loopback: false, reason: "The endpoint is empty." };

  let url: URL;
  try {
    url = new URL(text);
  } catch {
    return {
      valid: false,
      loopback: false,
      reason: `"${text}" is not a URL — it needs a scheme, like http://127.0.0.1:9000/mcp`,
    };
  }

  // Anything else is not a transport this client speaks, and `file:` or
  // `javascript:` reaching `requestUrl` is worth refusing outright.
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    return {
      valid: false,
      loopback: false,
      reason: `obsearch is reached over http or https, not "${url.protocol.replace(":", "")}".`,
    };
  }

  return { valid: true, loopback: isLoopbackHost(url.hostname) };
}
