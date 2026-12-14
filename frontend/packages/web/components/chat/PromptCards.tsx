'use client'

import { useTranslations } from 'next-intl'
import { FileText, Table2, Workflow } from 'lucide-react'
import { PromptCardGrid, type PromptCardItem } from '@cubeplex/ui'
import { useComposerDraft } from '@/hooks/useComposerDraft'

interface CardEntry {
  key: 'document' | 'analyze' | 'automate'
  icon: typeof FileText
}

const CARDS: CardEntry[] = [
  { key: 'document', icon: FileText },
  { key: 'analyze', icon: Table2 },
  { key: 'automate', icon: Workflow },
]

export function PromptCards() {
  const t = useTranslations('home.promptCards')
  const setDraft = useComposerDraft((s) => s.setDraft)

  const items: PromptCardItem[] = CARDS.map(({ key, icon: Icon }) => ({
    id: key,
    icon: <Icon className="size-4" strokeWidth={1.75} />,
    title: t(`${key}.title`),
    description: t(`${key}.description`),
    prompt: t(`${key}.prompt`),
  }))

  return <PromptCardGrid items={items} onSelect={setDraft} />
}
