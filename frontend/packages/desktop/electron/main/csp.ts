export function buildContentSecurityPolicy(devServerOrigin: string | null): string {
  const imgSrc = devServerOrigin
    ? `img-src 'self' data: blob: https: http://127.0.0.1:* http://localhost:* ${devServerOrigin}`
    : "img-src 'self' data: blob: https: http://127.0.0.1:* http://localhost:*"
  const mediaSrc = devServerOrigin
    ? `media-src 'self' blob: data: ${devServerOrigin}`
    : "media-src 'self' blob: data:"
  const frameSrc = "frame-src 'self' cubeplex-preview: https: http://127.0.0.1:* http://localhost:*"
  const workerSrc = devServerOrigin
    ? `worker-src 'self' blob: ${devServerOrigin}`
    : "worker-src 'self' blob:"

  if (devServerOrigin) {
    return [
      `default-src 'self' ${devServerOrigin}`,
      `script-src 'self' 'unsafe-inline' 'unsafe-eval' ${devServerOrigin}`,
      `style-src 'self' 'unsafe-inline' ${devServerOrigin}`,
      imgSrc,
      mediaSrc,
      `font-src 'self' data: ${devServerOrigin}`,
      `connect-src 'self' ${devServerOrigin} https: http://127.0.0.1:* http://localhost:* wss: ws://127.0.0.1:* ws://localhost:*`,
      frameSrc,
      workerSrc,
      "object-src 'none'",
      "base-uri 'self'",
      "frame-ancestors 'none'",
    ].join('; ')
  }
  return [
    "default-src 'self'",
    "script-src 'self'",
    "style-src 'self' 'unsafe-inline'",
    imgSrc,
    mediaSrc,
    "font-src 'self' data:",
    "connect-src 'self' https: http://127.0.0.1:* http://localhost:* wss: ws://127.0.0.1:* ws://localhost:*",
    frameSrc,
    workerSrc,
    "object-src 'none'",
    "base-uri 'self'",
    "frame-ancestors 'none'",
  ].join('; ')
}

/**
 * Meta-tag CSP for packaged `dist/index.html` (derived from `buildContentSecurityPolicy(null)`
 * with `frame-ancestors` stripped since browsers ignore `frame-ancestors` inside `<meta>`).
 */
export function buildMetaContentSecurityPolicy(): string {
  return buildContentSecurityPolicy(null)
    .split('; ')
    .filter((d) => !d.startsWith('frame-ancestors '))
    .join('; ')
}
