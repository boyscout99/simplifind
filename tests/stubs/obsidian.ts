/**
 * Stand-in for the `obsidian` module under vitest, which cannot import the real
 * API.
 *
 * `requestUrl` is emulated with Node's `fetch`, which — like the real thing —
 * runs outside a browsing context and so sends no `Origin` header and performs
 * no preflight. That makes the live integration test in `tests/live.test.ts` a
 * faithful check of the transport, not a mock of it.
 */

export interface RequestUrlParam {
  url: string;
  method?: string;
  headers?: Record<string, string>;
  body?: string;
  throw?: boolean;
}

export async function requestUrl(param: RequestUrlParam) {
  const response = await fetch(param.url, {
    method: param.method ?? "GET",
    headers: param.headers,
    body: param.body,
  });
  const headers: Record<string, string> = {};
  response.headers.forEach((value, key) => {
    headers[key] = value;
  });
  return { status: response.status, text: await response.text(), headers };
}
