'use client'

import { useEffect, useRef, useState, memo } from 'react'
import type { MCPToolIcon, NestedStep, PendingConfirm, ToolCallRef } from '@cubeplex/core'
import { humanizeToolName, nestedStepsFromDetails, splitToolName } from '@cubeplex/core'
import { Plug } from 'lucide-react'
import { ToolCallRow, formatDuration } from '@cubeplex/ui'
import { getToolIcon, getParamSummary } from '@/lib/toolIcons'
import { useMcpToolRegistryStore, useToolDetailStore } from '@cubeplex/core'
import { useNowSeconds } from '@/hooks/useNowSeconds'
import { SandboxConfirmCard } from './SandboxConfirmCard'

/** Pick the best renderable icon src: prefer per-tool over server icon;
 * prefer cached_src (offline data URI) over remote src. Theme matching is
 * best-effort — the dom doesn't expose the current color scheme cleanly
 * here, and the spec says clients ignorant of theme should pick the first
 * entry. */
function pickIconSrc(toolIcons: MCPToolIcon[], serverIcons: MCPToolIcon[]): string | null {
  const allowRemote = (() => {
    const raw = process.env.NEXT_PUBLIC_MCP_ALLOW_REMOTE_ICONS
    if (raw === undefined || raw === '') return true
    return raw !== '0' && raw.toLowerCase() !== 'false'
  })()
  for (const icon of [...toolIcons, ...serverIcons]) {
    if (icon.cached_src) return icon.cached_src
    const src = icon.src
    if (!src) continue
    if (src.startsWith('data:image/') || src.startsWith('/')) return src
    if (allowRemote && (src.startsWith('https://') || src.startsWith('http://'))) return src
  }
  return null
}

function pickCatalogIconSrc(icon: string | null | undefined): string | null {
  if (!icon || !/^[a-zA-Z0-9_-]{1,64}$/.test(icon)) return null
  return `/mcp-icons/${icon}.svg`
}

interface ToolCallItemProps {
  name: string
  arguments: Record<string, unknown>
  toolCallId: string
  summaryOverride?: string
  contentTypeOverride?: string
  toolRef?: ToolCallRef
  toolResult?: {
    content: string
    receivedAt: number
    startedAt?: number
    contentType?: string
    details?: unknown
    nestedSteps?: NestedStep[]
  } | null
  timestamp?: string
  /** True while this tool is still executing */
  isPending: boolean
  allowOpenWhenPending?: boolean
  /** @deprecated chips use gap, not dividers — kept for call-site compat */
  showDivider?: boolean
  pendingConfirm?: PendingConfirm | null
  onSandboxConfirm?: (decision: 'approve' | 'deny' | 'cancel') => Promise<void>
}

function nestedStepsOf(
  toolResult: { nestedSteps?: NestedStep[]; details?: unknown } | null | undefined,
): NestedStep[] {
  if (toolResult?.nestedSteps && toolResult.nestedSteps.length > 0) return toolResult.nestedSteps
  return nestedStepsFromDetails(toolResult?.details) ?? []
}

/**
 * Compact Beautiful-UI-style tool chip. One dense line; click opens the
 * right-hand tool detail panel (unchanged behaviour).
 */
export const ToolCallItem = memo(function ToolCallItem({
  name,
  arguments: args,
  toolCallId: _toolCallId,
  summaryOverride,
  contentTypeOverride,
  toolRef,
  toolResult,
  timestamp,
  isPending,
  allowOpenWhenPending,
  pendingConfirm,
  onSandboxConfirm,
}: ToolCallItemProps) {
  const startedAt = useRef(timestamp ? new Date(timestamp).getTime() : Date.now())
  const openPanel = useToolDetailStore((s) => s.open)

  useEffect(() => {
    if (timestamp) {
      startedAt.current = new Date(timestamp).getTime()
    }
  }, [timestamp])

  const nowMs = useNowSeconds(isPending)
  const elapsed = isPending ? Math.max(0, nowMs - startedAt.current) : 0

  const duration = toolResult
    ? toolResult.receivedAt - (toolResult.startedAt ?? startedAt.current)
    : elapsed

  const mcpEntry = useMcpToolRegistryStore((s) => s.lookup(name))
  const nameParts = splitToolName(name)
  const isMcpTool = Boolean(mcpEntry) || nameParts.server !== null
  const displayName = humanizeToolName(mcpEntry?.bare_name ?? nameParts.tool)
  const serverName =
    mcpEntry?.server_name ?? (nameParts.server ? humanizeToolName(nameParts.server) : null)
  const mcpIconSrc = mcpEntry
    ? (pickCatalogIconSrc(mcpEntry.icon) ?? pickIconSrc(mcpEntry.tool_icons, mcpEntry.server_icons))
    : null
  const [mcpIconFailed, setMcpIconFailed] = useState(false)
  useEffect(() => {
    setMcpIconFailed(false)
  }, [mcpIconSrc])
  const toolIdentifier = mcpEntry?.bare_name ?? nameParts.tool
  const FallbackIcon = getToolIcon(toolIdentifier)
  const summary = summaryOverride ?? getParamSummary(toolIdentifier, args)
  const visibleMcpIconSrc = mcpIconSrc && !mcpIconFailed ? mcpIconSrc : null
  const hasMcpLogo = visibleMcpIconSrc !== null
  const canOpen = Boolean(toolResult) || allowOpenWhenPending
  const nestedSteps = nestedStepsOf(toolResult)
  const labelTooltip = mcpEntry
    ? `${mcpEntry.server_name} · ${mcpEntry.bare_name}`
    : serverName
      ? `${serverName} · ${displayName}${summary ? ` — ${summary}` : ''}`
      : summary
        ? `${displayName} — ${summary}`
        : displayName

  const handleViewInPanel = () => {
    openPanel(
      name,
      args,
      toolResult?.content ?? null,
      contentTypeOverride ?? toolResult?.contentType,
      toolRef,
    )
  }

  const icon = visibleMcpIconSrc ? (
    // eslint-disable-next-line @next/next/no-img-element
    <img
      src={visibleMcpIconSrc}
      alt=""
      className="size-4 shrink-0 rounded-[4px] object-contain opacity-90"
      onError={() => setMcpIconFailed(true)}
    />
  ) : mcpEntry ? (
    <Plug className="size-3.5 shrink-0 opacity-70" />
  ) : (
    <FallbackIcon className="size-3.5 shrink-0 opacity-70" />
  )

  const status = pendingConfirm ? 'idle' : isPending ? 'pending' : toolResult ? 'success' : 'idle'
  const durationLabel = pendingConfirm
    ? null
    : isPending
      ? formatDuration(elapsed)
      : toolResult && Number.isFinite(duration) && duration >= 0
        ? formatDuration(duration)
        : null

  return (
    <ToolCallRow
      icon={icon}
      serverName={isMcpTool && serverName && !hasMcpLogo ? serverName : null}
      displayName={displayName}
      summary={summary}
      status={status}
      durationLabel={durationLabel}
      tooltip={labelTooltip}
      interactive={canOpen}
      onClick={handleViewInPanel}
    >
      {nestedSteps.length > 0 && (
        <div className="mb-1 ml-7 flex flex-col gap-px border-l border-border/70 pl-2">
          {nestedSteps.map((step, index) => (
            <div
              key={`${step.step_id || step.name}-${step.phase}-${index}`}
              className="flex min-w-0 items-baseline gap-1.5 text-[11px] leading-5 text-muted-foreground"
            >
              <span className="shrink-0 text-[10px] uppercase tracking-[0.06em] opacity-60">
                {step.kind === 'llm' ? 'llm' : 'tool'}
              </span>
              <span className="truncate font-medium text-foreground/80">{step.name}</span>
              <span className="shrink-0 opacity-60">
                {step.phase === 'error' ? 'failed' : step.phase === 'start' ? 'running' : 'done'}
              </span>
              {step.summary && step.phase !== 'start' && (
                <span className="min-w-0 truncate opacity-70">{step.summary}</span>
              )}
            </div>
          ))}
        </div>
      )}
      {pendingConfirm && onSandboxConfirm && (
        <div className="mt-1">
          <SandboxConfirmCard
            pending={pendingConfirm}
            onApprove={() => onSandboxConfirm('approve')}
            onDeny={() => onSandboxConfirm('deny')}
            onCancel={() => onSandboxConfirm('cancel')}
          />
        </div>
      )}
    </ToolCallRow>
  )
})
