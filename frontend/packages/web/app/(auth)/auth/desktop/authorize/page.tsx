import { Suspense } from 'react'
import { DesktopAuthorizePage } from '@/components/auth/DesktopAuthorizePage'

export default function Page() {
  return (
    <Suspense>
      <DesktopAuthorizePage />
    </Suspense>
  )
}
