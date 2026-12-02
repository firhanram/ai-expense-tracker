import { vi } from "vitest"

/** One structured log line, as `LoggerLive` hands it to the console. */
export interface LogLine {
  readonly level: string
  readonly message: unknown
  readonly annotations: Readonly<Record<string, unknown>>
}

const isLogLine = (value: unknown): value is LogLine =>
  typeof value === "object" && value !== null && "level" in value && "annotations" in value

/**
 * What `run` returned, and the structured lines the Worker logged while it
 * ran. Restores the console afterwards, and swallows the output so test runs
 * stay quiet.
 */
export const captureLogs = async <A>(
  run: () => Promise<A>,
): Promise<{ readonly result: A; readonly lines: ReadonlyArray<LogLine> }> => {
  const lines: Array<LogLine> = []
  const methods = ["debug", "info", "log", "warn", "error"] as const
  const spies = methods.map((method) =>
    vi.spyOn(console, method).mockImplementation((value: unknown) => {
      if (isLogLine(value)) lines.push(value)
    }),
  )
  try {
    return { result: await run(), lines }
  } finally {
    for (const spy of spies) spy.mockRestore()
  }
}

/** The lines whose message is `message` (or starts with it, for a message with data). */
export const linesSaying = (lines: ReadonlyArray<LogLine>, message: string) =>
  lines.filter((line) =>
    Array.isArray(line.message) ? line.message[0] === message : line.message === message,
  )
