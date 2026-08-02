import { withAuth } from 'next-auth/middleware';
import { NextResponse } from 'next/server';

export default withAuth(
  function middleware(req) {
    return NextResponse.next();
  },
  {
    callbacks: {
      authorized({ req, token }) {
        // Public pages only; API routes are excluded by the matcher and
        // handle their own auth checks.
        const { pathname } = req.nextUrl;
        const isPublic = pathname === '/' || pathname.startsWith('/auth');
        return isPublic || !!token;
      },
    },
  }
);

export const config = {
  matcher: ['/((?!_next|favicon.ico|api|public|assets).*)'],
};
