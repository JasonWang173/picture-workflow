import { useEffect, useRef, useState } from 'react'
import { Download } from 'lucide-react'
import { apiFetch } from './authEvents'
import { isDesktopApp } from './desktopBridge'

const downloadUrl = '/api/desktop/download'

async function downloadTitle() {
  const response = await apiFetch('/api/desktop/latest', { signal: AbortSignal.timeout(15_000) })
  if (!response.ok) return ''
  const release = await response.json()
  if (release?.available !== true || release.downloadUrl !== downloadUrl ||
      typeof release.version !== 'string' || !release.version) return ''
  const size = Number.isSafeInteger(release.size) && release.size > 0 ? ` · ${Math.round(release.size / 1024 ** 2)} MB` : ''
  return `下载 FrameFood Windows 桌面端 v${release.version}（支持免选文件夹直接覆盖原图）${size}`
}

export function DesktopDownloadButton() {
  const [title, setTitle] = useState('')
  const request = useRef<Promise<string> | null>(null)
  const desktop = isDesktopApp()

  useEffect(() => {
    if (desktop) return
    // Start in the authenticated workspace. StrictMode reuses its one request.
    let active = true
    request.current ??= downloadTitle().catch(() => '')
    void request.current.then(value => { if (active) setTitle(value) })
    return () => { active = false }
  }, [desktop])

  if (desktop || !title) return null
  return <a className="toolbar-button" href={downloadUrl} title={title} download
    style={{ display: 'inline-flex', alignItems: 'center', gap: 5, borderRadius: 24, textDecoration: 'none', whiteSpace: 'nowrap' }}>
    <Download aria-hidden="true" size={13} color="var(--green)" />
    下载桌面端
  </a>
}
