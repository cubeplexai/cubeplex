'use client'

import { useEffect, useMemo, useRef, useState } from 'react'
import { useRouter, useSearchParams } from 'next/navigation'
import { useTranslations } from 'next-intl'
import Link from 'next/link'
import { Laptop, CheckCircle2, AlertCircle, ExternalLink } from 'lucide-react'
import {
  ApiError,
  authorizeDesktopClient,
  createApiClient,
  getMe,
  type MeResult,
} from '@cubeplex/core'
import { Button, buttonVariants } from '@/components/ui/button'

const CODE_CHALLENGE_RE = /^[A-Za-z0-9_-]{43,128}$/
const LOOPBACK_REDIRECT_RE = /^http:\/\/(127\.0\.0\.1|localhost):([0-9]{1,5})\/callback$/

export function isValidDesktopRedirectUri(uri: string): boolean {
  if (uri === 'cubeplex://auth/callback') return true
  const match = LOOPBACK_REDIRECT_RE.exec(uri)
  if (!match) return false
  const port = Number(match[2])
  return Number.isInteger(port) && port >= 1 && port <= 65535
}

export function isSafeDesktopRedirectUrl(url: string): boolean {
  const qIdx = url.indexOf('?')
  const base = qIdx === -1 ? url : url.slice(0, qIdx)
  return isValidDesktopRedirectUri(base)
}

type Status = 'loading' | 'ready' | 'submitting' | 'authorized' | 'cancelled' | 'error'

export function DesktopAuthorizePage() {
  const searchParams = useSearchParams()
  const paramsKey = searchParams.toString()
  return (
    <DesktopAuthorizeContent
      key={paramsKey}
      paramsKey={paramsKey}
      codeChallenge={searchParams.get('code_challenge') ?? ''}
      codeChallengeMethod={searchParams.get('code_challenge_method') ?? 'S256'}
      redirectUri={searchParams.get('redirect_uri') ?? ''}
      state={searchParams.get('state') ?? ''}
      initialOrgId={searchParams.get('org_id') ?? ''}
    />
  )
}

interface DesktopAuthorizeContentProps {
  paramsKey: string
  codeChallenge: string
  codeChallengeMethod: string
  redirectUri: string
  state: string
  initialOrgId: string
}

function DesktopAuthorizeContent({
  paramsKey,
  codeChallenge,
  codeChallengeMethod,
  redirectUri,
  state,
  initialOrgId,
}: DesktopAuthorizeContentProps) {
  const t = useTranslations('auth.desktopAuthorize')
  const router = useRouter()
  const client = useMemo(() => createApiClient(''), [])

  const paramsValid =
    CODE_CHALLENGE_RE.test(codeChallenge) &&
    codeChallengeMethod === 'S256' &&
    isValidDesktopRedirectUri(redirectUri) &&
    state.length > 0 &&
    state.length <= 256

  const [status, setStatus] = useState<Status>(paramsValid ? 'loading' : 'error')
  const [user, setUser] = useState<MeResult | null>(null)
  const [errorMsg, setErrorMsg] = useState<string>(paramsValid ? '' : t('invalidParams'))
  const [orgChoices, setOrgChoices] = useState<string[]>([])
  const [selectedOrgId, setSelectedOrgId] = useState<string>(initialOrgId)
  const [redirectUrl, setRedirectUrl] = useState<string>('')
  const submittingRef = useRef(false)

  const buildLoginRedirect = () => {
    const nextPath = `/auth/desktop/authorize${paramsKey ? `?${paramsKey}` : ''}`
    return `/login?next=${encodeURIComponent(nextPath)}`
  }

  useEffect(() => {
    if (!paramsValid) return
    let active = true
    getMe(client)
      .then((profile) => {
        if (!active) return
        if (!profile) {
          router.replace(buildLoginRedirect())
          return
        }
        setUser(profile)
        const memberships = profile.org_memberships?.map((m) => m.org_id).filter(Boolean) ?? []
        if (memberships.length > 1) {
          setOrgChoices(memberships)
          setSelectedOrgId((prev) => (prev && memberships.includes(prev) ? prev : memberships[0]))
        }
        setStatus('ready')
      })
      .catch((err: unknown) => {
        if (!active) return
        if (err instanceof ApiError && err.status === 401) {
          router.replace(buildLoginRedirect())
          return
        }
        setErrorMsg(err instanceof Error ? err.message : t('genericError'))
        setStatus('error')
      })
    return () => {
      active = false
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps -- keyed by paramsKey; router/t are stable
  }, [client, paramsValid])

  const handleAuthorize = async () => {
    if (!paramsValid || status !== 'ready' || submittingRef.current) return
    submittingRef.current = true
    setStatus('submitting')
    setErrorMsg('')
    try {
      const res = await authorizeDesktopClient(client, {
        code_challenge: codeChallenge,
        code_challenge_method: 'S256',
        redirect_uri: redirectUri,
        state,
        ...(selectedOrgId ? { org_id: selectedOrgId } : {}),
      })
      if (!isSafeDesktopRedirectUrl(res.redirect_url)) {
        setErrorMsg(t('invalidParams'))
        setStatus('error')
        return
      }
      setRedirectUrl(res.redirect_url)
      setStatus('authorized')
      if (typeof window !== 'undefined') {
        window.location.assign(res.redirect_url)
      }
    } catch (err: unknown) {
      if (err instanceof ApiError && err.status === 401) {
        router.replace(buildLoginRedirect())
        return
      }
      if (
        err instanceof ApiError &&
        err.code === 'ambiguous_org' &&
        err.data &&
        Array.isArray((err.data as { org_ids?: unknown }).org_ids)
      ) {
        const ids = (err.data as { org_ids: unknown[] }).org_ids.filter(
          (id): id is string => typeof id === 'string' && id.length > 0,
        )
        if (ids.length > 0) {
          setOrgChoices(ids)
          setSelectedOrgId((prev) => (prev && ids.includes(prev) ? prev : ids[0]))
          setStatus('ready')
          return
        }
      }
      setErrorMsg(err instanceof Error ? err.message : t('genericError'))
      setStatus('error')
    } finally {
      submittingRef.current = false
    }
  }

  if (status === 'loading') {
    return (
      <div className="space-y-3 py-4 text-center">
        <p className="text-sm text-muted-foreground">{t('loading')}</p>
      </div>
    )
  }

  if (status === 'authorized') {
    return (
      <div className="space-y-4">
        <div className="flex items-start gap-3">
          <CheckCircle2 className="mt-0.5 size-5 shrink-0 text-primary" />
          <div className="space-y-1">
            <h2 className="text-base font-semibold tracking-tight text-foreground">
              {t('authorizedTitle')}
            </h2>
            <p className="text-sm text-muted-foreground">{t('authorizedSubtitle')}</p>
          </div>
        </div>
        {redirectUrl && (
          <a href={redirectUrl} className={buttonVariants({ className: 'w-full' })}>
            <ExternalLink className="mr-2 size-4" />
            {t('openDesktopApp')}
          </a>
        )}
        <p className="text-center text-xs text-muted-foreground">{t('closeTabHint')}</p>
      </div>
    )
  }

  if (status === 'cancelled') {
    return (
      <div className="space-y-4 text-center">
        <h2 className="text-base font-semibold tracking-tight text-foreground">
          {t('cancelledTitle')}
        </h2>
        <p className="text-sm text-muted-foreground">{t('cancelledSubtitle')}</p>
        <Link href="/" className={buttonVariants({ variant: 'outline', className: 'w-full' })}>
          {t('backToWeb')}
        </Link>
      </div>
    )
  }

  if (status === 'error') {
    return (
      <div className="space-y-4">
        <div className="flex items-start gap-3">
          <AlertCircle className="mt-0.5 size-5 shrink-0 text-destructive" />
          <div className="space-y-1">
            <h2 className="text-base font-semibold tracking-tight text-foreground">
              {t('errorTitle')}
            </h2>
            <p className="text-sm text-destructive">{errorMsg || t('genericError')}</p>
          </div>
        </div>
        <Link href="/" className={buttonVariants({ variant: 'outline', className: 'w-full' })}>
          {t('backToWeb')}
        </Link>
      </div>
    )
  }

  const displayName = user?.display_name || user?.email || ''

  return (
    <div className="space-y-5">
      <div className="flex items-start gap-3">
        <div className="grid size-9 shrink-0 place-items-center rounded-md border border-border bg-muted text-foreground">
          <Laptop className="size-4" />
        </div>
        <div className="space-y-1">
          <h2 className="text-base font-semibold tracking-tight text-foreground">{t('title')}</h2>
          <p className="text-sm text-muted-foreground">{t('subtitle')}</p>
        </div>
      </div>

      <div className="space-y-2 rounded-md border border-border bg-muted/40 p-3 text-xs">
        <div className="flex items-center justify-between gap-2">
          <span className="text-muted-foreground">{t('accountLabel')}</span>
          <span className="truncate font-medium text-foreground">{displayName}</span>
        </div>
        {user?.email && user.display_name && (
          <div className="flex items-center justify-between gap-2">
            <span className="text-muted-foreground">{t('emailLabel')}</span>
            <span className="truncate font-mono text-muted-foreground">{user.email}</span>
          </div>
        )}
        <div className="flex items-center justify-between gap-2">
          <span className="text-muted-foreground">{t('callbackLabel')}</span>
          <span className="truncate font-mono text-muted-foreground">{redirectUri}</span>
        </div>
      </div>

      {orgChoices.length > 0 && (
        <div className="space-y-2">
          <p className="text-xs font-medium text-foreground">{t('selectOrgTitle')}</p>
          <p className="text-xs text-muted-foreground">{t('selectOrgHint')}</p>
          <div className="space-y-1.5" role="radiogroup" aria-label={t('selectOrgTitle')}>
            {orgChoices.map((orgId) => (
              <label
                key={orgId}
                className="flex cursor-pointer items-center gap-2.5 rounded-md border border-border px-3 py-2 text-xs transition-colors hover:bg-muted/50"
              >
                <input
                  type="radio"
                  name="desktop-org-id"
                  value={orgId}
                  checked={selectedOrgId === orgId}
                  onChange={() => setSelectedOrgId(orgId)}
                  className="accent-primary"
                />
                <span className="font-mono text-foreground">{orgId}</span>
              </label>
            ))}
          </div>
        </div>
      )}

      <p className="text-xs leading-relaxed text-muted-foreground">{t('scopeNotice')}</p>

      <div className="flex flex-col gap-2">
        <Button
          type="button"
          className="w-full"
          disabled={status === 'submitting'}
          onClick={handleAuthorize}
        >
          {status === 'submitting' ? t('authorizing') : t('authorizeButton')}
        </Button>
        <Button
          type="button"
          variant="outline"
          className="w-full"
          disabled={status === 'submitting'}
          onClick={() => setStatus('cancelled')}
        >
          {t('cancelButton')}
        </Button>
      </div>
    </div>
  )
}
