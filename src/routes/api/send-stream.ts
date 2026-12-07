import { createFileRoute } from '@tanstack/react-router'
import {
  HERMES_SESSION_KEY_HEADER,
  buildResolvedSessionHeaders,
} from '../../lib/send-stream-session-headers'
import {
  parseJsonIfPossible,
  readRecord,
  readString,
  stripDataUrlPrefix,
} from '../../lib/stream-utils'
import { resolveSessionKey } from '../../server/session-utils'
import {
  assertProfileServed,
  isProfileScopeError,
  profileErrorStatus,
  readProfile,
} from '../../server/profile-scope'
import { scopeKey } from '../../lib/session-scope'
import { toReasoningEffort } from '../../lib/reasoning-effort'
import { resolveMainSessionId } from '../../server/main-session-resolver'
import { isAuthenticated } from '../../server/auth-middleware'
import { requireJsonContentType } from '../../server/rate-limit'
import { publishChatEvent } from '../../server/chat-event-bus'
import {
  registerActiveSendRun,
  unregisterActiveSendRun,
} from '../../server/send-run-tracker'
import {
  appendRunText,
  createPersistedRun,
  markRunStatus,
  setRunThinking,
  upsertRunToolCall,
} from '../../server/run-store'
import { getChatMode } from '../../server/gateway-capabilities'
import {
  appendLocalMessage,
  ensureLocalSession,
  getLocalMessages,
  touchLocalSession,
} from '../../server/local-session-store'
import {
  getDiscoveredModels,
  getLocalProviderDef,
} from '../../server/local-provider-discovery'
import { openaiChat } from '../../server/openai-compat-api'
import { streamResponses } from '../../server/responses-api'
import {
  SESSIONS_API_UNAVAILABLE_MESSAGE,
  createSession,
  ensureGatewayProbed,
  getGatewayCapabilities,
  getMessages as getSessionMessagesFromAgent,
  listSessions,
  streamChat,
} from '../../server/hermes-api'
import { resolveOrphanedToolCards } from './-send-stream-orphan-tools'
import {
  buildUsageUpdatePayload,
  isCompactionStartSignal,
} from './-send-stream-compaction'
import {
  collectSyntheticLiveToolEvents,
  createSyntheticLiveToolTracker,
} from './-send-stream-live-tools'
import type {
  OpenAICompatContentPart,
  OpenAICompatMessage,
} from '../../server/openai-compat-api'
import { normalizeClarifyChoices } from '@/lib/clarify-choices'
import {
  approvalQuestion,
  fallbackApprovalChoices,
  parseApprovalDetail,
} from '@/lib/approvals'
// Claude agent runs can take 5+ minutes with complex tool chains
const SEND_STREAM_RUN_TIMEOUT_MS = 600_000
const SESSION_BOOTSTRAP_KEYS = new Set(['main', 'new'])

const SWITCHUI_FORMAT_POLICY = `When the response is an analysis, recommendation, or comparison:
- Use GFM Callouts (\`> [!RECOMMENDATION]\` or \`> [!DECISION]\`)
- Use \`##\` section headings (enabling the inline TOC jump bar)
- Use comparison tables with a \`Verdict\` column (\`PICK\` / \`NO\`)`

function readNumber(value: unknown): number | undefined {
  if (typeof value === 'number' && Number.isFinite(value)) return value
  return undefined
}

function normalizeAttachments(
  attachments: unknown,
): Array<Record<string, unknown>> | undefined {
  if (!Array.isArray(attachments) || attachments.length === 0) {
    return undefined
  }

  const normalized: Array<Record<string, unknown>> = []
  for (const attachment of attachments) {
    if (!attachment || typeof attachment !== 'object') continue
    const source = attachment as Record<string, unknown>

    const id = readString(source.id)
    const name = readString(source.name) || readString(source.fileName)
    const mimeType =
      readString(source.contentType) ||
      readString(source.mimeType) ||
      readString(source.mediaType)
    const size = readNumber(source.size)

    const base64Raw =
      readString(source.content) ||
      readString(source.data) ||
      readString(source.base64) ||
      readString(source.dataUrl)
    const content = stripDataUrlPrefix(base64Raw)
    if (!content) continue

    const type =
      readString(source.type) ||
      (mimeType.toLowerCase().startsWith('image/') ? 'image' : 'file')

    const dataUrl =
      readString(source.dataUrl) ||
      (mimeType ? `data:${mimeType};base64,${content}` : '')

    normalized.push({
      id: id || undefined,
      name: name || undefined,
      fileName: name || undefined,
      type,
      contentType: mimeType || undefined,
      mimeType: mimeType || undefined,
      mediaType: mimeType || undefined,
      content,
      data: content,
      base64: content,
      dataUrl: dataUrl || undefined,
      size,
    })
  }

  return normalized.length > 0 ? normalized : undefined
}

function getChatMessage(
  message: string,
  attachments?: Array<Record<string, unknown>>,
): string {
  if (message.trim().length > 0) return message
  if (attachments && attachments.length > 0) {
    return 'Please review the attached content.'
  }
  return message
}

/**
 * Build OpenAI-compatible multimodal content for portable mode.
 * If there are image attachments, returns an array of content parts;
 * otherwise returns a plain string.
 */
export function buildMultimodalContent(
  message: string,
  attachments?: Array<Record<string, unknown>>,
): string | Array<OpenAICompatContentPart> {
  const imageParts: Array<OpenAICompatContentPart> = []

  if (attachments && attachments.length > 0) {
    for (const att of attachments) {
      const mime = (att.contentType ||
        att.mimeType ||
        att.mediaType ||
        '') as string
      if (!mime.toLowerCase().startsWith('image/')) continue

      let b64 = (att.base64 || att.content || att.data || '') as string
      if (!b64) {
        const dataUrl = (att.dataUrl || '') as string
        if (dataUrl.startsWith('data:') && dataUrl.includes(',')) {
          b64 = dataUrl.split(',')[1]
        }
      }
      if (!b64) continue

      imageParts.push({
        type: 'image_url',
        image_url: { url: `data:${mime};base64,${b64}` },
      })
    }
  }

  if (imageParts.length === 0) {
    return getChatMessage(message, attachments)
  }

  const parts: Array<OpenAICompatContentPart> = []
  const text = message.trim() || 'Please review the attached content.'
  parts.push({ type: 'text', text })
  parts.push(...imageParts)
  return parts
}

type PortableHistoryMessage = {
  role: string
  content: string
}

function normalizePortableHistory(
  value: unknown,
): Array<PortableHistoryMessage> {
  if (!Array.isArray(value) || value.length === 0) return []

  const normalized: Array<PortableHistoryMessage> = []
  for (const entry of value) {
    if (!entry || typeof entry !== 'object') continue
    const record = entry as Record<string, unknown>
    const role = readString(record.role)
    const content = readString(record.content)
    if (!role || !content) continue
    if (role !== 'user' && role !== 'assistant' && role !== 'system') continue
    normalized.push({ role, content })
  }

  return normalized
}

/**
 * Model-switch codes the gateway returns on `POST .../chat[/stream]`:
 * `invalid_model` for a non-string/empty value, `model_not_available` when the
 * provider chain refuses the name at resolution time.
 */
const MODEL_ERROR_CODES = new Set(['invalid_model', 'model_not_available'])

export type ModelErrorEnvelope = {
  message: string
  code: string | null
  param: string | null
}

/**
 * Pull the OpenAI-style error envelope out of a failed `/chat/stream` call.
 *
 *   {"error":{"message":"…","type":"invalid_request_error",
 *             "param":"model","code":"model_not_available"}}
 *
 * That 400 is a plain JSON HTTP response returned BEFORE the SSE stream opens,
 * so it never reaches us as an SSE event — `streamChat` (src/server/hermes-api.ts)
 * raises it as `Hermes chat stream: 400 <body>`. We parse the JSON tail back
 * out so the browser gets the gateway's own `error.message` rather than that
 * wrapper, and can tell a model refusal apart from any other transport failure.
 *
 * Returns null for anything that is not specifically a `model` refusal, so a
 * generic upstream error keeps the existing error path untouched.
 */
function readGatewayErrorEnvelope(raw: string): ModelErrorEnvelope | null {
  const start = raw.indexOf('{')
  if (start < 0) return null
  let parsed: unknown
  try {
    parsed = JSON.parse(raw.slice(start))
  } catch {
    return null
  }
  const error = readRecord((parsed as Record<string, unknown> | null)?.error)
  if (!error) return null
  const message = readString(error.message)
  if (!message) return null
  return {
    message,
    code: readString(error.code) || null,
    param: readString(error.param) || null,
  }
}

export function parseModelErrorEnvelope(
  raw: string,
): ModelErrorEnvelope | null {
  const envelope = readGatewayErrorEnvelope(raw)
  if (!envelope) return null
  const { code, param } = envelope
  if (param !== 'model' && !(code && MODEL_ERROR_CODES.has(code))) return null
  return envelope
}

/**
 * The same pre-stream JSON 400, for a `reasoning_effort` the gateway refuses
 * (`_requested_reasoning_effort`, api_server.py:587). Its `error.message`
 * names every level the gateway accepts, which is the single most useful
 * thing the user can be shown, so it must reach the browser verbatim rather
 * than as the `Hermes chat stream: 400 {…}` transport wrapper.
 *
 * Deliberately NOT folded into `parseModelErrorEnvelope`: that one drives
 * `failModelSwitch`, which rolls the MODEL picker back. A reasoning refusal
 * leaves the model untouched, so routing it there would revert a selection
 * the gateway never rejected.
 */
export function parseReasoningErrorEnvelope(
  raw: string,
): ModelErrorEnvelope | null {
  const envelope = readGatewayErrorEnvelope(raw)
  if (!envelope) return null
  const { code, param } = envelope
  if (param !== 'reasoning_effort' && code !== 'invalid_reasoning_effort') {
    return null
  }
  return envelope
}

function normalizeClaudeErrorMessage(error: unknown): string {
  const raw = error instanceof Error ? error.message : String(error)
  const message = raw.trim()
  if (!message) return 'Claude request failed'
  return message.replace(/\bserver\b/gi, 'Claude')
}

/** Collect the end-of-turn reasoning carried by a `run.completed` payload.
 * The enhanced stream has no reasoning deltas; the assistant entries of
 * `data.messages` persist `reasoning` (or the `reasoning_content` alias)
 * in state.db. Non-empty entries are joined with a blank line, `reasoning`
 * winning over the alias on the same entry. */
export function collectRunReasoning(data: Record<string, unknown>): string {
  const messages = data.messages
  if (!Array.isArray(messages)) return ''
  const parts: Array<string> = []
  for (const raw of messages) {
    const entry = readRecord(raw)
    if (!entry || entry.role !== 'assistant') continue
    const reasoning =
      readString(entry.reasoning) || readString(entry.reasoning_content)
    if (reasoning) parts.push(reasoning)
  }
  return parts.join('\n\n')
}

function getToolName(data: Record<string, unknown>): string {
  const toolCall = readRecord(data.tool_call)
  const tool = readRecord(data.tool)
  const toolFunction = readRecord(toolCall?.function)
  return (
    readString(toolCall?.tool_name) ||
    readString(toolCall?.name) ||
    readString(toolFunction?.name) ||
    readString(tool?.name) ||
    readString(data.tool_name) ||
    readString(data.name) ||
    'tool'
  )
}

function getToolCallId(
  data: Record<string, unknown>,
  runId: string | undefined,
  toolName: string,
): string {
  const toolCall = readRecord(data.tool_call)
  const tool = readRecord(data.tool)
  return (
    readString(toolCall?.id) ||
    readString(tool?.id) ||
    readString(data.tool_call_id) ||
    readString(data.call_id) ||
    readString(data.id) ||
    `${runId || 'run'}:${toolName}`
  )
}

function getToolArgs(data: Record<string, unknown>): unknown {
  const toolCall = readRecord(data.tool_call)
  const toolFunction = readRecord(toolCall?.function)
  return parseJsonIfPossible(
    toolCall?.arguments ?? toolFunction?.arguments ?? data.args,
  )
}

function getToolResultPreview(data: Record<string, unknown>): string {
  const raw = data.result_preview ?? data.result ?? data.output ?? data.message
  if (typeof raw === 'string') return raw
  if (raw === undefined || raw === null) return ''
  try {
    return JSON.stringify(raw, null, 2)
  } catch {
    return String(raw)
  }
}

export const Route = createFileRoute('/api/send-stream')({
  server: {
    handlers: {
      POST: async ({ request }) => {
        // Auth check
        if (!isAuthenticated(request)) {
          return new Response(
            JSON.stringify({ ok: false, error: 'Unauthorized' }),
            { status: 401, headers: { 'Content-Type': 'application/json' } },
          )
        }
        const csrfCheck = requireJsonContentType(request)
        if (csrfCheck) return csrfCheck
        await ensureGatewayProbed()

        // Read body manually to handle large payloads (image attachments
        // can push the JSON body above the default ~1MB parse limit).
        let body: Record<string, unknown> = {}
        try {
          const rawBody = await request.text()
          body = JSON.parse(rawBody) as Record<string, unknown>
        } catch {
          // Fall through — body stays empty, will hit 'message required' below
        }

        const rawSessionKey =
          typeof body.sessionKey === 'string' ? body.sessionKey.trim() : ''
        const headerSessionKey =
          request.headers.get(HERMES_SESSION_KEY_HEADER)?.trim() || ''
        const requestedFriendlyId =
          typeof body.friendlyId === 'string' ? body.friendlyId.trim() : ''
        const message = String(body.message ?? '')
        // `body.thinking` is the composer's reasoning-effort label.
        //
        //   * Reasoning effort — FORWARDED, as of hermes-agent 0.19.15.
        //     `POST /api/sessions/{id}/chat/stream` now reads a per-request
        //     `reasoning_effort` (gateway/platforms/api_server.py:3748, and
        //     :3674 for the non-streaming sibling), validated by
        //     `_requested_reasoning_effort` (api_server.py:587) before the SSE
        //     response is committed — so an unusable level is a plain JSON 400
        //     naming the valid levels, never a silently-defaulted turn and
        //     never a mid-stream error frame. The translation from the
        //     composer's `ThinkingLevel` to that vocabulary lives in exactly
        //     one place, `@/lib/reasoning-effort`, together with the
        //     `adaptive` rationale and the not-sticky contract that obliges
        //     the client to send the level on every turn.
        //
        //     Three defects were fixed here before this became forwardable,
        //     and none of them may come back: the label was handed to the
        //     gateway as `system_message` (which the agent applies verbatim
        //     as the turn's ephemeral system prompt, so the run's system
        //     prompt was the literal string 'low'), it was echoed to the
        //     client as the `thinking` event's text, and it was written into
        //     the final assistant message's thinking block — all three
        //     displacing the reasoning the model actually produced.
        //     `reasoning_effort` is a separate field from all of those; the
        //     label still never appears in a prompt or in a rendered message.
        //
        const reasoningEffort = toReasoningEffort(body.thinking)
        const attachments = normalizeAttachments(body.attachments)
        const history = normalizePortableHistory(body.history)
        if (!message.trim() && (!attachments || attachments.length === 0)) {
          return new Response(
            JSON.stringify({ ok: false, error: 'message required' }),
            {
              status: 400,
              headers: { 'Content-Type': 'application/json' },
            },
          )
        }

        // Fail closed on the profile scope BEFORE resolving a session key and
        // before any local state mutation. A raw session ID resolved in the
        // wrong profile's state.db is the cross-profile collision the whole
        // mechanism exists to prevent, and a queued/persisted run must never
        // record a send the gateway could have misrouted.
        const profile = readProfile(body.profile)
        if (profile) {
          try {
            await assertProfileServed(profile)
          } catch (err) {
            if (!isProfileScopeError(err)) throw err
            return new Response(
              JSON.stringify({ ok: false, error: (err as Error).message }),
              {
                status: profileErrorStatus(err),
                headers: { 'Content-Type': 'application/json' },
              },
            )
          }
        }

        // Resolve session key
        let sessionKey: string
        let resolvedFriendlyId: string
        try {
          const resolved = await resolveSessionKey({
            rawSessionKey,
            friendlyId: requestedFriendlyId,
            defaultKey: 'main',
          })
          sessionKey = resolved.sessionKey
          resolvedFriendlyId = resolved.sessionKey
        } catch (err) {
          const errorMsg = normalizeClaudeErrorMessage(err)
          if (errorMsg === 'session not found') {
            return new Response(
              JSON.stringify({ ok: false, error: 'session not found' }),
              {
                status: 404,
                headers: { 'Content-Type': 'application/json' },
              },
            )
          }
          return new Response(JSON.stringify({ ok: false, error: errorMsg }), {
            status: 500,
            headers: { 'Content-Type': 'application/json' },
          })
        }

        // Check if the selected model is a local provider model — force portable + direct routing
        let chatMode = getChatMode()
        let localBaseUrl: string | undefined
        const requestModel = typeof body.model === 'string' ? body.model : ''
        const bareModel = requestModel.includes('/')
          ? requestModel.split('/').slice(1).join('/')
          : requestModel
        if (requestModel) {
          const discoveredModels = getDiscoveredModels()
          const localMatch = discoveredModels.find(
            (m) => m.id === requestModel || m.id === bareModel,
          )
          if (localMatch) {
            const providerDef = getLocalProviderDef(localMatch.provider)
            if (providerDef) {
              chatMode = 'portable'
              localBaseUrl = providerDef.baseUrl
            }
          }
        }
        if (chatMode === 'portable' && sessionKey === 'new') {
          sessionKey = crypto.randomUUID()
          resolvedFriendlyId = sessionKey
        }
        let stableSessionKey =
          headerSessionKey ||
          requestedFriendlyId ||
          rawSessionKey ||
          resolvedFriendlyId ||
          sessionKey
        if (stableSessionKey === 'new') {
          stableSessionKey = sessionKey
        }

        // Create streaming response using the SHARED server connection
        const encoder = new TextEncoder()
        let streamClosed = false
        let activeRunId: string | null = null
        let activeRunSessionKey: string | null = null
        let persistedRunReady: Promise<unknown> | null = null
        let unregisterTimer: ReturnType<typeof setTimeout> | null = null
        let streamTimeoutTimer: ReturnType<typeof setTimeout> | null = null
        let hbSignalTimer: ReturnType<typeof setInterval> | null = null
        let heartbeatTimer: ReturnType<typeof setInterval> | null = null
        const abortController = new AbortController()
        let closeStream = () => {
          streamClosed = true
        }

        const stream = new ReadableStream({
          async start(controller) {
            let lastClientEventAt = Date.now()
            const enqueueRaw = (payload: string) => {
              if (streamClosed) return
              controller.enqueue(encoder.encode(payload))
            }
            const sendEvent = (event: string, data: unknown) => {
              if (streamClosed) return
              lastClientEventAt = Date.now()
              const payload = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`
              enqueueRaw(payload)
            }

            // Cloudflare Tunnel/Access can otherwise leave small SSE streams idle
            // long enough that the browser-side fetch is canceled before visible
            // assistant chunks arrive. Send an initial padding comment and a
            // lightweight recognized event periodically so public Workspace chats
            // do not sit at "Thinking…" until the frontend reports failure.
            enqueueRaw(`: ${' '.repeat(2048)}\n\n`)
            hbSignalTimer = setInterval(() => {
              if (streamClosed) return
              if (Date.now() - lastClientEventAt < 10_000) return
              // Heartbeat to keep Cloudflare/Access from culling the SSE stream.
              // Use a dedicated hb_signal event (not 'thinking') so it does not
              // pollute the TUI activity card with fake thinking text. Send a
              // tiny SSE comment as the actual keepalive byte.
              sendEvent('hb_signal', { sessionKey })
              enqueueRaw(': keepalive\n\n')
            }, 10_000)

            closeStream = () => {
              if (streamClosed) return
              streamClosed = true
              if (hbSignalTimer) {
                clearInterval(hbSignalTimer)
                hbSignalTimer = null
              }
              if (heartbeatTimer) {
                clearInterval(heartbeatTimer)
                heartbeatTimer = null
              }
              if (unregisterTimer) {
                clearTimeout(unregisterTimer)
                unregisterTimer = null
              }
              if (streamTimeoutTimer) {
                clearTimeout(streamTimeoutTimer)
                streamTimeoutTimer = null
              }
              if (activeRunId) {
                unregisterActiveSendRun(activeRunId)
                activeRunId = null
              }
              abortController.abort()
              try {
                controller.close()
              } catch {
                // ignore
              }
            }

            // Keep the SSE stream alive during long agent processing (tool calls,
            // slow LLM responses on large contexts). Without this the client-side
            // no-activity timer fires after 2-3 min and aborts the stream.
            heartbeatTimer = setInterval(() => {
              sendEvent('heartbeat', { timestamp: Date.now() })
            }, 30_000)

            const persistRunStarted = (
              runId: string | undefined,
              runSessionKey: string,
              friendlyId: string,
            ) => {
              if (!runId || persistedRunReady) return
              // Store under the composite `profile::sessionId`. Session ids are
              // not unique across profiles, so a bare key lets two profiles'
              // same-id sessions overwrite each other's run state — and the
              // active-run poller would then read the wrong profile's run.
              // `scopeKey` is identity when unscoped. The reader
              // (`/api/sessions/:key/active-run`) composes the same key.
              const runStoreKey = scopeKey(profile, runSessionKey)
              activeRunSessionKey = runStoreKey
              persistedRunReady = createPersistedRun({
                runId,
                sessionKey: runStoreKey,
                friendlyId,
              }).catch(() => null)
            }

            const persistActiveRun = (
              write: (sessionKey: string, runId: string) => Promise<unknown>,
            ) => {
              if (!activeRunId || !activeRunSessionKey) return
              const runId = activeRunId
              const runSessionKey = activeRunSessionKey
              void (persistedRunReady ?? Promise.resolve())
                .then(() => write(runSessionKey, runId))
                .catch(() => null)
            }

            try {
              if (chatMode === 'portable') {
                const runId = crypto.randomUUID()
                const portableSessionKey = sessionKey

                // Ensure session exists (user message appended after building history)
                ensureLocalSession(
                  portableSessionKey,
                  typeof body.model === 'string' ? body.model : undefined,
                )
                const portableFriendlyId =
                  resolvedFriendlyId ||
                  requestedFriendlyId ||
                  rawSessionKey ||
                  portableSessionKey
                let accumulated = ''

                activeRunId = runId
                registerActiveSendRun(runId)
                persistRunStarted(runId, portableSessionKey, portableFriendlyId)
                unregisterTimer = setTimeout(() => {
                  if (activeRunId) {
                    unregisterActiveSendRun(activeRunId)
                    activeRunId = null
                  }
                }, SEND_STREAM_RUN_TIMEOUT_MS)

                sendEvent('started', {
                  runId,
                  sessionKey: portableSessionKey,
                  friendlyId: portableFriendlyId,
                })

                try {
                  const userContent = buildMultimodalContent(
                    message,
                    attachments,
                  )
                  // Inject locale preference so the agent responds in the user's language
                  const locale =
                    typeof body.locale === 'string' ? body.locale.trim() : ''
                  const localeSystemMsg: Array<OpenAICompatMessage> =
                    locale && locale !== 'en'
                      ? [
                          {
                            role: 'system',
                            content: `Respond in ${locale === 'es' ? 'Spanish' : locale === 'fr' ? 'French' : locale === 'zh' ? 'Chinese' : locale === 'zh-TW' ? 'Traditional Chinese' : locale === 'de' ? 'German' : locale === 'ja' ? 'Japanese' : locale === 'ko' ? 'Korean' : locale === 'pt' ? 'Portuguese' : locale === 'ru' ? 'Russian' : locale === 'ar' ? 'Arabic' : 'English'}. The user's interface is set to this language.`,
                          },
                        ]
                      : []
                  const formatSystemMsg: Array<OpenAICompatMessage> = [
                    {
                      role: 'system',
                      content: SWITCHUI_FORMAT_POLICY,
                    },
                  ]
                  // Load persisted history for this session, then append user message
                  const persistedMessages = getLocalMessages(portableSessionKey)
                  const persistedHistory = persistedMessages.map((m) => ({
                    role: m.role as 'user' | 'assistant' | 'system',
                    content: m.content,
                  }))
                  // Persist user message AFTER reading history to avoid duplication
                  appendLocalMessage(portableSessionKey, {
                    id: crypto.randomUUID(),
                    role: 'user',
                    content:
                      typeof body.message === 'string' ? body.message : '',
                    timestamp: Date.now(),
                  })
                  // Use persisted history if available, otherwise fall back to client-sent history
                  const effectiveHistory =
                    persistedHistory.length > 0 ? persistedHistory : history
                  const portableMessages: Array<OpenAICompatMessage> = [
                    ...localeSystemMsg,
                    ...formatSystemMsg,
                    ...effectiveHistory,
                    {
                      role: 'user',
                      content: userContent,
                    },
                  ]
                  // Vanilla Hermes Agent (>=v0.12.x) ships a structured
                  // Responses-API streaming surface at POST /v1/responses
                  // that carries full tool args + results, unlike the
                  // /v1/chat/completions surface which only emits a thin
                  // hermes.tool.progress lifecycle event. When the user
                  // opts into the Responses path AND we're talking to the
                  // local Hermes gateway (no localBaseUrl override), use
                  // it so the TUI tool card can render INPUT JSON and
                  // tool output text live during the run. Falls back
                  // automatically on any error to the existing
                  // openaiChat path.
                  const useResponsesApi =
                    process.env.HERMES_USE_RESPONSES === '1' && !localBaseUrl
                  if (useResponsesApi) {
                    const responseThinking = ''
                    // Track tool calls by callId so a `tool.completed`
                    // followed by `tool.output` can carry the full
                    // arguments forward without losing them.
                    const toolStateByCallId = new Map<
                      string,
                      {
                        name: string
                        args: Record<string, unknown> | string | null
                      }
                    >()
                    // Track callIds that have received `tool.completed` but
                    // not yet `tool.output`. On stream end we sweep any
                    // remaining IDs to 'complete' so no spinner is orphaned.
                    const awaitingOutput = new Set<string>()
                    try {
                      const responsesStream = streamResponses({
                        input: typeof message === 'string' ? message : '',
                        conversationHistory: effectiveHistory,
                        model:
                          typeof body.model === 'string'
                            ? body.model
                            : undefined,
                        sessionId: portableSessionKey,
                        stableSessionKey,
                        signal: abortController.signal,
                        profile,
                      })
                      for await (const ev of responsesStream) {
                        if (ev.kind === 'text.delta') {
                          accumulated += ev.delta
                          persistActiveRun((runSessionKey, activeId) =>
                            appendRunText(
                              runSessionKey,
                              activeId,
                              accumulated,
                              { replace: true },
                            ),
                          )
                          sendEvent('chunk', {
                            text: accumulated,
                            fullReplace: true,
                            sessionKey: portableSessionKey,
                            runId,
                          })
                          continue
                        }
                        if (ev.kind === 'tool.started') {
                          toolStateByCallId.set(ev.callId, {
                            name: ev.name,
                            args: ev.args,
                          })
                          const argsForCard =
                            ev.args && typeof ev.args === 'object'
                              ? ev.args
                              : undefined
                          persistActiveRun((runSessionKey, activeId) =>
                            upsertRunToolCall(runSessionKey, activeId, {
                              id: ev.callId,
                              name: ev.name,
                              phase: 'calling',
                              args: argsForCard,
                            }),
                          )
                          sendEvent('tool', {
                            phase: 'calling',
                            name: ev.name,
                            toolCallId: ev.callId,
                            args: argsForCard,
                            sessionKey: portableSessionKey,
                            runId,
                          })
                          continue
                        }
                        if (ev.kind === 'tool.completed') {
                          // Mark as complete but keep the args+result we
                          // accumulated so the card stays expandable.
                          // Vanilla emits tool.completed BEFORE the
                          // matching function_call_output, so we
                          // intentionally do not flip phase to 'complete'
                          // until the output arrives. Otherwise the card
                          // briefly flashes "done" with no result text.
                          // Track this callId so the stream-end sweep can
                          // resolve it if tool.output never arrives.
                          awaitingOutput.add(ev.callId)
                          continue
                        }
                        if (ev.kind === 'tool.output') {
                          const state = toolStateByCallId.get(ev.callId)
                          const argsForCard =
                            state?.args && typeof state.args === 'object'
                              ? state.args
                              : undefined
                          const name = state?.name || 'tool'
                          // Happy path: output arrived — no sweep needed.
                          awaitingOutput.delete(ev.callId)
                          persistActiveRun((runSessionKey, activeId) =>
                            upsertRunToolCall(runSessionKey, activeId, {
                              id: ev.callId,
                              name,
                              phase: 'complete',
                              args: argsForCard,
                              result: ev.output,
                            }),
                          )
                          sendEvent('tool', {
                            phase: 'complete',
                            name,
                            toolCallId: ev.callId,
                            args: argsForCard,
                            result: ev.output,
                            sessionKey: portableSessionKey,
                            runId,
                          })
                          continue
                        }
                        if (ev.kind === 'completed') {
                          // Final terminal event — fall through to the
                          // shared 'done' emit below.
                          break
                        }
                        throw new Error(ev.error)
                      }
                      // Stream-end sweep: resolve any tool cards that
                      // received tool.completed but never got tool.output.
                      // Happy path: awaitingOutput is empty (no-op).
                      for (const orphanEvent of resolveOrphanedToolCards({
                        awaitingOutput,
                        toolStateByCallId,
                        sessionKey: portableSessionKey,
                        runId,
                      })) {
                        persistActiveRun((runSessionKey, activeId) =>
                          upsertRunToolCall(runSessionKey, activeId, {
                            id: orphanEvent.toolCallId,
                            name: orphanEvent.name,
                            phase: 'complete',
                            args: orphanEvent.args,
                            result: undefined,
                          }),
                        )
                        sendEvent('tool', orphanEvent)
                      }
                      awaitingOutput.clear()
                      appendLocalMessage(portableSessionKey, {
                        id: crypto.randomUUID(),
                        role: 'assistant',
                        content: accumulated,
                        timestamp: Date.now(),
                      })
                      touchLocalSession(portableSessionKey)
                      persistActiveRun((runSessionKey, activeId) =>
                        markRunStatus(runSessionKey, activeId, 'complete'),
                      )
                      sendEvent('done', {
                        state: 'complete',
                        sessionKey: portableSessionKey,
                        runId,
                        message: {
                          role: 'assistant',
                          content: [
                            ...(responseThinking.length > 0
                              ? [
                                  {
                                    type: 'thinking',
                                    thinking: responseThinking,
                                  },
                                ]
                              : []),
                            { type: 'text', text: accumulated },
                          ],
                        },
                      })
                      closeStream()
                      return
                    } catch (err) {
                      // A profile-scope failure is never a transport problem —
                      // falling back would just retry against a topology we
                      // already proved can't honour the prefix. Surface it.
                      if (isProfileScopeError(err)) throw err
                      // Log and fall through to the openaiChat path so a
                      // misconfigured /v1/responses surface (older agent,
                      // CORS issue, network blip) doesn't break the chat.
                      console.warn(
                        '[send-stream] /v1/responses path failed, falling back to /v1/chat/completions:',
                        err,
                      )
                      // Reset accumulated so the fallback starts clean.
                      accumulated = ''
                    }
                  }

                  const chatStream = await openaiChat(portableMessages, {
                    model: localBaseUrl
                      ? bareModel
                      : typeof body.model === 'string'
                        ? body.model
                        : undefined,
                    temperature:
                      typeof body.temperature === 'number'
                        ? body.temperature
                        : undefined,
                    signal: abortController.signal,
                    stream: true,
                    sessionId: portableSessionKey,
                    stableSessionKey,
                    baseUrl: localBaseUrl,
                    profile,
                  })

                  let chatThinking = ''
                  let toolEventCount = 0
                  for await (const chunk of chatStream) {
                    if (chunk.type === 'reasoning') {
                      chatThinking += chunk.text
                      persistActiveRun((runSessionKey, activeId) =>
                        setRunThinking(runSessionKey, activeId, chatThinking),
                      )
                      // Emit the reasoning text the model actually produced.
                      // This used to send `thinking` — the *effort label*
                      // ('low'/'adaptive'/…) read off the request body — which
                      // meant the thinking pane rendered the literal word
                      // "low" and the accumulated `chatThinking` stream was
                      // built up and then thrown away.
                      sendEvent('thinking', {
                        text: chatThinking,
                        sessionKey: portableSessionKey,
                        runId,
                      })
                    } else if (chunk.type === 'tool') {
                      // Prefer the gateway's stable tool_call_id so 'running'
                      // and 'completed' events for the same call collapse to
                      // one card row. Fall back to a synthetic id only when
                      // the upstream payload lacks one (older Hermes builds).
                      toolEventCount += 1
                      const toolCallId =
                        chunk.toolCallId ||
                        `${runId}:${chunk.name}:${toolEventCount}`
                      // Map upstream status -> internal phase. 'running'
                      // arrives at tool start; 'completed' at finish.
                      // Missing status (back-compat path) is treated as a
                      // one-shot 'calling' to mirror the previous behavior.
                      const phase =
                        chunk.status === 'completed'
                          ? 'complete'
                          : chunk.status === 'running'
                            ? 'calling'
                            : 'start'
                      persistActiveRun((runSessionKey, activeId) =>
                        upsertRunToolCall(runSessionKey, activeId, {
                          id: toolCallId,
                          name: chunk.name || 'tool',
                          phase,
                          preview: chunk.label,
                        }),
                      )
                      sendEvent('tool', {
                        phase,
                        name: chunk.name,
                        toolCallId,
                        preview: chunk.label,
                        sessionKey: portableSessionKey,
                        runId,
                      })
                    } else {
                      accumulated += chunk.text
                      persistActiveRun((runSessionKey, activeId) =>
                        appendRunText(runSessionKey, activeId, accumulated, {
                          replace: true,
                        }),
                      )
                      sendEvent('chunk', {
                        text: accumulated,
                        fullReplace: true,
                        sessionKey: portableSessionKey,
                        runId,
                      })
                    }
                  }

                  // Persist assistant response to local session store
                  appendLocalMessage(portableSessionKey, {
                    id: crypto.randomUUID(),
                    role: 'assistant',
                    content: accumulated,
                    timestamp: Date.now(),
                  })
                  touchLocalSession(portableSessionKey)

                  persistActiveRun((runSessionKey, activeId) =>
                    markRunStatus(runSessionKey, activeId, 'complete'),
                  )
                  sendEvent('done', {
                    state: 'complete',
                    sessionKey: portableSessionKey,
                    runId,
                    message: {
                      role: 'assistant',
                      content: [
                        // Same defect as the 'thinking' event above: this used
                        // to persist the request's effort label as the final
                        // message's thinking block. `chatThinking` is the
                        // reasoning the model streamed on this run — the
                        // `responseThinking` used in the /v1/responses branch
                        // is a different (always-empty) variable in a scope
                        // this path never enters.
                        ...(chatThinking
                          ? [{ type: 'thinking', thinking: chatThinking }]
                          : []),
                        { type: 'text', text: accumulated },
                      ],
                    },
                  })
                  closeStream()
                } catch (err) {
                  if (!streamClosed) {
                    // Persist any partial text accumulated before the error so a
                    // long response that fails near the end is not silently lost
                    // from the local session store. Mirrors the success-path
                    // append above. See #128.
                    if (accumulated) {
                      appendLocalMessage(portableSessionKey, {
                        id: crypto.randomUUID(),
                        role: 'assistant',
                        content: accumulated,
                        timestamp: Date.now(),
                      })
                      touchLocalSession(portableSessionKey)
                    }
                    const errorMessage = normalizeClaudeErrorMessage(err)
                    persistActiveRun((runSessionKey, activeId) =>
                      markRunStatus(
                        runSessionKey,
                        activeId,
                        'error',
                        errorMessage,
                      ),
                    )
                    sendEvent('error', {
                      message: errorMessage,
                      sessionKey: portableSessionKey,
                      runId,
                    })
                    closeStream()
                  }
                }
                return
              }

              if (!getGatewayCapabilities().sessions) {
                throw new Error(SESSIONS_API_UNAVAILABLE_MESSAGE)
              }

              if (SESSION_BOOTSTRAP_KEYS.has(sessionKey)) {
                // 'main' should land in the user's existing main chat,
                // not spin up a brand new session every time. Skip cron
                // and Operations per-agent sessions so the orchestrator
                // chat doesn't latch onto them.
                let reused: string | null = null
                // listSessions() is unscoped (active profile), so reusing its
                // 'main' pick under an explicit profile would latch onto a
                // foreign session ID. Scoped sends always create instead.
                if (sessionKey === 'main' && !profile) {
                  try {
                    reused = await resolveMainSessionId({ listSessions })
                  } catch {
                    // fall through to createSession()
                  }
                }
                if (reused) {
                  sessionKey = reused
                  resolvedFriendlyId = reused
                } else {
                  const session = await createSession(undefined, profile)
                  sessionKey = session.id
                  resolvedFriendlyId = session.id
                }
                if (stableSessionKey === 'new') {
                  stableSessionKey = sessionKey
                }
              }

              let startedSent = false
              // In enhanced mode, the HTTP stream response delivers all events
              // directly to useStreamingMessage. Skip publishChatEvent to prevent
              // useRealtimeChatHistory from creating duplicate message bubbles.
              const skipPublish = true

              // Mid-run tool polling: vanilla Hermes Agent currently does not
              // emit tool.* SSE events live (callback signature drift). Until
              // upstream fixes that, we synthesize live tool events by polling
              // the agent's session messages every ~1.5s during the run and
              // emitting any new tool calls as event: tool with phase complete
              // as soon as their tool_result message lands. The Workspace
              // chat-store dedupes by tool_call_id so this is safe alongside
              // any real live events that might arrive.
              const syntheticLiveToolTracker = createSyntheticLiveToolTracker()
              let liveRunActive = true
              // Poll a bounded tail instead of refetching the entire transcript
              // every tick. The tracker is primed from the same tail at run start,
              // so old tool calls are not re-emitted while new calls can still
              // advance from calling -> complete/error.
              const livePollIntervalMs = 1500
              const liveToolMessageLimit = 100
              const LIVE_POLL_MAX_CONSECUTIVE_FAILURES = 5
              const livePollerPromise = (async () => {
                // Prime the tracker inside the concurrent poller rather than
                // delaying streamChat() and first-token delivery.
                try {
                  const baseline = (await getSessionMessagesFromAgent(
                    sessionKey,
                    { limit: liveToolMessageLimit },
                    profile,
                  )) as unknown as Array<Record<string, unknown>>
                  if (Array.isArray(baseline)) {
                    collectSyntheticLiveToolEvents({
                      messages: baseline,
                      tracker: syntheticLiveToolTracker,
                      sessionKey,
                      runId: activeRunId ?? undefined,
                    })
                  }
                } catch {}
                // Initial small delay so the agent has time to ingest the
                // user message before we start asking for session state.
                await new Promise((r) => setTimeout(r, 600))
                let livePollConsecutiveFailures = 0
                const shouldStopLivePoll = () => !liveRunActive || streamClosed
                for (;;) {
                  if (shouldStopLivePoll()) break
                  try {
                    const allMsgs = (await getSessionMessagesFromAgent(
                      sessionKey,
                      { limit: liveToolMessageLimit },
                      profile,
                    )) as unknown as Array<Record<string, unknown>>
                    livePollConsecutiveFailures = 0
                    if (!Array.isArray(allMsgs) || allMsgs.length === 0) {
                      await new Promise((r) =>
                        setTimeout(r, livePollIntervalMs),
                      )
                      continue
                    }
                    const syntheticEvents = collectSyntheticLiveToolEvents({
                      messages: allMsgs,
                      tracker: syntheticLiveToolTracker,
                      sessionKey,
                      runId: activeRunId ?? undefined,
                    })
                    if (syntheticEvents.length === 0) {
                      await new Promise((r) =>
                        setTimeout(r, livePollIntervalMs),
                      )
                      continue
                    }
                    for (const synthetic of syntheticEvents) {
                      sendEvent('tool', synthetic)
                    }
                  } catch {
                    // Best-effort polling; tolerate transient errors but stop
                    // after too many consecutive failures to avoid silent loops.
                    livePollConsecutiveFailures++
                    if (
                      livePollConsecutiveFailures >=
                      LIVE_POLL_MAX_CONSECUTIVE_FAILURES
                    ) {
                      console.warn(
                        `[send-stream] live tool poller: ${livePollConsecutiveFailures} consecutive failures for session ${sessionKey}; stopping poller`,
                      )
                      break
                    }
                  }
                  await new Promise((r) => setTimeout(r, livePollIntervalMs))
                }
              })()

              try {
                await streamChat(
                  sessionKey,
                  {
                    // Hermes session-chat reads multimodal parts from `message`;
                    // its separate `attachments` field is not an agent input.
                    message: buildMultimodalContent(message, attachments),
                    model:
                      typeof body.model === 'string' ? body.model : undefined,
                    // The picker's level for THIS turn. Per-request and not
                    // sticky, so it rides along on every send — see the note
                    // at the body parse above.
                    reasoning_effort: reasoningEffort,
                    // Ephemeral system message containing SwitchUI presentation policy
                    // for analytical answers, comparisons, and recommendations.
                    system_message: SWITCHUI_FORMAT_POLICY,
                    attachments: attachments || undefined,
                  },
                  {
                    signal: abortController.signal,
                    stableSessionKey,
                    profile,
                    async onEvent({ event, data }) {
                      const sessionKeyFromEvent =
                        typeof data.session_id === 'string' &&
                        data.session_id.trim()
                          ? data.session_id
                          : sessionKey
                      const runId =
                        typeof data.run_id === 'string' && data.run_id.trim()
                          ? data.run_id
                          : (activeRunId ?? undefined)

                      if (runId && !activeRunId) {
                        activeRunId = runId
                        registerActiveSendRun(runId)
                        persistRunStarted(
                          runId,
                          sessionKeyFromEvent,
                          sessionKeyFromEvent,
                        )
                        unregisterTimer = setTimeout(() => {
                          if (activeRunId) {
                            unregisterActiveSendRun(activeRunId)
                            activeRunId = null
                          }
                        }, SEND_STREAM_RUN_TIMEOUT_MS)
                      }

                      if (!startedSent && runId) {
                        startedSent = true
                        sendEvent('started', {
                          runId,
                          sessionKey: sessionKeyFromEvent,
                          friendlyId: sessionKeyFromEvent,
                        })
                      }

                      // Live "compacting…" chip (#364). Additive: the event
                      // still falls through to its own handler below.
                      if (isCompactionStartSignal(event, data)) {
                        sendEvent('compaction', {
                          phase: 'start',
                          sessionKey: sessionKeyFromEvent,
                          runId,
                        })
                      }

                      if (event === 'run.started') {
                        // The EFFECTIVE model for this run, straight from the
                        // gateway. This is the only trustworthy confirmation
                        // of a per-session model switch: `/v1/chat/completions`
                        // merely echoes back whatever `model` it was sent, and
                        // `GET /v1/models` is the server's own identity plus
                        // route aliases, not a catalog. Forwarding it lets the
                        // composer show what actually answered rather than
                        // what we asked for, so a silent server-side fallback
                        // is visible instead of masked by local picker state.
                        const effectiveModel = readString(data.model)
                        if (effectiveModel) {
                          sendEvent('model_effective', {
                            model: effectiveModel,
                            sessionKey: sessionKeyFromEvent,
                            runId,
                          })
                        }
                        const userMessage =
                          data.user_message &&
                          typeof data.user_message === 'object'
                            ? (data.user_message as Record<string, unknown>)
                            : null
                        if (userMessage) {
                          void userMessage
                        }
                        return
                      }

                      if (event === 'message.started') {
                        const eventMessage =
                          data.message && typeof data.message === 'object'
                            ? (data.message as Record<string, unknown>)
                            : {}
                        const translated = {
                          message: {
                            id: eventMessage.id,
                            role: 'assistant',
                            content: [],
                          },
                          sessionKey: sessionKeyFromEvent,
                          runId,
                        }
                        sendEvent('message', translated)
                        return
                      }

                      if (event === 'assistant.completed') {
                        // Send full content as a chunk — covers cases where
                        // deltas were missed or response was too short for streaming
                        const content =
                          typeof data.content === 'string' ? data.content : ''
                        if (content) {
                          persistActiveRun((runSessionKey, activeId) =>
                            appendRunText(runSessionKey, activeId, content, {
                              replace: true,
                            }),
                          )
                          const translated = {
                            text: content,
                            fullReplace: true,
                            sessionKey: sessionKeyFromEvent,
                            runId,
                          }
                          sendEvent('chunk', translated)
                        }
                        return
                      }

                      // ── Standing-goal continuations (agent ≥ 0.19.14) ────
                      //
                      // `_evaluate_goal_after_turn` (installed
                      // gateway/platforms/api_server.py:3544) runs the judge
                      // after every completed turn of a session that has a
                      // goal, and the stream loop acts on its verdict. Two
                      // events come out of it, and their ORDER is the contract
                      // (measured live on a throwaway session, 2026-08-13):
                      //
                      //   assistant.completed  message_id=A
                      //   goal.status          message_id=A  ← verdict for A
                      //   goal.continuation    message_id=B  ← B starts NOW
                      //   message.started      id=B
                      //   assistant.delta …    → belong to B, not to A
                      //
                      // So `goal.continuation` is a TURN BOUNDARY, not a
                      // notification: the deltas after it are a new assistant
                      // message. Forwarding it is what lets the browser seal
                      // the finished turn instead of appending the next one to
                      // it (the visible failure mode is one giant merged
                      // message). See use-streaming-message.ts.
                      //
                      // Neither event fires on a session with no goal, which
                      // is every session by default — hence no behaviour
                      // change for the 99% case.
                      if (event === 'goal.status') {
                        // The judge's own line, already user-facing text
                        // ("↻ Continuing toward goal (1/3): …", "✓ Goal
                        // achieved …", "⏸ Goal paused — 3/3 turns used …").
                        // Nothing to render without it, so drop the empty case
                        // rather than emit a blank card.
                        const judgeMessage = readString(data.message)
                        if (!judgeMessage) return
                        sendEvent('goal_status', {
                          message: judgeMessage,
                          status: readString(data.status) || 'active',
                          verdict: readString(data.verdict) || undefined,
                          shouldContinue: data.should_continue === true,
                          // `capped: true` marks the per-request backstop
                          // (MAX_GOAL_CONTINUATIONS_PER_REQUEST = 10,
                          // api_server.py:243) rather than a judge verdict.
                          capped: data.capped === true,
                          turnsUsed: Number(data.turns_used) || 0,
                          maxTurns: Number(data.max_turns) || 0,
                          messageId: readString(data.message_id) || undefined,
                          sessionKey: sessionKeyFromEvent,
                          runId,
                        })
                        return
                      }

                      if (event === 'goal.continuation') {
                        // `continuation_prompt` is deliberately NOT forwarded:
                        // it is a ~400-character boilerplate re-statement of
                        // the goal that the agent sends to itself, and putting
                        // it in the browser would only invite rendering it as
                        // a user message the user never wrote.
                        sendEvent('goal_continuation', {
                          messageId: readString(data.message_id) || undefined,
                          turn: Number(data.turn) || 0,
                          turnsUsed: Number(data.turns_used) || 0,
                          maxTurns: Number(data.max_turns) || 0,
                          status: readString(data.status) || 'active',
                          sessionKey: sessionKeyFromEvent,
                          runId,
                        })
                        return
                      }

                      if (event === 'assistant.delta') {
                        const delta =
                          typeof data.delta === 'string' ? data.delta : ''
                        if (!delta) return
                        persistActiveRun((runSessionKey, activeId) =>
                          appendRunText(runSessionKey, activeId, delta),
                        )
                        const translated = {
                          text: delta,
                          sessionKey: sessionKeyFromEvent,
                          runId,
                        }
                        sendEvent('chunk', translated)
                        return
                      }

                      if (event.startsWith('subagent.')) {
                        const subagentId = readString(data.subagent_id)
                        if (!subagentId) return
                        const kind = event.slice('subagent.'.length)
                        const inputTokens = Number(data.input_tokens) || 0
                        const outputTokens = Number(data.output_tokens) || 0
                        const reasoningTokens =
                          Number(data.reasoning_tokens) || 0
                        sendEvent('delegation', {
                          kind,
                          subagentId,
                          parentId: readString(data.parent_id) || undefined,
                          childSessionId:
                            readString(data.child_session_id) || undefined,
                          agentId: readString(data.agent_id) || undefined,
                          depth: Number.isFinite(Number(data.depth))
                            ? Number(data.depth)
                            : undefined,
                          goal: readString(data.goal) || undefined,
                          model: readString(data.model) || undefined,
                          status:
                            readString(data.status) ||
                            (kind === 'complete' ? 'completed' : 'running'),
                          toolName: readString(data.tool_name) || undefined,
                          text:
                            readString(data.text) ||
                            readString(data.tool_preview) ||
                            undefined,
                          summary:
                            readString(data.summary) ||
                            readString(data.output_tail) ||
                            undefined,
                          toolCount: Number.isFinite(Number(data.tool_count))
                            ? Number(data.tool_count)
                            : undefined,
                          tokenCount:
                            inputTokens + outputTokens + reasoningTokens ||
                            undefined,
                          durationMs: Number.isFinite(
                            Number(data.duration_seconds),
                          )
                            ? Number(data.duration_seconds) * 1000
                            : undefined,
                          sessionKey: sessionKeyFromEvent,
                          runId,
                        })
                        return
                      }

                      if (
                        event === 'tool.pending' ||
                        event === 'tool.started' ||
                        event === 'tool.calling' ||
                        event === 'tool.running'
                      ) {
                        const toolName = getToolName(data)
                        const preview =
                          typeof data.preview === 'string'
                            ? data.preview
                            : undefined
                        const translated = {
                          phase:
                            event === 'tool.pending' || event === 'tool.started'
                              ? 'start'
                              : 'calling',
                          name: toolName,
                          toolCallId: getToolCallId(data, runId, toolName),
                          args: getToolArgs(data),
                          preview,
                          sessionKey: sessionKeyFromEvent,
                          runId,
                        }
                        persistActiveRun((runSessionKey, activeId) =>
                          upsertRunToolCall(runSessionKey, activeId, {
                            id: translated.toolCallId,
                            name: toolName,
                            phase: translated.phase,
                            args: translated.args,
                            preview,
                          }),
                        )
                        sendEvent('tool', translated)
                        return
                      }

                      if (event === 'tool.progress') {
                        const delta = readString(data.delta)
                        const toolName = getToolName(data)
                        // `_thinking` progress is the assistant's visible
                        // answer text truncated to 500 chars, NOT reasoning.
                        // Forwarding it as a `thinking` event duplicated the
                        // answer into the reasoning pane; reasoning arrives
                        // end-of-turn on `run.completed`.
                        if (toolName === '_thinking') return
                        if (toolName === 'tool') {
                          if (!delta) return
                          persistActiveRun((runSessionKey, activeId) =>
                            setRunThinking(runSessionKey, activeId, delta),
                          )
                          const translated = {
                            text: delta,
                            sessionKey: sessionKeyFromEvent,
                            runId,
                          }
                          sendEvent('thinking', translated)
                          return
                        }
                        const translated = {
                          phase: 'calling',
                          name: toolName,
                          toolCallId: getToolCallId(data, runId, toolName),
                          args: getToolArgs(data),
                          result: delta || undefined,
                          sessionKey: sessionKeyFromEvent,
                          runId,
                        }
                        persistActiveRun((runSessionKey, activeId) =>
                          upsertRunToolCall(runSessionKey, activeId, {
                            id: translated.toolCallId,
                            name: toolName,
                            phase: 'calling',
                            args: translated.args,
                            result: translated.result,
                          }),
                        )
                        sendEvent('tool', translated)
                        return
                      }

                      if (event === 'tool.completed') {
                        const toolName = getToolName(data)
                        const resultPreview = getToolResultPreview(data)
                        const translated = {
                          phase: 'complete',
                          name: toolName,
                          toolCallId: getToolCallId(data, runId, toolName),
                          args: getToolArgs(data),
                          result: resultPreview.slice(0, 4000),
                          sessionKey: sessionKeyFromEvent,
                          runId,
                        }
                        persistActiveRun((runSessionKey, activeId) =>
                          upsertRunToolCall(runSessionKey, activeId, {
                            id: translated.toolCallId,
                            name: toolName,
                            phase: 'complete',
                            args: translated.args,
                            result: translated.result,
                          }),
                        )
                        sendEvent('tool', translated)
                        return
                      }

                      if (event === 'artifact.created') {
                        const artifact =
                          data.artifact && typeof data.artifact === 'object'
                            ? (data.artifact as Record<string, unknown>)
                            : {}
                        const translated = {
                          name: readString(data.tool_name) || 'artifact',
                          title:
                            readString(artifact.title) ||
                            readString(data.title) ||
                            'Artifact created',
                          kind:
                            readString(artifact.kind) ||
                            readString(data.kind) ||
                            'artifact',
                          path:
                            readString(artifact.path) ||
                            readString(data.path) ||
                            '',
                          sessionKey: sessionKeyFromEvent,
                          runId,
                        }
                        sendEvent('artifact', translated)
                        return
                      }

                      if (event === 'memory.updated') {
                        const translated = {
                          phase: 'complete',
                          name: 'memory',
                          toolCallId:
                            readString(data.tool_call_id) || undefined,
                          result:
                            readString(data.message) ||
                            `Updated ${readString(data.target) || 'memory'}`,
                          sessionKey: sessionKeyFromEvent,
                          runId,
                        }
                        persistActiveRun((runSessionKey, activeId) =>
                          upsertRunToolCall(runSessionKey, activeId, {
                            id:
                              translated.toolCallId ||
                              `${runId || 'run'}:memory`,
                            name: 'memory',
                            phase: 'complete',
                            result: translated.result,
                          }),
                        )
                        sendEvent('tool', translated)
                        return
                      }

                      if (event === 'skill.loaded') {
                        const skill =
                          data.skill && typeof data.skill === 'object'
                            ? (data.skill as Record<string, unknown>)
                            : {}
                        const translated = {
                          phase: 'complete',
                          name: 'skill',
                          toolCallId:
                            readString(data.tool_call_id) || undefined,
                          result:
                            readString(skill.name) ||
                            readString(data.skill_name) ||
                            'Skill loaded',
                          sessionKey: sessionKeyFromEvent,
                          runId,
                        }
                        persistActiveRun((runSessionKey, activeId) =>
                          upsertRunToolCall(runSessionKey, activeId, {
                            id:
                              translated.toolCallId ||
                              `${runId || 'run'}:skill`,
                            name: 'skill',
                            phase: 'complete',
                            result: translated.result,
                          }),
                        )
                        sendEvent('tool', translated)
                        return
                      }

                      if (event === 'tool.failed') {
                        const errorMessage =
                          readString(
                            (data.error as Record<string, unknown> | undefined)
                              ?.message,
                          ) ||
                          readString(data.message) ||
                          // hermes-agent v0.23.4 rewrites an is_error
                          // tool.completed to tool.failed and carries the
                          // error text in `preview`.
                          readString(data.preview)
                        const toolName = getToolName(data)
                        const translated = {
                          phase: 'error',
                          name: toolName,
                          toolCallId: getToolCallId(data, runId, toolName),
                          result: errorMessage,
                          sessionKey: sessionKeyFromEvent,
                          runId,
                        }
                        persistActiveRun((runSessionKey, activeId) =>
                          upsertRunToolCall(runSessionKey, activeId, {
                            id: translated.toolCallId,
                            name: toolName,
                            phase: 'error',
                            result: translated.result,
                          }),
                        )
                        sendEvent('tool', translated)
                        return
                      }

                      if (
                        event === 'clarify.request' ||
                        event === 'interaction.request'
                      ) {
                        const d = data
                        const kind = readString(d.kind) || undefined
                        // An approval rides the clarify event with
                        // `kind: 'approval'` (contract §1). Its fields are FLAT
                        // on the gateway payload; nest them so the browser
                        // half has one obvious place to look. Gated on `kind`
                        // because an ordinary clarify also carries `run_id`
                        // and must not be mistaken for a decision request.
                        const approval =
                          kind === 'approval'
                            ? (parseApprovalDetail({
                                ...d,
                                run_id: readString(d.run_id) || runId,
                              }) ?? undefined)
                            : undefined
                        const clarifyPayload = {
                          type:
                            event === 'interaction.request'
                              ? ('interaction' as const)
                              : ('clarify' as const),
                          clarifyId:
                            readString(d.clarify_id) ||
                            readString(d.interaction_id) ||
                            readString(d.approval_id) ||
                            '',
                          interactionId:
                            readString(d.interaction_id) ||
                            readString(d.clarify_id) ||
                            undefined,
                          kind,
                          toolName: readString(d.tool_name) || undefined,
                          messageId: readString(d.message_id) || undefined,
                          question:
                            readString(d.question) ||
                            (approval ? approvalQuestion(approval) : ''),
                          choices:
                            normalizeClarifyChoices(d.choices) ??
                            (approval
                              ? fallbackApprovalChoices(approval)
                              : null),
                          approval,
                          sessionKey: sessionKeyFromEvent,
                          runId,
                        }
                        sendEvent('clarify', clarifyPayload)
                        return
                      }

                      if (
                        event === 'clarify.responded' ||
                        event === 'interaction.responded'
                      ) {
                        const d = data
                        const resolvedPayload = {
                          type:
                            event === 'interaction.responded'
                              ? ('interaction_resolved' as const)
                              : ('clarify_resolved' as const),
                          clarifyId:
                            readString(d.clarify_id) ||
                            readString(d.interaction_id) ||
                            '',
                          interactionId:
                            readString(d.interaction_id) ||
                            readString(d.clarify_id) ||
                            undefined,
                          kind: readString(d.kind) || undefined,
                          toolName: readString(d.tool_name) || undefined,
                          answer: readString(d.answer) || undefined,
                          sessionKey: sessionKeyFromEvent,
                          runId,
                        }
                        sendEvent('clarify_resolved', resolvedPayload)
                        return
                      }

                      if (event === 'error') {
                        const errorMessage =
                          readString(
                            (data.error as Record<string, unknown> | undefined)
                              ?.message,
                          ) ||
                          readString(data.message) ||
                          'Hermes stream error'
                        persistActiveRun((runSessionKey, activeId) =>
                          markRunStatus(
                            runSessionKey,
                            activeId,
                            'error',
                            errorMessage,
                          ),
                        )
                        sendEvent('error', {
                          message: errorMessage,
                          sessionKey: sessionKeyFromEvent,
                          runId,
                        })
                        closeStream()
                        return
                      }

                      if (event === 'usage.update') {
                        // Forward compactions even without `context_percent`
                        // — the chat divider doesn't need a percent (#364).
                        const usagePayload = buildUsageUpdatePayload(
                          data,
                          sessionKeyFromEvent,
                          runId,
                        )
                        if (usagePayload) {
                          sendEvent('usage_update', usagePayload)
                        }
                        return
                      }

                      // hermes-agent v0.23.4 ends a run with run.{status}:
                      // run.cancelled for an interrupted turn, run.failed for
                      // one that ended without finishing. All three are
                      // terminal; without this the stream waits for the
                      // 10-minute timeout.
                      if (
                        event === 'run.completed' ||
                        event === 'run.cancelled' ||
                        event === 'run.failed'
                      ) {
                        // Backfill tool calls from session history.
                        // Hermes Agent currently does not stream tool.* events
                        // reliably, but it persists tool calls on the assistant
                        // message. Fetch the latest assistant message and emit
                        // synthetic 'tool' events for each tool call so the
                        // Workspace UI can render the Activity card.
                        try {
                          const sid =
                            readString(data.session_id) ||
                            sessionKeyFromEvent ||
                            ''
                          if (sid) {
                            let persistedMessages: Array<
                              Record<string, unknown>
                            > = []
                            try {
                              persistedMessages =
                                await getSessionMessagesFromAgent(
                                  sid,
                                  { limit: liveToolMessageLimit },
                                  profile,
                                )
                            } catch {
                              persistedMessages = []
                            }
                            // Walk back to the most recent assistant message in
                            // this run; tool_calls are siblings on it. Also
                            // collect tool_result entries that immediately
                            // follow it so we can pair input/output.
                            const recent = persistedMessages
                            let lastAssistantIndex = -1
                            for (let i = recent.length - 1; i >= 0; i--) {
                              const m = recent[i]
                              if (m.role === 'assistant') {
                                lastAssistantIndex = i
                                break
                              }
                            }
                            if (lastAssistantIndex >= 0) {
                              const lastAssistant = recent[lastAssistantIndex]
                              const syntheticEvents =
                                collectSyntheticLiveToolEvents({
                                  messages: recent,
                                  tracker: syntheticLiveToolTracker,
                                  sessionKey: sessionKeyFromEvent,
                                  runId,
                                })
                              for (const synthetic of syntheticEvents) {
                                persistActiveRun((runSessionKey, activeId) =>
                                  upsertRunToolCall(runSessionKey, activeId, {
                                    id: synthetic.toolCallId,
                                    name: synthetic.name,
                                    phase: synthetic.phase,
                                    args: synthetic.args,
                                    result: synthetic.result,
                                  }),
                                )
                                sendEvent('tool', synthetic)
                              }
                            }
                          }
                        } catch (err) {
                          // Backfill is best-effort; don't fail the run.
                          console.warn(
                            '[send-stream] tool backfill failed:',
                            err,
                          )
                        }

                        // End-of-turn reasoning: the enhanced stream carries no
                        // reasoning deltas, so the persisted reasoning only
                        // becomes available here, on run.completed. One full
                        // send — the client `thinking` handler replaces the
                        // text rather than appending.
                        const runReasoning = collectRunReasoning(data)
                        if (runReasoning) {
                          persistActiveRun((runSessionKey, activeId) =>
                            setRunThinking(
                              runSessionKey,
                              activeId,
                              runReasoning,
                            ),
                          )
                          sendEvent('thinking', {
                            text: runReasoning,
                            sessionKey: sessionKeyFromEvent,
                            runId,
                          })
                        }

                        if (event === 'run.failed') {
                          const reason = readString(data.turn_exit_reason)
                          const errorMessage = reason
                            ? `The run ended before it finished (${reason}).`
                            : 'The run ended before it finished.'
                          persistActiveRun((runSessionKey, activeId) =>
                            markRunStatus(
                              runSessionKey,
                              activeId,
                              'error',
                              errorMessage,
                            ),
                          )
                          sendEvent('done', {
                            state: 'error',
                            errorMessage,
                            sessionKey: sessionKeyFromEvent,
                            runId,
                          })
                          closeStream()
                          return
                        }

                        const translated = {
                          state: 'complete',
                          sessionKey: sessionKeyFromEvent,
                          runId,
                        }
                        persistActiveRun((runSessionKey, activeId) =>
                          markRunStatus(runSessionKey, activeId, 'complete'),
                        )
                        sendEvent('done', translated)
                        closeStream()
                      }
                    },
                  },
                )
              } finally {
                // Stop the mid-run tool poller and let it drain.
                liveRunActive = false
                try {
                  await livePollerPromise
                } catch {
                  // ignore
                }
              }

              // Set a timeout to close the stream if no completion event
              streamTimeoutTimer = setTimeout(() => {
                if (!streamClosed) {
                  sendEvent('error', { message: 'Stream timeout' })
                  closeStream()
                }
              }, SEND_STREAM_RUN_TIMEOUT_MS)
            } catch (err) {
              // Only send error if stream hasn't already completed successfully
              if (!streamClosed) {
                // A `model` the gateway refuses at resolution time comes back
                // as a plain JSON 400 before any SSE frame exists upstream, so
                // it lands here rather than on the `event === 'error'` branch.
                // Forward the gateway's own `error.message` plus the machine
                // code, flagged as a model failure: the session's model is
                // UNCHANGED by a 400, so the browser must surface the message
                // and roll its picker back instead of leaving a selection the
                // gateway never accepted.
                const modelError = parseModelErrorEnvelope(
                  err instanceof Error ? err.message : String(err),
                )
                if (modelError) {
                  sendEvent('error', {
                    message: modelError.message,
                    sessionKey,
                    modelError: {
                      message: modelError.message,
                      code: modelError.code,
                      param: modelError.param,
                      model: requestModel || undefined,
                    },
                  })
                  closeStream()
                  return
                }
                // Same failure shape for the reasoning level: a pre-stream
                // JSON 400 whose message names the levels the gateway will
                // accept. Surfaced verbatim — a picker that silently keeps a
                // level the gateway rejected is the dead control this
                // forwarding replaced.
                const reasoningError = parseReasoningErrorEnvelope(
                  err instanceof Error ? err.message : String(err),
                )
                if (reasoningError) {
                  sendEvent('error', {
                    message: reasoningError.message,
                    sessionKey,
                    reasoningError: {
                      message: reasoningError.message,
                      code: reasoningError.code,
                      param: reasoningError.param,
                      reasoningEffort: reasoningEffort ?? undefined,
                    },
                  })
                  closeStream()
                  return
                }
                const errorMsg = normalizeClaudeErrorMessage(err)
                sendEvent('error', {
                  message: errorMsg,
                  sessionKey,
                })
                closeStream()
              }
            }
          },
          cancel() {
            // Browser navigation/unmount cancels the response reader. That
            // must not cancel the Hermes run itself: the chat/conductor should
            // keep thinking server-side so the user can return and recover the
            // answer from session history. Mark this client stream closed so we
            // stop enqueueing SSE chunks, but deliberately leave the upstream
            // abortController alone.
            streamClosed = true
            if (hbSignalTimer) {
              clearInterval(hbSignalTimer)
              hbSignalTimer = null
            }
            if (heartbeatTimer) {
              clearInterval(heartbeatTimer)
              heartbeatTimer = null
            }
            if (unregisterTimer) {
              clearTimeout(unregisterTimer)
              unregisterTimer = null
            }
            if (streamTimeoutTimer) {
              clearTimeout(streamTimeoutTimer)
              streamTimeoutTimer = null
            }
            if (activeRunId) {
              if (activeRunSessionKey) {
                const _runId = activeRunId
                const _sessionKey = activeRunSessionKey
                void (persistedRunReady ?? Promise.resolve())
                  .then(() => markRunStatus(_sessionKey, _runId, 'handoff'))
                  .catch(() => null)
              }
              unregisterActiveSendRun(activeRunId)
              activeRunId = null
            }
          },
        })

        return new Response(stream, {
          headers: {
            'Content-Type': 'text/event-stream; charset=utf-8',
            'Cache-Control': 'no-cache, no-transform',
            'X-Accel-Buffering': 'no',
            ...buildResolvedSessionHeaders({
              sessionKey,
              friendlyId: resolvedFriendlyId,
            }),
          },
        })
      },
    },
  },
})
