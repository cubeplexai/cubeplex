'use client'

import { useCallback, useEffect, useMemo, useState } from 'react'
import { createApiClient, getMemorySettings, updateMemorySettings } from '@cubeplex/core'
import { useTranslations } from 'next-intl'
import { toast } from 'sonner'
import { Label } from '@/components/ui/label'
import { Switch } from '@/components/ui/switch'
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs'
import { SETTINGS_CONTENT_WIDTH, SectionHeader } from '@/components/shared/SectionHeader'
import { MemoryList } from '@/app/(app)/w/[wsId]/memory/components/MemoryList'

interface MemoryPanelProps {
  wsId: string
}

export function MemoryPanel({ wsId }: MemoryPanelProps): React.ReactElement {
  const t = useTranslations('wsSettings.memory')
  const [memoryEnabled, setMemoryEnabled] = useState<boolean>(true)
  const [loadingSettings, setLoadingSettings] = useState<boolean>(true)
  const [loadError, setLoadError] = useState<boolean>(false)
  const [savingSettings, setSavingSettings] = useState<boolean>(false)

  const client = useMemo(() => {
    const c = createApiClient('')
    c.setWorkspaceId(wsId)
    return c
  }, [wsId])

  useEffect(() => {
    let cancelled = false
    setLoadingSettings(true)
    setLoadError(false)
    setMemoryEnabled(true)
    getMemorySettings(client)
      .then((res) => {
        if (!cancelled) setMemoryEnabled(res.memory_enabled)
      })
      .catch(() => {
        if (!cancelled) {
          setLoadError(true)
          toast.error(t('loadError'))
        }
      })
      .finally(() => {
        if (!cancelled) setLoadingSettings(false)
      })
    return () => {
      cancelled = true
    }
  }, [client, t])

  const handleToggle = useCallback(
    async (checked: boolean) => {
      const prev = memoryEnabled
      setMemoryEnabled(checked)
      setSavingSettings(true)
      try {
        const updated = await updateMemorySettings(client, { memory_enabled: checked })
        setMemoryEnabled(updated.memory_enabled)
      } catch {
        setMemoryEnabled(prev)
        toast.error(t('toggleError'))
      } finally {
        setSavingSettings(false)
      }
    },
    [client, memoryEnabled, t],
  )

  return (
    <div className="flex h-full flex-col">
      <SectionHeader
        title={t('title')}
        description={t('description')}
        contained={SETTINGS_CONTENT_WIDTH}
      />
      <div className="flex-1 overflow-y-auto px-6 py-6">
        <div className={SETTINGS_CONTENT_WIDTH}>
          <div className="mb-6 flex items-center justify-between gap-4 rounded-lg border border-border bg-card px-4 py-3.5">
            <div className="min-w-0">
              <Label htmlFor="workspace-memory-toggle" className="text-sm font-medium">
                {t('toggleLabel')}
              </Label>
              <p className="mt-0.5 text-xs text-muted-foreground">{t('toggleDescription')}</p>
            </div>
            <Switch
              id="workspace-memory-toggle"
              aria-label={t('toggleLabel')}
              checked={memoryEnabled}
              disabled={loadingSettings || savingSettings || loadError}
              onCheckedChange={handleToggle}
            />
          </div>

          <Tabs defaultValue="personal">
            <TabsList variant="line" className="w-fit">
              <TabsTrigger value="personal">{t('tabPersonal')}</TabsTrigger>
              <TabsTrigger value="workspace">{t('tabWorkspace')}</TabsTrigger>
              <TabsTrigger value="org">{t('tabOrg')}</TabsTrigger>
              <TabsTrigger value="archived">{t('tabArchived')}</TabsTrigger>
            </TabsList>
            <TabsContent value="personal" className="mt-4">
              <MemoryList wsId={wsId} scope="personal" status="active" />
            </TabsContent>
            <TabsContent value="workspace" className="mt-4">
              <MemoryList wsId={wsId} scope="workspace" status="active" />
            </TabsContent>
            <TabsContent value="org" className="mt-4">
              <MemoryList wsId={wsId} scope="org" status="active" />
            </TabsContent>
            <TabsContent value="archived" className="mt-4">
              <MemoryList wsId={wsId} status="archived" />
            </TabsContent>
          </Tabs>
        </div>
      </div>
    </div>
  )
}
