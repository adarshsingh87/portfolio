import handler, { createServerEntry } from '@tanstack/react-start/server-entry'

const TRAILING_SLASHES_RE = /\/+$/

// The router drops a trailing slash with a 307, which search engines read as
// temporary, so /blog/ and /blog can be indexed as two pages. Answer those
// requests here with a permanent 308 before the router sees them.
export default createServerEntry({
  fetch(request, ...rest) {
    const url = new URL(request.url)
    if (
      url.pathname !== '/' &&
      url.pathname.endsWith('/') &&
      (request.method === 'GET' || request.method === 'HEAD')
    ) {
      url.pathname = url.pathname.replace(TRAILING_SLASHES_RE, '') || '/'
      // An absolute URL on this origin, so a path like //example.com/ can't
      // turn into an off-site redirect.
      return Response.redirect(url.href, 308)
    }
    return handler.fetch(request, ...rest)
  },
})
