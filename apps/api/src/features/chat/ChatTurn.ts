import {
  type ChatMessage,
  type Expense,
  type ExpenseId,
  ModelRateLimited,
  ModelUnreachable,
  type SendChatMessage,
} from "@expense/contract"
import { joinReply, splitReply } from "@expense/ui/server"
import { type Cause, Effect, Exit, Option, Queue, Scope, Sink, Stream } from "effect"
import { AiError, LanguageModel, type Prompt, type Response, type Toolkit } from "effect/ai"
import { receiptNote, type TurnReceipt } from "../receipts/TurnReceipt.ts"
import { WaitUntil } from "../../WaitUntil.ts"
import { type AgentLoopError, runAgentLoop } from "./AgentLoop.ts"
import type { NewChatMessage } from "./ChatHistory.ts"
import type { ChatTools } from "./ChatToolkit.ts"
import { cardIds, draftsShown, inventedCards } from "./DraftShown.ts"
import { SystemPrompt } from "./SystemPrompt.ts"

/** How much of the Chat the model sees each turn. */
export const contextMessages = 20

/** D1 binds at most 100 parameters per statement. */
const maxShownLookups = 100

/** The ids of the Expenses the earlier replies in `history` showed as cards. */
const shownIds = (history: ReadonlyArray<ChatMessage>) => [
  ...new Set(
    history.flatMap((message) => (message.uiText === null ? [] : cardIds(message.uiText))),
  ),
]

const standing = (expense: Expense) => {
  const label = [expense.merchant, expense.note].filter((text) => text !== null).join(", ")
  const what = `Rp${expense.amount}${label === "" ? "" : `, ${label}`}, ${expense.occurredAt}`
  const where =
    expense.status === "draft"
      ? "still a draft, waiting for the user"
      : expense.status === "confirmed"
        ? "confirmed by the user, recorded"
        : "discarded by the user"
  return `- Expense ${expense.id} (${what}): ${where}`
}

/**
 * Where the Expenses the Chat showed stand now. The user confirms and
 * discards on a card, outside the Chat, so an earlier reply's
 * `DraftExpenseCard` says nothing about it; without this the model takes
 * a confirmed Expense for a Draft still waiting. An id with no Expense
 * was deleted (or never existed).
 */
export const shownExpensesNote = (
  ids: ReadonlyArray<string>,
  expenses: ReadonlyArray<Expense>,
): string | undefined => {
  if (ids.length === 0) return undefined
  const byId = new Map(expenses.map((expense) => [expense.id, expense]))
  return [
    "Where each Expense shown in the Chat above stands now (cards in earlier replies do not show this; the user confirms or discards on the card):",
    ...ids.map((id) => {
      const expense = byId.get(id)
      return expense === undefined
        ? `- Expense ${id}: deleted, it no longer exists`
        : standing(expense)
    }),
    "Only a draft can still be changed or discarded. Do not call a confirmed or discarded Expense a pending Draft, and do not show it again unless the user asks about it.",
  ].join("\n")
}

/**
 * The prompt for one turn: the system prompt, the recent Chat, then the
 * client's date and the new message. The date sits after the history so
 * the prefix stays cacheable across days (ADR-0008, ADR-0009). Earlier
 * replies carry their programs, so the model sees the ids it rendered.
 * A Receipt rides on the new message as an image (PLAN, "The chat turn"),
 * with a note saying which Draft, if any, it already became. `shownNote`
 * (`shownExpensesNote`) says where the Expenses the history shows stand now.
 */
export const buildPrompt = (
  systemPrompt: string,
  history: ReadonlyArray<ChatMessage>,
  request: SendChatMessage,
  receipt?: TurnReceipt,
  shownNote?: string,
): Array<Prompt.MessageEncoded> => [
  { role: "system", content: systemPrompt },
  ...history.map((message): Prompt.MessageEncoded =>
    message.role === "user"
      ? { role: "user", content: [{ type: "text", text: message.content }] }
      : { role: "assistant", content: [{ type: "text", text: joinReply(message) }] },
  ),
  { role: "system", content: `The user's local date today is ${request.clientDate}.` },
  ...(shownNote === undefined ? [] : [{ role: "system", content: shownNote } as const]),
  ...(receipt === undefined ? [] : [{ role: "system", content: receiptNote(receipt) } as const]),
  {
    role: "user",
    content: [
      { type: "text", text: request.message },
      ...(receipt === undefined
        ? []
        : [
            {
              type: "file",
              mediaType: receipt.image.contentType,
              data: receipt.image.bytes,
            } as const,
          ]),
    ],
  },
]

const clip = (text: string, max: number) => (text.length > max ? `${text.slice(0, max)}…` : text)

/**
 * What the log needs to explain a model failure: the AI layer's
 * classification, the provider's HTTP status and the start of its response
 * body, which is where a provider says why it refused. Anything that is not
 * an `AiError` (a tool handler's failure) is described by its message.
 */
export const describeModelError = (error: unknown): Record<string, unknown> => {
  if (!AiError.isAiError(error)) {
    return { "model.error": error instanceof Error ? clip(error.message, 500) : String(error) }
  }
  const { reason } = error
  const http = "http" in reason ? reason.http : undefined
  return {
    // oxlint-disable-next-line no-underscore-dangle -- `_tag` is how Effect names an error's kind.
    "model.reason": reason._tag,
    "model.method": `${error.module}.${error.method}`,
    "model.message": clip(error.message, 500),
    "model.retryable": error.isRetryable,
    ...(http?.response === undefined ? {} : { "model.status": http.response.status }),
    ...(http?.body === undefined ? {} : { "model.body": clip(http.body, 1000) }),
  }
}

/**
 * A provider 429 (rate limited) is `ModelRateLimited`, sent as
 * `TOO_MANY_REQUESTS`; any other failure before the first word is
 * `ModelUnreachable`.
 */
export const toUnreachable = (error: AiError.AiError) => {
  // oxlint-disable-next-line no-underscore-dangle -- `_tag` is how Effect names an error's kind.
  const reason = error.reason._tag
  return reason === "RateLimitError" ? new ModelRateLimited() : new ModelUnreachable({ reason })
}

/**
 * Waits for the first piece of prose so a model that cannot be reached is a
 * typed `ModelUnreachable` (503) or `ModelRateLimited` (429) rather than a
 * 200 whose body is cut off. The remainder streams in a scope this owns,
 * closed when it ends.
 */
const firstChunk = <E>(prose: Stream.Stream<string, E>) =>
  Effect.gen(function* () {
    const scope = yield* Scope.make()
    const [head, rest] = yield* Stream.peel(prose, Sink.head<string>()).pipe(
      Scope.provide(scope),
      Effect.onError(() => Scope.close(scope, Exit.void)),
    )
    return { head, rest: rest.pipe(Stream.ensuring(Scope.close(scope, Exit.void))) }
  })

/** The message the Chat already holds under the id the client sent, if any. */
const storedUnder = (deps: ChatTurnDeps, id: string | undefined) =>
  id === undefined ? Effect.succeedNone : deps.history.find(id)

/** The messages before the one with this id; all of them when it is not among them. */
const before = (messages: ReadonlyArray<ChatMessage>, id: string | undefined) => {
  const index = messages.findIndex((message) => message.id === id)
  return index === -1 ? messages : messages.slice(0, index)
}

export interface ChatTurnDeps {
  readonly model: LanguageModel.LanguageModel
  readonly history: {
    readonly recent: (count: number) => Effect.Effect<ReadonlyArray<ChatMessage>>
    readonly append: (message: NewChatMessage) => Effect.Effect<void>
    readonly find: (id: string) => Effect.Effect<Option.Option<ChatMessage>>
  }
  /** The agent's tools, their handlers bound to this turn's client date. */
  readonly toolkit: Toolkit.WithHandler<ChatTools>
  /**
   * Run once the model has stopped, whether it finished or failed after its
   * first word, with the reply so far; text it returns is appended to the
   * reply, streamed and stored like the model's own. A Receipt turn uses it
   * to guarantee the Receipt a Draft (`draftForUnreadReceipt`).
   */
  readonly afterModel?: ((reply: string) => Effect.Effect<string>) | undefined
  /** The Expenses with these ids, whatever their status, for `shownExpensesNote`. */
  readonly findExpenses?:
    | ((ids: ReadonlyArray<ExpenseId>) => Effect.Effect<ReadonlyArray<Expense>>)
    | undefined
}

/**
 * One Chat turn (PLAN, "The chat turn"): store the user message, run the
 * agent loop, stream its text as written (prose and any OpenUI Lang program
 * together), and store the reply once the model has stopped, split into prose
 * (`content`) and program (`ui_text`). The program is stored unvalidated:
 * parsing it here would load OpenUI into the Worker, and the client parses
 * it anyway, falling back to the prose when it fails.
 *
 * Once the first word is in, the turn runs to its end apart from the
 * response, kept alive by `WaitUntil` when there is one: a client that
 * leaves mid-reply still gets the whole reply stored, so a Draft the model
 * proposed keeps the card that shows it. A model failure after the first
 * word ends the stream with an error and stores what was written before it.
 * An empty reply is a 200 with an empty body, and is stored as such.
 * Returns the reply's stream and the id it is stored under, made up front
 * so the client can be told it before the reply ends.
 *
 * A retry sends the `messageId` of a user message already stored: it is not
 * stored again, and the model reads the Chat as it stood when it was first
 * sent, so it sees the message once, as the newest.
 */
export const runChatTurn = (deps: ChatTurnDeps, request: SendChatMessage, receipt?: TurnReceipt) =>
  Effect.gen(function* () {
    const recent = yield* deps.history.recent(contextMessages)
    const stored = yield* storedUnder(deps, request.messageId)
    // A retry: the user message is stored already. An id an assistant message
    // holds is no retry, and the message gets an id of its own.
    const resent = Option.exists(stored, (message) => message.role === "user")
    const history = resent ? before(recent, request.messageId) : recent
    if (!resent) {
      yield* deps.history.append({
        id: Option.isSome(stored) ? undefined : request.messageId,
        role: "user",
        content: request.message,
        receiptKey: receipt?.key ?? null,
      })
    }

    const shown = shownIds(history).slice(-maxShownLookups)
    const shownNote =
      deps.findExpenses === undefined
        ? undefined
        : shownExpensesNote(shown, yield* deps.findExpenses(shown))

    const systemPrompt = yield* SystemPrompt
    const prose = runAgentLoop({
      prompt: buildPrompt(systemPrompt, history, request, receipt, shownNote),
      toolkit: deps.toolkit,
      stopAfter: draftsShown(),
      // A Receipt no Expense holds yet must become a Draft: a model left to
      // choose has written the Draft's card with an invented id instead.
      firstToolChoice: receipt?.expense === null ? { tool: "propose_expense" } : undefined,
      correct: inventedCards(shown),
    }).pipe(
      Stream.filter((part): part is Response.TextDeltaPart => part.type === "text-delta"),
      Stream.map((part) => part.delta),
      Stream.filter((delta) => delta.length > 0),
      Stream.provideService(LanguageModel.LanguageModel, deps.model),
    )

    const { head, rest } = yield* firstChunk(prose).pipe(
      Effect.tapError((error) =>
        Effect.logWarning("Model failed before its first word").pipe(
          Effect.annotateLogs(describeModelError(error)),
        ),
      ),
      Effect.mapError(toUnreachable),
    )

    const messageId = crypto.randomUUID()
    const chunks = yield* Queue.unbounded<string, AgentLoopError<ChatTools> | Cause.Done>()
    let reply = ""
    const emit = (chunk: string) =>
      Effect.suspend(() => {
        reply += chunk
        return Queue.offer(chunks, chunk)
      })
    const afterModel = deps.afterModel ?? (() => Effect.succeed(""))

    const writeReply = Stream.concat(Stream.fromIterable(Option.toArray(head)), rest).pipe(
      Stream.runForEach(emit),
      Effect.tapError((error) =>
        Effect.logError("Chat reply failed mid-stream").pipe(
          Effect.annotateLogs(describeModelError(error)),
        ),
      ),
      Effect.onExit((exit) =>
        Effect.gen(function* () {
          const tail = yield* afterModel(reply)
          if (tail.length > 0) yield* emit(tail)
          yield* deps.history.append({ id: messageId, role: "assistant", ...splitReply(reply) })
          yield* Exit.isSuccess(exit) ? Queue.end(chunks) : Queue.failCause(chunks, exit.cause)
        }),
      ),
    )

    // Detached, so a client that leaves interrupts only its own reading, not the turn.
    const fiber = yield* Effect.forkDetach(writeReply)
    const waitUntil = yield* Effect.serviceOption(WaitUntil)
    if (Option.isSome(waitUntil)) {
      waitUntil.value(new Promise((resolve) => fiber.addObserver(resolve)))
    }
    return { messageId, reply: Stream.fromQueue(chunks) }
  })
