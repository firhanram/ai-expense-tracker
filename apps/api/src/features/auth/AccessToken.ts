import { Option, Schema } from "effect"

/**
 * Verifies a Cloudflare Access token (the `Cf-Access-Jwt-Assertion` header,
 * ADR-0011): an RS256 JWT signed by one of the team's keys, for this
 * application's AUD tag, issued by the team domain, and not expired.
 * WebCrypto only; no JWT library.
 */

export interface AccessConfig {
  /** The team domain, e.g. `myteam.cloudflareaccess.com`; a leading `https://` is tolerated. */
  readonly teamDomain: string
  /** The Access application's AUD tag. */
  readonly aud: string
}

const Header = Schema.fromJsonString(
  Schema.Struct({ alg: Schema.Literal("RS256"), kid: Schema.String }),
)

const Claims = Schema.fromJsonString(
  Schema.Struct({
    aud: Schema.Union([Schema.String, Schema.Array(Schema.String)]),
    iss: Schema.String,
    exp: Schema.Number,
    nbf: Schema.optional(Schema.Number),
    iat: Schema.optional(Schema.Number),
  }),
)

const Jwks = Schema.Struct({
  keys: Schema.Array(
    Schema.Struct({
      kid: Schema.String,
      kty: Schema.Literal("RSA"),
      n: Schema.String,
      e: Schema.String,
    }),
  ),
})

const rs256 = { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" } as const

/** How long fetched keys are trusted before they are fetched again. */
const keysTtlMs = 10 * 60 * 1000
/** An unknown `kid` refetches (Access rotates keys), but at most this often. */
const refetchCooldownMs = 30 * 1000
/** Tolerated clock difference between Access and the Worker. */
const leewaySeconds = 60

const base64urlDecode = (text: string): Uint8Array<ArrayBuffer> | undefined => {
  if (!/^[A-Za-z0-9_-]*$/.test(text)) return undefined
  const base64 = text.replaceAll("-", "+").replaceAll("_", "/")
  try {
    return Uint8Array.from(atob(base64.padEnd(Math.ceil(base64.length / 4) * 4, "=")), (c) =>
      c.charCodeAt(0),
    )
  } catch {
    return undefined
  }
}

const decodeSegment = <A>(schema: Schema.Codec<A, string>, segment: string) => {
  const bytes = base64urlDecode(segment)
  if (bytes === undefined) return Option.none<A>()
  return Schema.decodeUnknownOption(schema)(new TextDecoder().decode(bytes))
}

/** Why a token was refused, for the log; never sent to the client. */
export type RefusalReason =
  | "malformed"
  | "wrong-audience"
  | "wrong-issuer"
  | "expired"
  | "not-yet-valid"
  | "unknown-key"
  | "bad-signature"
  | "error"

/**
 * What the verifier found. A refusal carries what tells the reasons apart in
 * the log: the token's key id and times (none of them secret), how old the
 * cached key set was, and, for `error`, what threw. Never the token itself.
 */
export type Verdict =
  | { readonly valid: true }
  | {
      readonly valid: false
      readonly reason: RefusalReason
      readonly detail: Readonly<Record<string, unknown>>
    }

const refuse = (
  reason: RefusalReason,
  detail: Readonly<Record<string, unknown>> = {},
): Verdict => ({ valid: false, reason, detail })

interface KeySet {
  readonly keys: ReadonlyMap<string, CryptoKey>
  readonly fetchedAt: number
}

/**
 * Makes the verifier for one team. Its keys are cached for the life of the
 * verifier (the Worker builds one per isolate), refreshed after `keysTtlMs`,
 * or sooner when a token names a key the cache lacks.
 */
export const makeAccessVerifier = (config: AccessConfig) => {
  const issuer = `https://${config.teamDomain.replace(/^https?:\/\//, "").replace(/\/+$/, "")}`
  const certsUrl = `${issuer}/cdn-cgi/access/certs`
  let cached: Promise<KeySet> | undefined

  const fetchKeys = async (): Promise<KeySet> => {
    const response = await fetch(certsUrl)
    if (!response.ok) throw new Error(`Access certs answered ${response.status}`)
    const jwks = Schema.decodeUnknownSync(Jwks)(await response.json(), {
      onExcessProperty: "ignore",
    })
    const keys = await Promise.all(
      jwks.keys.map(
        async ({ kid, kty, n, e }) =>
          [
            kid,
            await crypto.subtle.importKey("jwk", { kty, n, e }, rs256, false, ["verify"]),
          ] as const,
      ),
    )
    return { keys: new Map(keys), fetchedAt: Date.now() }
  }

  const refresh = () => {
    const pending = fetchKeys()
    cached = pending
    // A failed fetch is not cached: the next request tries again.
    pending.catch(() => {
      if (cached === pending) cached = undefined
    })
    return pending
  }

  /** The key named `kid`, if the team publishes it, and the set it was looked up in. */
  const keyFor = async (kid: string): Promise<{ key: CryptoKey | undefined; set: KeySet }> => {
    let set = await (cached ?? refresh())
    if (Date.now() - set.fetchedAt > keysTtlMs) set = await refresh()
    const key = set.keys.get(kid)
    if (key !== undefined || Date.now() - set.fetchedAt < refetchCooldownMs) return { key, set }
    set = await refresh()
    return { key: set.keys.get(kid), set }
  }

  /** Valid only for a token that passes every check; otherwise why not. Never throws. */
  return async (token: string): Promise<Verdict> => {
    const now = Date.now() / 1000
    try {
      const parts = token.split(".")
      if (parts.length !== 3) return refuse("malformed", { segments: parts.length })
      const [headerPart = "", payloadPart = "", signaturePart = ""] = parts
      const header = decodeSegment(Header, headerPart)
      const claims = decodeSegment(Claims, payloadPart)
      const signature = base64urlDecode(signaturePart)
      if (Option.isNone(header) || Option.isNone(claims) || signature === undefined) {
        return refuse("malformed", {
          header: Option.isSome(header),
          claims: Option.isSome(claims),
          signature: signature !== undefined,
        })
      }

      const { kid } = header.value
      const { aud, iss, exp, nbf, iat } = claims.value
      const times = { kid, iat, exp, nbf, now: Math.floor(now) }
      const audiences: ReadonlyArray<string> = typeof aud === "string" ? [aud] : aud
      if (!audiences.includes(config.aud)) return refuse("wrong-audience", times)
      if (iss !== issuer) return refuse("wrong-issuer", { ...times, iss })
      if (exp + leewaySeconds <= now) return refuse("expired", times)
      if (nbf !== undefined && nbf - leewaySeconds > now) return refuse("not-yet-valid", times)

      const { key, set } = await keyFor(kid)
      const keys = { knownKids: [...set.keys.keys()], keysAgeMs: Date.now() - set.fetchedAt }
      if (key === undefined) return refuse("unknown-key", { ...times, ...keys })
      const verified = await crypto.subtle.verify(
        rs256,
        key,
        signature,
        new TextEncoder().encode(`${headerPart}.${payloadPart}`),
      )
      return verified ? { valid: true } : refuse("bad-signature", { ...times, ...keys })
    } catch (error) {
      return refuse("error", {
        error: error instanceof Error ? `${error.name}: ${error.message}` : String(error),
        now: Math.floor(now),
      })
    }
  }
}
