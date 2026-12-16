import type { ReactElement } from 'react'
import { Cpu } from 'lucide-react'
import { cn } from '../utils/cn'
import { BRAND_ICONS } from './brandIcons'

export interface ModelBrandLogoProps {
  /** Catalog / heuristic brand id (e.g. "anthropic"), or null for default icon. */
  brand: string | null
  /** Accessible name (tier or model label). */
  label: string
  size?: 'xs' | 'sm' | 'lg'
  className?: string
}

/**
 * Model-family brand glyph for the chat model picker.
 * Falls back to a generic CPU icon when brand is unknown — never letter monogram.
 */
export function ModelBrandLogo({
  brand,
  label,
  size = 'sm',
  className,
}: ModelBrandLogoProps): ReactElement {
  const boxClass = size === 'xs' ? 'size-4' : size === 'sm' ? 'size-5' : 'size-8'
  const iconPx = size === 'xs' ? 12 : size === 'sm' ? 14 : 20
  const cpuClass = size === 'xs' ? 'size-3' : size === 'sm' ? 'size-3.5' : 'size-5'
  const BrandIcon = brand ? BRAND_ICONS[brand] : undefined

  if (BrandIcon) {
    return (
      <span
        className={cn(
          'flex shrink-0 items-center justify-center rounded-full bg-muted',
          boxClass,
          className,
        )}
      >
        <BrandIcon size={iconPx} aria-label={label} />
      </span>
    )
  }

  return (
    <span
      className={cn(
        'flex shrink-0 items-center justify-center rounded-full bg-muted text-muted-foreground',
        boxClass,
        className,
      )}
      aria-hidden={false}
    >
      <Cpu aria-label={label} className={cpuClass} />
    </span>
  )
}
