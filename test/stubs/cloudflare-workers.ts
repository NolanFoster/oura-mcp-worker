// Node stand-in for the workerd-only `cloudflare:workers` module, which
// @cloudflare/workers-oauth-provider imports. Tests never construct entrypoints.
export class WorkerEntrypoint {}
