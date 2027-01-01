import { NextRequest, NextResponse } from 'next/server'
import { getCollection } from '@/lib/db'
import { readSessionToken, SESSION_COOKIE } from '@/lib/session'
import { getRequestContext } from '@/lib/tenancy'

const publicPaths = new Set([
  '/api/auth/login',
  '/api/auth/logout',
])

export async function proxy(request: NextRequest) {
  const pathname = request.nextUrl.pathname
  const publicRead = request.method === 'GET'
    && (pathname === '/api/system-control' || pathname === '/api/system-settings')
  if (publicPaths.has(pathname) || publicRead) return NextResponse.next()

  const token = request.cookies.get(SESSION_COOKIE)?.value
  const session = readSessionToken(token)
  if (!session) {
    return NextResponse.json({ ok: false, error: 'Sign in to access this resource.' }, { status: 401 })
  }

  try {
    const context = await getRequestContext(request)
    if (!context) {
      return NextResponse.json({ ok: false, error: 'This account is inactive or not assigned to a client.' }, { status: 401 })
    }
    if (pathname === '/api/system-control' && context.role !== 'superadmin') {
      return NextResponse.json({ ok: false, error: 'Superadmin access required.' }, { status: 403 })
    }
    if (pathname === '/api/system-settings' && context.role !== 'superadmin') {
      return NextResponse.json({ ok: false, error: 'Superadmin access required.' }, { status: 403 })
    }

    if (context.role !== 'superadmin') {
      const settings = await getCollection<any>('system_settings')
      const savedControl = await settings.findOne({ id: 'system-control' })
      if (savedControl?.enabled) {
        return NextResponse.json({
          ok: false,
          error: savedControl.message || 'System Error: service is temporarily unavailable.',
        }, { status: 423 })
      }
    }

    return NextResponse.next()
  } catch (error) {
    console.error('Unable to verify system status for API request.', error)
    return NextResponse.json({ ok: false, error: 'Unable to verify system status.' }, { status: 503 })
  }
}

export const config = {
  matcher: '/api/:path*',
}
