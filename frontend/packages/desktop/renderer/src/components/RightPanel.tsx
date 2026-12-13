import { FileCode2, FolderOpen, Globe, Monitor, X } from 'lucide-react'
import type { ExecutionTargetType } from '@cubeplex/core'

export type RightPanelTab = 'environment' | 'artifacts'

interface RightPanelProps {
  tab: RightPanelTab
  onChangeTab: (tab: RightPanelTab) => void
  onClose: () => void
  executionTarget: ExecutionTargetType
  deviceId: string | null
}

export function RightPanel({
  tab,
  onChangeTab,
  onClose,
  executionTarget,
  deviceId,
}: RightPanelProps) {
  return (
    <aside className="flex w-[320px] shrink-0 flex-col border-l border-border bg-sidebar">
      <div className="flex h-11 shrink-0 items-center justify-between border-b border-border px-3">
        <div className="flex items-center gap-1">
          <button
            type="button"
            onClick={() => onChangeTab('environment')}
            className={`rounded-md px-2.5 py-1 text-xs font-medium transition-colors ${
              tab === 'environment'
                ? 'bg-muted text-foreground'
                : 'text-muted-foreground hover:text-foreground'
            }`}
          >
            {executionTarget === 'desktop_device' ? 'This Mac' : 'Cloud Sandbox'}
          </button>
          <button
            type="button"
            onClick={() => onChangeTab('artifacts')}
            className={`rounded-md px-2.5 py-1 text-xs font-medium transition-colors ${
              tab === 'artifacts'
                ? 'bg-muted text-foreground'
                : 'text-muted-foreground hover:text-foreground'
            }`}
          >
            Artifacts
          </button>
        </div>
        <button
          type="button"
          onClick={onClose}
          aria-label="Close panel"
          className="grid size-7 place-items-center rounded-md text-muted-foreground hover:bg-muted hover:text-foreground"
        >
          <X className="size-4" />
        </button>
      </div>

      <div className="flex-1 overflow-y-auto p-4 text-xs">
        {tab === 'environment' ? (
          <div className="space-y-4">
            <div className="rounded-md border border-border bg-card p-3">
              <div className="font-medium text-foreground">
                {executionTarget === 'desktop_device'
                  ? 'Local Device Environment'
                  : 'Cloud Sandbox Environment'}
              </div>
              <p className="mt-1 text-muted-foreground">
                {executionTarget === 'desktop_device'
                  ? `Paired device: ${deviceId ?? 'not registered'}`
                  : 'Commands and files run inside your workspace cloud sandbox.'}
              </p>
            </div>
            <div className="space-y-2 text-muted-foreground">
              <div className="flex items-center gap-2 rounded-md border border-border px-3 py-2">
                <FolderOpen className="size-3.5" />
                <span>Authorized Folders</span>
              </div>
              <div className="flex items-center gap-2 rounded-md border border-border px-3 py-2">
                <Globe className="size-3.5" />
                <span>Browser Relay</span>
              </div>
              <div className="flex items-center gap-2 rounded-md border border-border px-3 py-2">
                <Monitor className="size-3.5" />
                <span>Computer Control</span>
              </div>
            </div>
          </div>
        ) : (
          <div className="flex flex-col items-center justify-center py-16 text-center text-muted-foreground">
            <FileCode2 className="mb-2 size-5" />
            <p className="font-medium text-foreground">No active artifact</p>
            <p className="mt-1">Artifacts generated during a turn will preview here.</p>
          </div>
        )}
      </div>
    </aside>
  )
}
