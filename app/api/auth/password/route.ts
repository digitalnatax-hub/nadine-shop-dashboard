import { NextResponse } from 'next/server'
import { ensureDatabaseSchema, getCollection } from '@/lib/db'
import { readRequestSession } from '@/lib/session'
import { hashPassword, verifyPassword } from '@/lib/password'

export async function PATCH(request: Request) {
  const session = readRequestSession(request)
  if (!session) {
    return NextResponse.json({ ok: false, error: 'Sign in to change your password.' }, { status: 401 })
  }

  try {
    await ensureDatabaseSchema()
    const body = await request.json()
    const currentPassword = String(body.currentPassword ?? '')
    const newPassword = String(body.newPassword ?? '')

    if (!currentPassword || newPassword.length < 6) {
      return NextResponse.json({ ok: false, error: 'Current password and a new password of at least 6 characters are required.' }, { status: 400 })
    }

    const users = await getCollection<any>('users')
    const user = await users.findOne({ username: session.username, role: session.role })
    if (!user || typeof user.password !== 'string' || !await verifyPassword(currentPassword, user.password)) {
      return NextResponse.json({ ok: false, error: 'Current password is incorrect.' }, { status: 401 })
    }

    await users.updateOne({ _id: user._id }, { $set: { password: await hashPassword(newPassword) } })
    return NextResponse.json({ ok: true })
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Unable to change password.'
    return NextResponse.json({ ok: false, error: message }, { status: 503 })
  }
}