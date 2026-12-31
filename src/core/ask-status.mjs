// A pickup records a start only. A confirmed answer takes precedence over any
// earlier interruption, including a later manual reply in the original thread.
export function unfinished({ failed_at, ended, until, at, automatic }, now = Date.now()) {
  if (failed_at && failed_at <= now && (!until || failed_at < until)) return { state:'failed', at:failed_at };
  const expiry = ended || until || (automatic && at + 86_400_000);
  if (expiry && expiry <= now) return { state:'unconfirmed', at:expiry };
}
