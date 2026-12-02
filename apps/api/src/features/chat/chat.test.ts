import { env } from "cloudflare:workers"
import { ChatHistoryPage } from "@expense/contract"
import { systemPrompt } from "@expense/ui/server"
import { type Layer, Schema } from "effect"
import type { LanguageModel, Prompt } from "effect/ai"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { testIssuer } from "../../testing/access.ts"
import { callApiWithModel, sendChat } from "../../testing/callWithModel.ts"
import { anError, readData, readError } from "../../testing/envelope.ts"
import { captureLogs, linesSaying } from "../../testing/logs.ts"
import { shownEarlier } from "../../testing/shownEarlier.ts"
import {
  failsMidway,
  makeFakeLanguageModel,
  scriptedLanguageModel,
  textReply,
  unreachable,
} from "../../testing/FakeLanguageModel.ts"
import { ModelProviderLive } from "./ModelProvider.ts"

const clientDate = "2026-11-25"

// Tests in one file share D1; each starts from an empty Chat.
beforeEach(async () => {
  await env.DB.prepare("DELETE FROM chat_message").run()
})

const history = async (
  model: Layer.Layer<LanguageModel.LanguageModel>,
  query = "",
): Promise<ChatHistoryPage> => {
  const response = await callApiWithModel(model, `/api/chat${query}`)
  expect(response.status).toBe(200)
  return Schema.decodeUnknownSync(ChatHistoryPage)(await readData(response.body))
}

const bubbles = (page: ChatHistoryPage) =>
  page.messages.map((message) => [message.role, message.content])

/** The text of every message the model was sent, as `role: text`. */
const transcript = (prompt: Prompt.Prompt) =>
  prompt.content.map((message) =>
    typeof message.content === "string"
      ? `${message.role}: ${message.content}`
      : `${message.role}: ${message.content.map((part) => ("text" in part ? part.text : "")).join("")}`,
  )

describe("POST /api/chat", () => {
  it("streams the model's prose back as plain text", async () => {
    const model = scriptedLanguageModel(textReply("Hello", " there"))

    const response = await sendChat(model.layer, { message: "hi", clientDate })

    expect(response.status).toBe(200)
    expect(response.headers.get("content-type")).toBe("text/plain; charset=utf-8")
    expect(response.body).toBe("Hello there")
  })

  it("names the message the reply is stored as, so the client can redraw it", async () => {
    const model = scriptedLanguageModel(textReply("Hello"))

    const response = await sendChat(model.layer, { message: "hi", clientDate })

    const [stored] = (await history(model.layer)).messages
    expect(response.headers.get("x-chat-message-id")).toBe(stored!.id)
  })

  it("gives the model the recent Chat, the client's date, and the new message", async () => {
    const model = scriptedLanguageModel(textReply("Hi!"), textReply("Noted."))
    await sendChat(model.layer, { message: "hello", clientDate })

    await sendChat(model.layer, { message: "I spent 70rb", clientDate: "2026-11-26" })

    const sent = transcript(model.calls[1]!.prompt)
    expect(sent[0]).toMatch(/^system: /)
    expect(sent.slice(1)).toEqual([
      "user: hello",
      "assistant: Hi!",
      "system: The user's local date today is 2026-11-26.",
      "user: I spent 70rb",
    ])
  })

  it("tells the model, first, what the component library lets it render", async () => {
    const model = scriptedLanguageModel(textReply("Hi!"))

    await sendChat(model.layer, { message: "hello", clientDate })

    expect(model.calls[0]!.prompt.content[0]).toMatchObject({
      role: "system",
      content: systemPrompt,
    })
  })

  it("streams a reply with a program as written, and stores its prose and program apart", async () => {
    const reply = [
      "Here it is:\n```openui-lang\nroot = Stack([c])\n",
      'c = ExpenseCard("exp_1")\n```\nAnything else?',
    ]
    const model = scriptedLanguageModel(textReply(...reply))
    await shownEarlier("exp_1")

    const response = await sendChat(model.layer, { message: "show exp_1", clientDate })

    expect(response.body).toBe(reply.join(""))
    const [stored] = (await history(model.layer)).messages
    expect(stored).toMatchObject({
      role: "assistant",
      content: "Here it is:\n\nAnything else?",
      uiText: 'root = Stack([c])\nc = ExpenseCard("exp_1")',
    })
  })

  it("shows the model its earlier programs, so it can see what it rendered", async () => {
    const model = scriptedLanguageModel(
      textReply('Done.\n```openui-lang\nroot = Stack([ExpenseCard("exp_1")])\n```'),
      textReply("Sure."),
    )
    await shownEarlier("exp_1")
    await sendChat(model.layer, { message: "show it", clientDate })

    await sendChat(model.layer, { message: "thanks", clientDate })

    expect(transcript(model.calls[1]!.prompt)[3]).toBe(
      'assistant: Done.\n\n```openui-lang\nroot = Stack([ExpenseCard("exp_1")])\n```',
    )
  })

  it("answers 503 MODEL_UNREACHABLE when the model cannot be reached, keeping the message", async () => {
    const model = makeFakeLanguageModel(unreachable)

    const response = await sendChat(model.layer, { message: "hi", clientDate })

    expect(response.status).toBe(503)
    expect(await readError(response.body)).toEqual(
      anError("MODEL_UNREACHABLE", { reason: "NetworkError" }),
    )
    expect(bubbles(await history(model.layer))).toEqual([["user", "hi"]])
  })

  describe("a retried message", () => {
    const messageId = "5f0c1b2e-7d4a-4c3e-9b1a-2f6e8d9c0a11"

    it("is stored under the id the client sent", async () => {
      const model = scriptedLanguageModel(textReply("Noted."))

      await sendChat(model.layer, { message: "hi", clientDate, messageId })

      const page = await history(model.layer)
      expect(page.messages.find((message) => message.role === "user")?.id).toBe(messageId)
    })

    it("is stored once when the same id is sent again after the model failed", async () => {
      const model = makeFakeLanguageModel((call) =>
        call === 0 ? unreachable() : textReply("Noted."),
      )

      const failed = await sendChat(model.layer, { message: "warteg 21rb", clientDate, messageId })
      const retried = await sendChat(model.layer, { message: "warteg 21rb", clientDate, messageId })

      expect(failed.status).toBe(503)
      expect(retried.status).toBe(200)
      expect(bubbles(await history(model.layer))).toEqual([
        ["assistant", "Noted."],
        ["user", "warteg 21rb"],
      ])
    })

    it("reaches the model once, not as two user messages", async () => {
      const model = makeFakeLanguageModel((call) =>
        call === 0 ? unreachable() : textReply("Noted."),
      )

      await sendChat(model.layer, { message: "warteg 21rb", clientDate, messageId })
      await sendChat(model.layer, { message: "warteg 21rb", clientDate, messageId })

      const sent = transcript(model.calls[1]!.prompt).filter((line) => line.startsWith("user: "))
      expect(sent).toEqual(["user: warteg 21rb"])
    })

    it("gets an id of its own when the id sent is an assistant message's", async () => {
      const model = scriptedLanguageModel(textReply("One."), textReply("Two."))
      const first = await sendChat(model.layer, { message: "one", clientDate })
      const replyId = first.headers.get("x-chat-message-id")!

      const response = await sendChat(model.layer, {
        message: "two",
        clientDate,
        messageId: replyId,
      })

      expect(response.status).toBe(200)
      expect(bubbles(await history(model.layer))).toEqual([
        ["assistant", "Two."],
        ["user", "two"],
        ["assistant", "One."],
        ["user", "one"],
      ])
    })

    it("keeps a new message apart from the one before it", async () => {
      const model = scriptedLanguageModel(textReply("One."), textReply("Two."))

      await sendChat(model.layer, { message: "one", clientDate, messageId })
      await sendChat(model.layer, {
        message: "two",
        clientDate,
        messageId: "0b8f2a64-3c1d-4e5f-a6b7-c8d9e0f1a2b3",
      })

      expect(bubbles(await history(model.layer))).toEqual([
        ["assistant", "Two."],
        ["user", "two"],
        ["assistant", "One."],
        ["user", "one"],
      ])
    })
  })

  describe("with the real provider client", () => {
    afterEach(() => {
      vi.unstubAllGlobals()
    })

    it("answers 429 TOO_MANY_REQUESTS when the provider rate limits, keeping the message and logging why", async () => {
      // Only the provider rate limits; the Access team's keys stay reachable.
      const unstubbed = globalThis.fetch
      vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) =>
        new Request(input).url.startsWith(testIssuer)
          ? unstubbed(input, init)
          : Response.json(
              { error: { message: "Rate limit reached", type: "rate_limit_error" } },
              { status: 429 },
            ),
      )
      const provider = ModelProviderLive({ apiKey: "sk-test" })

      const { result: response, lines } = await captureLogs(() =>
        sendChat(provider, { message: "hi", clientDate }),
      )

      expect(response.status).toBe(429)
      expect(linesSaying(lines, "Model failed before its first word")).toEqual([
        expect.objectContaining({
          level: "WARN",
          annotations: expect.objectContaining({
            "model.reason": "RateLimitError",
            "model.status": 429,
            "model.body": expect.stringContaining("Rate limit reached"),
          }),
        }),
      ])
      expect(await readError(response.body)).toEqual(anError("TOO_MANY_REQUESTS"))
      expect(bubbles(await history(provider))).toEqual([["user", "hi"]])
    })
  })

  it("answers an empty reply with 200 and an empty body, not an error", async () => {
    const model = scriptedLanguageModel(textReply())

    const response = await sendChat(model.layer, { message: "hi", clientDate })

    expect(response.status).toBe(200)
    expect(response.body).toBe("")
    expect(bubbles(await history(model.layer))).toEqual([
      ["assistant", ""],
      ["user", "hi"],
    ])
  })

  it("stores what the model wrote before it failed, as the user saw it", async () => {
    const model = scriptedLanguageModel(failsMidway("Half a"))

    await sendChat(model.layer, { message: "hi", clientDate }).catch(() => undefined)

    expect(bubbles(await history(model.layer))).toEqual([
      ["assistant", "Half a"],
      ["user", "hi"],
    ])
  })

  it("rejects a request without the client's date, without calling the model", async () => {
    const model = scriptedLanguageModel()

    const response = await sendChat(model.layer, { message: "hi" })

    expect(response.status).toBe(400)
    expect(model.calls).toHaveLength(0)
  })

  it("rejects an empty message", async () => {
    const model = scriptedLanguageModel()

    const response = await sendChat(model.layer, { message: "", clientDate })

    expect(response.status).toBe(400)
  })
})

describe("GET /api/chat", () => {
  it("returns the Chat newest first, with the stored reply", async () => {
    const model = scriptedLanguageModel(textReply("Hi", "!"), textReply("Sure."))
    await sendChat(model.layer, { message: "hello", clientDate })
    await sendChat(model.layer, { message: "help me", clientDate })

    const page = await history(model.layer)

    expect(bubbles(page)).toEqual([
      ["assistant", "Sure."],
      ["user", "help me"],
      ["assistant", "Hi!"],
      ["user", "hello"],
    ])
    expect(page.messages[0]).toMatchObject({ uiText: null })
    expect(page.nextBefore).toBeNull()
  })

  it("is empty for a new Chat", async () => {
    const page = await history(scriptedLanguageModel().layer)

    expect(page).toEqual({ messages: [], nextBefore: null })
  })

  it("pages backwards from nextBefore", async () => {
    const model = scriptedLanguageModel(textReply("one"), textReply("two"), textReply("three"))
    await sendChat(model.layer, { message: "a", clientDate })
    await sendChat(model.layer, { message: "b", clientDate })
    await sendChat(model.layer, { message: "c", clientDate })

    const newest = await history(model.layer, "?limit=4")
    const older = await history(model.layer, `?limit=4&before=${newest.nextBefore}`)

    expect(bubbles(newest)).toEqual([
      ["assistant", "three"],
      ["user", "c"],
      ["assistant", "two"],
      ["user", "b"],
    ])
    expect(bubbles(older)).toEqual([
      ["assistant", "one"],
      ["user", "a"],
    ])
    expect(older.nextBefore).toBeNull()
  })

  it("rejects a page size over the maximum", async () => {
    const response = await callApiWithModel(scriptedLanguageModel().layer, "/api/chat?limit=101")

    expect(response.status).toBe(400)
  })
})
