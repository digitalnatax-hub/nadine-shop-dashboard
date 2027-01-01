import { NextResponse } from 'next/server'
import { ensureDatabaseSchema, getCollection } from '@/lib/db'
import { createSessionToken, SESSION_COOKIE } from '@/lib/session'
import { hashPassword, isPasswordHash, verifyPassword } from '@/lib/password'

export async function POST(request: Request) {
  try {
    await ensureDatabaseSchema()
    const { username, password } = await request.json()

    if (!username || !password) {
      return NextResponse.json({ ok: false, error: 'Username and password are required.' }, { status: 400 })
    }

    const users = await getCollection<any>('users')
    const normalizedUsername = String(username).trim().toLowerCase()
    const found = await users.findOne({ username: normalizedUsername })

    if (!found || typeof found.password !== 'string' || !await verifyPassword(String(password), found.password)) {
      return NextResponse.json({ ok: false, error: 'Invalid credentials.' }, { status: 401 })
    }

    if (!['admin', 'cashier', 'superadmin'].includes(found.role)) {
      return NextResponse.json({ ok: false, error: 'This account needs a role assignment before it can sign in.' }, { status: 403 })
    }
    if (found.status && found.status !== 'active') {
      return NextResponse.json({ ok: false, error: 'This account is suspended or archived.' }, { status: 403 })
    }

    const tenantId = found.role === 'superadmin'
      ? undefined
      : String(found.tenantId ?? (['admin', 'cashier'].includes(found.username) ? 'nadine' : ''))
    if (found.role !== 'superadmin' && !tenantId) {
      return NextResponse.json({ ok: false, error: 'This account is not assigned to a client.' }, { status: 403 })
    }

    let tenant = null
    if (tenantId) {
      tenant = await (await getCollection<any>('tenants')).findOne({ id: tenantId })
      if (tenant && tenant.status && tenant.status !== 'active') {
        return NextResponse.json({ ok: false, error: 'This client account is suspended or archived.' }, { status: 403 })
      }
      if (!tenant && !['admin', 'cashier'].includes(found.username)) {
        return NextResponse.json({ ok: false, error: 'This account is not assigned to an active client.' }, { status: 403 })
      }
    }

    if (!isPasswordHash(found.password)) {
      await users.updateOne(
        { _id: found._id, password: found.password },
        { $set: { password: await hashPassword(String(password)) } },
      )
    }

    const settings = await getCollection<any>('system_settings')
    const savedControl = await settings.findOne({ id: 'system-control' })
    const systemControl = {
      enabled: Boolean(savedControl?.enabled),
      message: typeof savedControl?.message === 'string' && savedControl.message.trim()
        ? savedControl.message.trim()
        : 'Some system services got an error. Please contact the system developer for a service status update and assistance with restoring access.',
    }

    if (systemControl.enabled && found.role !== 'superadmin') {
      return NextResponse.json({
        ok: false,
        error: systemControl.message,
        systemControl,
      }, { status: 423 })
    }

    const response = NextResponse.json({
      ok: true,
      systemControl,
      user: {
        id: found.id ?? found._id?.toString?.() ?? found._id,
        username: found.username,
        role: found.role,
        tenantId,
        businessName: tenant?.name ?? (tenantId ? "Nadine's Shop" : undefined),
        businessCategory: tenant?.category ?? (tenantId ? 'Shop' : undefined),
      },
    })
    response.cookies.set(SESSION_COOKIE, createSessionToken(found.username, found.role, tenantId), {
      httpOnly: true,
      sameSite: 'strict',
      secure: process.env.NODE_ENV === 'production',
      path: '/',
      maxAge: 12 * 60 * 60,
    })
    return response
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Database access failed.'
    return NextResponse.json({ ok: false, error: message }, { status: 503 })
  }
}
