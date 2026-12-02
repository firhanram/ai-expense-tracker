import { describe, expect, it } from "vitest"
import { callApi, callWorker } from "./testing/callWorker.ts"
import { captureLogs, linesSaying } from "./testing/logs.ts"

describe("request log", () => {
  it("writes one info line per request with its method, path, query and status", async () => {
    const { lines } = await captureLogs(() => callApi("/api/expenses?status=draft"))

    const requests = linesSaying(lines, "HTTP request")
    expect(requests).toHaveLength(1)
    expect(requests[0]).toMatchObject({
      level: "INFO",
      annotations: {
        "http.method": "GET",
        "http.path": "/api/expenses",
        "http.query": "?status=draft",
        "http.status": 200,
        "http.durationMs": expect.any(Number),
        "worker.isolate": expect.any(String),
      },
    })
  })

  it("logs a refused request as a warning", async () => {
    const { lines } = await captureLogs(() => callWorker("/api/expenses"))

    expect(linesSaying(lines, "HTTP request")).toEqual([
      expect.objectContaining({
        level: "WARN",
        annotations: expect.objectContaining({ "http.status": 401 }),
      }),
    ])
  })

  it("tags every line of a request with its cf-ray, so they can be joined", async () => {
    const { lines } = await captureLogs(() =>
      callWorker("/api/expenses", { headers: { "cf-ray": "abc123-SIN" } }),
    )

    expect(lines.length).toBeGreaterThan(1)
    for (const line of lines) expect(line.annotations["request.ray"]).toBe("abc123-SIN")
  })
})
