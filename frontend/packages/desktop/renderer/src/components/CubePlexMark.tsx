import type { SVGProps } from 'react'

export function CubePlexMark({ className, ...props }: SVGProps<SVGSVGElement>) {
  return (
    <svg
      viewBox="0 0 64 64"
      fill="none"
      focusable="false"
      aria-hidden="true"
      className={className}
      {...props}
    >
      <path
        d="M32 7 55 20 32 33 9 20 32 7Z"
        stroke="var(--brand-mark-primary, #1268e8)"
        strokeWidth="4.2"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
      <path
        d="m10 32 22 12.5L54 32M10 43.5 32 56l22-12.5"
        stroke="currentColor"
        strokeWidth="4.2"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  )
}
