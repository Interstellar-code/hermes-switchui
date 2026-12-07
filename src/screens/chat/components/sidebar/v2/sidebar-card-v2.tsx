'use client'

/**
 * sidebar-card-v2.tsx — session card for the v2 sessions list.
 *
 * Phase 3b: full mockup fidelity.
 * Layout: [rail 3px] | [body: title / src·sub / badges] | [right: time / tokens]
 */

import { memo, useEffect, useState } from 'react'
import { Link } from '@tanstack/react-router'
import { SidebarCardContextMenuV2 } from './sidebar-card-context-menu-v2'
import type { ContextMenuPosition } from './sidebar-card-context-menu-v2'
import type { SessionFeedItem } from '@/screens/chat/sessions-feed-types'
import { SOURCE_COLORS } from '@/screens/chat/source-visuals'

interface SidebarCardV2Props {
  item: SessionFeedItem
  isActive?: boolean
}

// ── Badge colors ───────────────────────────────────────────────────────────────

function getBadgeStyle(text: string): React.CSSProperties {
  const t = text.toLowerCase()
  if (t === 'live')
    return {
      background: 'color-mix(in srgb, var(--m-green-500) 20%, transparent)',
      color: 'var(--m-green-500)',
      border:
        '1px solid color-mix(in srgb, var(--m-green-500) 40%, transparent)',
    }
  if (t === 'err' || t === 'error')
    return {
      background: 'color-mix(in srgb, #ff5f5f 20%, transparent)',
      color: '#ff5f5f',
      border: '1px solid #ff5f5f66',
    }
  if (t === 'tg' || t === 'telegram')
    return {
      background: 'color-mix(in srgb, #ff5fa2 20%, transparent)',
      color: '#ff5fa2',
      border: '1px solid #ff5fa266',
    }
  if (t === 'system')
    return {
      background: 'color-mix(in srgb, #5fcfff 20%, transparent)',
      color: '#5fcfff',
      border: '1px solid #5fcfff66',
    }
  if (t === 'done' || t === 'ok' || t === 'complete')
    return {
      background: 'color-mix(in srgb, var(--m-green-500) 15%, transparent)',
      color: 'var(--m-green-500)',
      border:
        '1px solid color-mix(in srgb, var(--m-green-500) 40%, transparent)',
    }
  return {
    background: 'var(--theme-card)',
    color: 'var(--theme-muted)',
    border: '1px solid var(--theme-border)',
  }
}

// ── Timestamp formatter ────────────────────────────────────────────────────────

function formatWhen(when: number): string {
  const now = Date.now()
  const diffMs = now - when
  const diffDays = Math.floor(diffMs / 86_400_000)

  if (diffDays === 0) {
    return new Date(when).toLocaleTimeString([], {
      hour: 'numeric',
      minute: '2-digit',
    })
  }
  if (diffDays === 1) return 'Yesterday'
  const d = new Date(when)
  return d.toLocaleDateString([], { month: 'short', day: 'numeric' })
}

// ── Tokens formatter ───────────────────────────────────────────────────────────

function formatTokens(n: number): string {
  // 999_500+ would round up to "1000k", so it belongs to the M branch.
  if (n >= 999_500) return `${(n / 1_000_000).toFixed(1)}M`
  if (n >= 1000) return `${(n / 1000).toFixed(0)}k`
  return String(n)
}

// ── Card ──────────────────────────────────────────────────────────────────────

function SidebarCardV2Impl({ item, isActive }: SidebarCardV2Props) {
  const railColor = SOURCE_COLORS[item.src]
  const isBackgroundLive = item.live && !isActive

  // Determine link target per source.
  // `tool` has no detail route — left non-clickable intentionally.
  // TODO: wire `tool` when a tool-run detail route is added.
  const rawId = item.id.split(':').slice(1).join(':')
  // chat / cron / api / cli / a2a / tg are all backed by chat sessions — only
  // the gateway source tag differs. All navigate via /chat/$sessionKey.
  // `tg` sessions arrive from useChatSessionsFeed() with src='tg' because
  // the gateway tags them source='telegram'; their rawId is the session key
  // and maps directly to the /chat/$sessionKey route.
  const isChatItem =
    item.src === 'chat' ||
    item.src === 'recovered' ||
    item.src === 'cron' ||
    item.src === 'api' ||
    item.src === 'cli' ||
    item.src === 'a2a' ||
    item.src === 'task' ||
    item.src === 'tg'
  // cron/task: no chat_session_key available from the gateway — these
  // sources carry no field that maps to a /chat/$sessionKey route. Clicking
  // navigates to the global list pages which is disorienting inside the chat
  // layout. Kept non-clickable until the backend exposes a session mapping.
  // Unblocked by: ClaudeJob.session_key | HermesKanbanTask.chat_session_key
  const isClickable = isChatItem
  const profile =
    typeof item.sourceMeta.profile === 'string' && item.sourceMeta.profile.trim()
      ? item.sourceMeta.profile.trim()
      : undefined

  const [hovered, setHovered] = useState(false)
  const [opening, setOpening] = useState(false)
  const [ctxMenu, setCtxMenu] = useState<ContextMenuPosition | null>(null)

  useEffect(() => {
    if (isActive) setOpening(false)
  }, [isActive])

  function handleContextMenu(e: React.MouseEvent) {
    e.preventDefault()
    setCtxMenu({ x: e.clientX, y: e.clientY })
  }

  const cardContent = (
    <div
      className="flex items-stretch text-left transition-all group/card"
      data-testid={`session-card-${item.id}`}
      onMouseEnter={() => setHovered(true)}
      onMouseLeave={() => setHovered(false)}
      onContextMenu={handleContextMenu}
      style={{
        margin: '4px 8px',
        borderRadius: 6,
        background: isActive
          ? `color-mix(in srgb, ${railColor} 22%, var(--theme-card))`
          : hovered
            ? 'color-mix(in srgb, var(--theme-card) 70%, transparent)'
            : 'color-mix(in srgb, var(--theme-card) 30%, transparent)',
        border: isActive
          ? `1.5px solid ${railColor}`
          : hovered
            ? `1.5px solid ${railColor}66`
            : '1.5px solid transparent',
        boxShadow: isActive
          ? `inset 0 0 0 1px ${railColor}77, 0 0 18px ${railColor}88, 0 0 6px ${railColor}55`
          : hovered
            ? `0 0 0 1px ${railColor}33`
            : 'none',
        cursor: isClickable ? 'pointer' : 'default',
        minHeight: 60,
        position: 'relative',
        overflow: 'hidden',
      }}
    >
      {/* Left rail — 3px color strip with glow on active/hover/live */}
      <div
        aria-hidden
        className={isBackgroundLive ? 'session-attention-pulse' : undefined}
        data-testid={`card-rail-${item.src}`}
        style={{
          width: 3,
          background: railColor,
          flexShrink: 0,
          boxShadow:
            isActive || hovered || item.live
              ? `0 0 8px ${railColor}, 0 0 4px ${railColor}`
              : `0 0 2px ${railColor}66`,
          opacity: isActive ? 1 : hovered ? 0.95 : 0.75,
          transition: 'box-shadow 120ms ease-out, opacity 120ms ease-out',
        }}
      />

      {/* Body */}
      <div className="flex flex-col justify-center gap-1 px-2.5 py-2 min-w-0 flex-1">
        {/* Title line */}
        <div className="flex items-center gap-1.5 min-w-0">
          {item.pinned && (
            <span
              style={{
                color: 'var(--m-green-400, var(--theme-accent))',
                fontSize: 10,
                flexShrink: 0,
                textShadow: '0 0 4px var(--m-green-500, var(--theme-accent))',
              }}
            >
              ★
            </span>
          )}
          <span
            className="m-mono truncate"
            style={{
              color: isActive
                ? 'var(--m-green-400, var(--theme-accent))'
                : 'var(--theme-text)',
              fontSize: 12.5,
              fontWeight: isActive ? 600 : 500,
              lineHeight: 1.35,
              textShadow: isActive ? `0 0 6px ${railColor}55` : 'none',
            }}
          >
            {opening ? 'Opening…' : item.title}
          </span>
          {item.inheritedFolder && (
            <span
              title={`In ${item.inheritedFolder} via earlier session`}
              data-testid={`session-inherited-${item.id}`}
              className="shrink-0"
              style={{ color: 'var(--theme-muted)', opacity: 0.6, fontSize: 10 }}
            >
              <span aria-hidden>↳</span>
              <span className="sr-only">
                {`In ${item.inheritedFolder} via earlier session`}
              </span>
            </span>
          )}
        </div>

        {/* Meta row: src badge + inline stats */}
        <div className="flex items-center gap-1.5 min-w-0">
          <span
            className="m-label shrink-0 rounded-full px-1.5"
            style={{
              border: `1px solid ${railColor}`,
              background: `color-mix(in srgb, ${railColor} 14%, transparent)`,
              color: railColor,
              lineHeight: '14px',
              textShadow: `0 0 4px ${railColor}66`,
            }}
          >
            {item.src}
          </span>
          <div
            className="m-mono flex items-center gap-2 min-w-0 truncate"
            style={{
              color: 'var(--theme-muted)',
              opacity: 0.7,
              fontSize: 9.5,
              fontVariantNumeric: 'tabular-nums',
            }}
          >
            {typeof item.sourceMeta.model === 'string' &&
              item.sourceMeta.model && (
                <span title="Model">{String(item.sourceMeta.model)}</span>
              )}
            {typeof item.sourceMeta.messageCount === 'number' &&
              item.sourceMeta.messageCount > 0 && (
                <span title={`${item.sourceMeta.messageCount} messages`}>
                  💬 {item.sourceMeta.messageCount}
                </span>
              )}
            {typeof item.sourceMeta.toolCallCount === 'number' &&
              item.sourceMeta.toolCallCount > 0 && (
                <span title={`${item.sourceMeta.toolCallCount} tool calls`}>
                  🔧 {item.sourceMeta.toolCallCount}
                </span>
              )}
            {item.tokens != null && item.tokens > 0 && (
              <span
                title={`${item.tokens} tokens`}
                style={{ fontVariantNumeric: 'tabular-nums' }}
              >
                {formatTokens(item.tokens)} tok
              </span>
            )}
          </div>
        </div>
      </div>

      {/* Right column: time + tokens + three-dot menu trigger */}
      <div
        className="flex flex-col items-end justify-center gap-0.5 px-2 py-2 shrink-0"
        style={{ minWidth: 52 }}
      >
        {hovered ? (
          <button
            type="button"
            aria-label="Session actions"
            onClick={(e) => {
              e.preventDefault()
              e.stopPropagation()
              const rect = e.currentTarget.getBoundingClientRect()
              setCtxMenu({ x: rect.left, y: rect.bottom + 4 })
            }}
            style={{
              background: 'transparent',
              border: '1px solid var(--theme-border)',
              borderRadius: 3,
              cursor: 'pointer',
              color: 'var(--theme-muted)',
              fontSize: 12,
              lineHeight: 1,
              width: 20,
              height: 16,
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'center',
              padding: 0,
            }}
          >
            ⋯
          </button>
        ) : (
          <>
            {isBackgroundLive ? (
              <span
                aria-label="Session is active"
                data-testid={`session-live-${item.id}`}
                title="Session is active"
                className="session-attention-pulse"
                style={{
                  width: 7,
                  height: 7,
                  borderRadius: '50%',
                  background: railColor,
                  boxShadow: `0 0 7px ${railColor}`,
                }}
              />
            ) : !isActive && item.hasUnseenUpdate ? (
              <span
                aria-label="Session has an unread update"
                data-testid={`session-updated-${item.id}`}
                title="Session has an unread update"
                style={{
                  width: 7,
                  height: 7,
                  borderRadius: '50%',
                  background: railColor,
                  boxShadow: `0 0 5px ${railColor}99`,
                }}
              />
            ) : null}
            <span
              className="m-timestamp"
              style={{
                color: 'var(--theme-muted)',
                whiteSpace: 'nowrap',
              }}
            >
              {formatWhen(item.when)}
            </span>
          </>
        )}
      </div>
    </div>
  )

  const contextMenuEl = ctxMenu ? (
    <SidebarCardContextMenuV2
      item={item}
      position={ctxMenu}
      onClose={() => setCtxMenu(null)}
    />
  ) : null

  if (isChatItem) {
    return (
      <>
        <Link
          to="/chat/$sessionKey"
          params={{ sessionKey: rawId }}
          search={{ profile }}
          preload="intent"
          onClick={() => {
            if (!isActive) setOpening(true)
          }}
          aria-busy={opening || undefined}
          style={{ display: 'block', textDecoration: 'none' }}
        >
          {cardContent}
        </Link>
        {contextMenuEl}
      </>
    )
  }

  return (
    <>
      {cardContent}
      {contextMenuEl}
    </>
  )
}

function cardPropsEqual(
  prev: SidebarCardV2Props,
  next: SidebarCardV2Props,
): boolean {
  if (prev.isActive !== next.isActive) return false
  const a = prev.item
  const b = next.item
  return (
    a.id === b.id &&
    a.src === b.src &&
    a.title === b.title &&
    a.when === b.when &&
    a.live === b.live &&
    a.hasUnseenUpdate === b.hasUnseenUpdate &&
    a.pinned === b.pinned &&
    a.starred === b.starred &&
    a.archived === b.archived &&
    a.state === b.state &&
    a.tokens === b.tokens &&
    a.sourceMeta.model === b.sourceMeta.model &&
    a.sourceMeta.messageCount === b.sourceMeta.messageCount &&
    a.sourceMeta.toolCallCount === b.sourceMeta.toolCallCount
  )
}

export const SidebarCardV2 = memo(SidebarCardV2Impl, cardPropsEqual)

// ── Badge ─────────────────────────────────────────────────────────────────────

interface BadgeProps {
  text: string
  badgeStyle: React.CSSProperties
  pulse?: boolean
}

function Badge({ text, badgeStyle, pulse }: BadgeProps) {
  return (
    <span
      className="m-mono flex items-center gap-0.5 rounded-full px-1.5"
      style={{
        ...badgeStyle,
        fontSize: 8,
        lineHeight: '14px',
        textTransform: 'lowercase',
      }}
    >
      {pulse && (
        <span
          style={{
            width: 5,
            height: 5,
            borderRadius: '50%',
            background: 'currentColor',
            display: 'inline-block',
            flexShrink: 0,
            animation: 'pulse 1.5s ease-in-out infinite',
          }}
        />
      )}
      {text}
    </span>
  )
}
