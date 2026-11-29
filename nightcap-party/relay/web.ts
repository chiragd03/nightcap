// Small helpers shared by the home relay and the Cloudflare relay.

// Every HTTP answer may be read by a web page anywhere (the web app joins parties too). Nothing here
// rides on cookies: a room takes a ticket in the Authorization header.
export const CORS: Record<string, string> = {
  "access-control-allow-origin": "*",
  "access-control-allow-methods": "GET, POST, OPTIONS",
  "access-control-allow-headers": "Authorization, Content-Type",
  "access-control-max-age": "600",
};

// Whether a room is still open (GET /v1/rooms/{roomId}/state), asked this often at most per address
// range a minute: kept apart from the wrong-code count, so a page checking its party never uses that up.
export const STATES_PER_MINUTE = 30;

export const json = (status: number, body: object | null) => body === null
  ? new Response(null, { status, headers: CORS })
  : new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", "cache-control": "no-store", ...CORS } });

/** A Worker's settings checked by [read]: null when they're good, else the answer to every request
 *  (503 {error: "settings"}); which setting is wrong goes to the log only, for the relay's owner. */
export function settingsProblem(read: () => unknown): Response | null {
  try {
    read();
    return null;
  } catch (e: any) {
    console.error(`Bad setting: ${e?.message}`);
    return json(503, { error: "settings" });
  }
}
