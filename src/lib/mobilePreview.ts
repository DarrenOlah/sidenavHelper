// Builds the srcDoc for the Mobile live preview. The sidenav's mobile layout is a
// `max-width: 768px` media query (and sidenav.js checks the same query before
// collapsing), so it can only be shown in a frame whose own viewport is phone-sized —
// the inline Desktop preview can't trigger it. Preview only; never in the output.

export const MOBILE_PREVIEW_WIDTH = 390
export const MOBILE_PREVIEW_MESSAGE = 'au-sidenav-mobile-preview'

export interface MobilePreviewDocInput {
  /** The bare generated <nav class="au-sidenav">…</nav>. */
  navHtml: string
  /** Sidenav CSS (accent applied) plus any preview-only rules. */
  css: string
  /** sidenav.js source. */
  js: string
  /** Simulated "you are here" path, or null for none. */
  currentPath: string | null
}

function escapeAttr(s: string): string {
  return s.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
}

// Keep inlined CSS/JS from closing their own element early.
function inlineSafe(s: string, tag: 'style' | 'script'): string {
  return s.replace(new RegExp(`</${tag}`, 'gi'), `<\\/${tag}`)
}

export function buildMobilePreviewDoc({ navHtml, css, js, currentPath }: MobilePreviewDocInput): string {
  const nav = currentPath
    ? navHtml.replace(/^<nav class="au-sidenav"/, `<nav class="au-sidenav" data-au-current-path="${escapeAttr(currentPath)}"`)
    : navHtml
  // Clicking a link picks the simulated current page (reported to the parent) instead
  // of navigating; the frame also reports its height as the menu opens and closes.
  const bridge = `(function () {
  var MSG = ${JSON.stringify(MOBILE_PREVIEW_MESSAGE)};
  document.addEventListener('click', function (e) {
    var a = e.target.closest && e.target.closest('a[href]');
    if (!a) return;
    e.preventDefault();
    parent.postMessage({ type: MSG, select: a.getAttribute('href') || '' }, '*');
  });
  function report() {
    parent.postMessage({ type: MSG, height: Math.ceil(document.body.getBoundingClientRect().height) }, '*');
  }
  new ResizeObserver(report).observe(document.body);
  report();
})();`
  return `<!DOCTYPE html>
<html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<style>html,body{margin:0}body{padding:16px;background:#fff;font-family:ui-sans-serif,system-ui,sans-serif,"Apple Color Emoji","Segoe UI Emoji";line-height:1.5}*,*::before,*::after{box-sizing:border-box}</style>
<style>${inlineSafe(css, 'style')}</style>
</head><body>
${nav}
<script>${inlineSafe(js, 'script')}</script>
<script>${bridge}</script>
</body></html>`
}
