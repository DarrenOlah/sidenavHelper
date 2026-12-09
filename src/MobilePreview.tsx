import { useEffect, useRef, useState } from 'react'
import { MOBILE_PREVIEW_MESSAGE, MOBILE_PREVIEW_WIDTH } from './lib/mobilePreview'

interface MobilePreviewProps {
  /** Full srcDoc from buildMobilePreviewDoc. */
  doc: string
  onSelectPath: (href: string) => void
}

// The sidenav at a phone's width, in a frame so its own viewport triggers the
// component's mobile media query. Scaled down when the column is narrower than a
// phone; the frame reports its height so the menu never scrolls inside it.
export function MobilePreview({ doc, onSelectPath }: MobilePreviewProps) {
  const outerRef = useRef<HTMLDivElement | null>(null)
  const frameRef = useRef<HTMLIFrameElement | null>(null)
  const [height, setHeight] = useState(120)
  const [scale, setScale] = useState(1)

  useEffect(() => {
    const onMessage = (e: MessageEvent) => {
      if (e.source !== frameRef.current?.contentWindow) return
      const data = e.data as { type?: string; height?: number; select?: string }
      if (data?.type !== MOBILE_PREVIEW_MESSAGE) return
      if (typeof data.height === 'number') setHeight(data.height)
      if (typeof data.select === 'string') onSelectPath(data.select)
    }
    window.addEventListener('message', onMessage)
    return () => window.removeEventListener('message', onMessage)
  }, [onSelectPath])

  useEffect(() => {
    const outer = outerRef.current
    if (!outer) return
    const ro = new ResizeObserver(() => setScale(Math.min(1, outer.clientWidth / MOBILE_PREVIEW_WIDTH)))
    ro.observe(outer)
    return () => ro.disconnect()
  }, [])

  return (
    <div ref={outerRef} className="w-full">
      <div
        className="mx-auto overflow-hidden rounded border border-gray-200"
        style={{ width: MOBILE_PREVIEW_WIDTH * scale, height: height * scale }}
      >
        <iframe
          ref={frameRef}
          srcDoc={doc}
          title="Sidenav preview at phone width"
          // Same-origin so the bundled Font Awesome face (external-link icon) loads.
          sandbox="allow-scripts allow-same-origin"
          style={{
            width: MOBILE_PREVIEW_WIDTH,
            height,
            border: 0,
            display: 'block',
            transform: `scale(${scale})`,
            transformOrigin: 'top left',
          }}
        />
      </div>
      <p className="mt-1.5 text-center text-xs text-gray-400">
        {MOBILE_PREVIEW_WIDTH}px wide — tap the menu header to open it.
      </p>
    </div>
  )
}
