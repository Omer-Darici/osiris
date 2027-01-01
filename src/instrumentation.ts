/** Starts the Ops Center's background worker with the server. */
export async function register() {
  if (process.env.NEXT_RUNTIME === 'nodejs') (await import('./ops/server/collector')).startCollector();
}
