import { Cause, Effect, Exit, Logger } from "effect"
import { HttpMiddleware, HttpServerError, HttpServerRequest } from "effect/http"

/**
 * Logging for the deployed Worker, read through Workers Observability.
 *
 * Every log line is a structured object (`Logger.formatStructured`) written
 * through the console method of its level, so Observability indexes its
 * fields (`annotations.http.status`, `annotations.auth.reason`, ...) and
 * files errors as errors. Every line a request writes carries that request's
 * `request.ray` (the `cf-ray` header) and `worker.isolate`, so one request's
 * lines, and one isolate's, can be pulled together.
 */
export const LoggerLive = Logger.layer([Logger.withLeveledConsole(Logger.formatStructured)])

/**
 * A short random id for this isolate, made on first use: Workers refuse
 * random values at module scope. Tells apart failures that follow one
 * isolate's state from failures that follow the request.
 */
let isolateId: string | undefined
const currentIsolate = () => (isolateId ??= crypto.randomUUID().slice(0, 8))

const pathOf = (url: string) => {
  const parsed = new URL(url, "http://localhost")
  return { path: parsed.pathname, query: parsed.search }
}

/** The status the client got: the response, 499 when it left first, else 500. */
const statusOf = <E>(exit: Exit.Exit<{ readonly status: number }, E>) => {
  if (Exit.isSuccess(exit)) return exit.value.status
  if (Cause.hasInterruptsOnly(exit.cause)) return 499
  return HttpServerError.causeResponseStripped(exit.cause)[0].status
}

const logAt = (status: number) =>
  status >= 500 ? Effect.logError : status >= 400 ? Effect.logWarning : Effect.logInfo

/**
 * One line per request, on every endpoint: method, path, query, status and
 * how long it took. Replaces Effect's own "Sent HTTP response" line, which
 * sits outside any middleware and so cannot carry the request annotations.
 */
export const requestLog = HttpMiddleware.make((httpApp) =>
  Effect.gen(function* () {
    const request = yield* HttpServerRequest.HttpServerRequest
    const ray = request.headers["cf-ray"]
    const { path, query } = pathOf(request.url)
    return yield* Effect.gen(function* () {
      const started = Date.now()
      const exit = yield* Effect.exit(httpApp)
      const status = statusOf(exit)
      yield* logAt(status)("HTTP request").pipe(
        Effect.annotateLogs({
          "http.method": request.method,
          "http.path": path,
          ...(query === "" ? {} : { "http.query": query }),
          "http.status": status,
          "http.durationMs": Date.now() - started,
        }),
      )
      return yield* exit
    }).pipe(
      Effect.annotateLogs({
        "worker.isolate": currentIsolate(),
        ...(ray === undefined ? {} : { "request.ray": ray }),
      }),
    )
  }),
)
