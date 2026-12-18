// /api/sql connects to whatever host it is given, so it is only for local runs:
//  - `npm run dev` sets BREAKDOWN_LOCAL_SQL and listens on 127.0.0.1 only. Any
//    other way of starting the server leaves the variable unset, so it is off.
//  - It stays off on Vercel even if the variable is set there.
//  - The Host must be this machine, so that a web page whose domain has been
//    re-pointed to 127.0.0.1 (DNS rebinding) can't use it.

const LOOPBACK = /^(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/i;

export function isLocalRun(host: string | null): boolean {
  return process.env.BREAKDOWN_LOCAL_SQL === "1" && !process.env.VERCEL && LOOPBACK.test(host ?? "");
}
