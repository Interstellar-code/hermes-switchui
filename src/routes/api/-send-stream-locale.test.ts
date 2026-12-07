import { afterEach, describe, expect, it, vi } from 'vitest'

// #462: the portable branch's locale system message must name the language of
// every LocaleId. Drives the real POST handler with dependencies mocked (same
// setup as -send-stream-portable-fallback.test.ts).

vi.mock('@tanstack/react-router', () => ({
  createFileRoute: (_path: string) => (opts: unknown) => ({
    options: opts,
    ...(opts as object),
  }),
}))

vi.mock('../../server/auth-middleware', () => ({
  isAuthenticated: () => true,
}))

vi.mock('../../server/rate-limit', () => ({
  requireJsonContentType: () => undefined,
}))

vi.mock('../../server/session-utils', () => ({
  resolveSessionKey: vi.fn(async () => ({ sessionKey: 'sess-fallback-1' })),
}))

vi.mock('../../server/gateway-capabilities', () => ({
  getChatMode: vi.fn(() => 'portable'),
}))

vi.mock('../../server/local-session-store', () => ({
  appendLocalMessage: vi.fn(),
  ensureLocalSession: vi.fn(),
  getLocalMessages: vi.fn(() => []),
  touchLocalSession: vi.fn(),
}))

vi.mock('../../server/local-provider-discovery', () => ({
  getDiscoveredModels: vi.fn(() => []),
  getLocalProviderDef: vi.fn(),
}))

vi.mock('../../server/main-session-resolver', () => ({
  resolveMainSessionId: vi.fn(),
}))

vi.mock('../../server/chat-event-bus', () => ({
  publishChatEvent: vi.fn(),
}))

vi.mock('../../server/send-run-tracker', () => ({
  registerActiveSendRun: vi.fn(),
  unregisterActiveSendRun: vi.fn(),
}))

vi.mock('../../server/run-store', () => ({
  appendRunText: vi.fn(),
  createPersistedRun: vi.fn(async () => null),
  markRunStatus: vi.fn(),
  setRunThinking: vi.fn(),
  upsertRunToolCall: vi.fn(),
}))

vi.mock('./-send-stream-orphan-tools', () => ({
  resolveOrphanedToolCards: vi.fn(() => []),
}))

vi.mock('./-send-stream-live-tools', () => ({
  collectSyntheticLiveToolEvents: vi.fn(() => []),
  createSyntheticLiveToolTracker: vi.fn(),
}))

vi.mock('../../server/hermes-api', () => ({
  SESSIONS_API_UNAVAILABLE_MESSAGE: 'unavailable',
  createSession: vi.fn(),
  ensureGatewayProbed: vi.fn(async () => ({ sessions: true })),
  getGatewayCapabilities: vi.fn(() => ({ sessions: true })),
  getMessages: vi.fn(),
  listSessions: vi.fn(),
  streamChat: vi.fn(),
}))

// Fully mocked, same rationale as -sessions.test.ts: resetModules() between
// tests would otherwise make FakeProfileScopeError fail an `instanceof`
// check taken against a prior module instance's class.
class FakeProfileScopeError extends Error {}
const profileScope = vi.hoisted(() => ({
  readProfile: vi.fn((v: unknown) =>
    typeof v === 'string' && v.trim() ? v.trim() : null,
  ),
  assertProfileServed: vi.fn(async () => undefined),
  isProfileScopeError: vi.fn(),
  profileErrorStatus: vi.fn(() => 500),
}))
vi.mock('../../server/profile-scope', () => ({
  readProfile: profileScope.readProfile,
  assertProfileServed: profileScope.assertProfileServed,
  isProfileScopeError: profileScope.isProfileScopeError,
  profileErrorStatus: profileScope.profileErrorStatus,
}))

const responsesApi = vi.hoisted(() => ({ streamResponses: vi.fn() }))
vi.mock('../../server/responses-api', () => ({
  streamResponses: responsesApi.streamResponses,
}))

const openaiCompat = vi.hoisted(() => ({ openaiChat: vi.fn() }))
vi.mock('../../server/openai-compat-api', () => ({
  openaiChat: openaiCompat.openaiChat,
}))

type Handler = (ctx: { request: Request }) => Promise<Response>

async function getPostHandler(): Promise<Handler> {
  vi.resetModules()
  const mod = await import('./send-stream')
  return (
    mod.Route as unknown as {
      options: { server: { handlers: Record<string, Handler> } }
    }
  ).options.server.handlers.POST
}

function postRequest(body: Record<string, unknown>): Request {
  return new Request('http://localhost/api/send-stream', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  })
}

afterEach(() => {
  vi.clearAllMocks()
})

describe('portable locale system message', () => {
  it('tells the model to answer in Traditional Chinese for zh-TW', async () => {
    openaiCompat.openaiChat.mockImplementation(async function* () {})

    const handler = await getPostHandler()
    await (
      await handler({
        request: postRequest({ message: 'hi', locale: 'zh-TW' }),
      })
    ).text()

    expect(openaiCompat.openaiChat).toHaveBeenCalledTimes(1)
    const messages = openaiCompat.openaiChat.mock.calls[0][0] as Array<{
      role: string
      content: string
    }>
    expect(messages[0]).toEqual({
      role: 'system',
      content:
        "Respond in Traditional Chinese. The user's interface is set to this language.",
    })
  })
})
