'use client'

import { useState } from 'react'
import { Loader2 } from 'lucide-react'
import { useTranslations } from 'next-intl'
import { createApiClient, useMessageStore, usePanelStore } from '@cubeplex/core'
import type { BackgroundTaskEvent } from '@cubeplex/core'
import { BackgroundTaskNoticeRow } from '@cubeplex/ui'
import { toast } from 'sonner'

import { Button } from '@/components/ui/button'
import { useWorkspaceContext } from '@/hooks/useWorkspaceContext'

interface BackgroundTaskEventsProps {
  conversationId: string
}

export function BackgroundTaskEventItem({
  event,
  conversationId,
  className,
}: {
  event: BackgroundTaskEvent
  conversationId: string
  className?: string
}) {
  const t = useTranslations('backgroundTasks')
  const openResult = usePanelStore((state) => state.openBackgroundTaskResult)
  const task = useMessageStore((state) =>
    state.backgroundTasks?.[conversationId]?.find(
      (task) =>
        task.id === event.task_id && task.execution_generation === event.execution_generation,
    ),
  )
  return (
    <BackgroundTaskNoticeRow
      label={t('resultLabel')}
      description={task?.description}
      stateLabel={t(`events.${event.state}`)}
      onClick={() => openResult(conversationId, event)}
      className={className}
    />
  )
}

export function BackgroundTaskEventsLoadMore({ conversationId }: BackgroundTaskEventsProps) {
  const t = useTranslations('backgroundTasks')
  const hasMore = useMessageStore(
    (state) => state.backgroundEventsHasMore?.[conversationId] ?? false,
  )
  const loadMore = useMessageStore((state) => state.loadMoreBackgroundEvents)
  const { workspaceId } = useWorkspaceContext()
  const [loadingMore, setLoadingMore] = useState(false)
  if (!hasMore) return null

  const onLoadMore = async () => {
    if (!loadMore) return
    const client = createApiClient('')
    if (workspaceId) client.setWorkspaceId(workspaceId)
    setLoadingMore(true)
    try {
      await loadMore(client, conversationId)
    } catch {
      toast.error(t('loadMoreFailed'))
    } finally {
      setLoadingMore(false)
    }
  }

  return (
    <div className="flex justify-center">
      <Button
        type="button"
        variant="ghost"
        size="xs"
        disabled={loadingMore}
        onClick={() => void onLoadMore()}
      >
        {loadingMore ? <Loader2 className="size-3 animate-spin" /> : null}
        {t('loadOlderResults')}
      </Button>
    </div>
  )
}
