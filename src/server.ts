import handler, { createServerEntry } from '@tanstack/react-start/server-entry'

const TRAILING_SLASHES_RE = /\/+$/

// The router's own trailing-slash redirect is a 307, which tells search
// engines the move is temporary. Answer it here with a permanent one.
export default createServerEntry({
  fetch(request, opts) {
    const url = new URL(request.url)
    if (url.pathname !== '/' && url.pathname.endsWith('/')) {
      url.pathname = url.pathname.replace(TRAILING_SLASHES_RE, '') || '/'
      return Response.redirect(url.toString(), 301)
    }
    return handler.fetch(request, opts)
  },
})
