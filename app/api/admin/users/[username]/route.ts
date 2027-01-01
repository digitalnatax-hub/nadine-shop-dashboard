import { NextResponse } from 'next/server'
import { getCollection } from '@/lib/db'
import { hashPassword } from '@/lib/password'
import { isSuperadmin } from '@/lib/tenancy'

const USERNAME_PATTERN = /^[a-zA-Z0-9._-]{3,32}$/
const USER_ROLES = ['admin', 'cashier']
const USER_STATUSES = ['active', 'suspended', 'archived']

export async function PATCH(request: Request, { params }: { params: Promise<{ username: string }> }) {
  if (!await isSuperadmin(request)) {
    return NextResponse.json({ ok: false, error: 'Superadmin access required.' }, { status: 403 })
  }

  try {
    const currentUsername = decodeURIComponent((await params).username)
    const input: unknown = await request.json()
    if (!input || typeof input !== 'object' || Array.isArray(input)) {
      return NextResponse.json({ ok: false, error: 'User updates are required.' }, { status: 400 })
    }
    const body = input as Record<string, unknown>
    const users = await getCollection<any>('users')
    const currentUser = await users.findOne({ username: currentUsername })
    if (!currentUser) return NextResponse.json({ ok: false, error: 'User not found.' }, { status: 404 })
    if (currentUser.role === 'superadmin') {
      return NextResponse.json({ ok: false, error: 'Superadmin accounts cannot be changed through client management.' }, { status: 403 })
    }

    const updates: Record<string, unknown> = { updatedAt: new Date() }
    if ('username' in body) {
      const username = String(body.username ?? '').trim().toLowerCase()
      if (!USERNAME_PATTERN.test(username)) {
        return NextResponse.json({ ok: false, error: 'Username must be 3–32 letters, numbers, dots, underscores, or hyphens.' }, { status: 400 })
      }
      const duplicate = await users.findOne({ username, _id: { $ne: currentUser._id } })
      if (duplicate) return NextResponse.json({ ok: false, error: 'That username is already in use.' }, { status: 409 })
      updates.username = username
    }
    if ('role' in body) {
      if (!USER_ROLES.includes(String(body.role))) {
        return NextResponse.json({ ok: false, error: 'Choose Administrator or Cashier as the role.' }, { status: 400 })
      }
      updates.role = body.role
    }
    if ('status' in body) {
      if (!USER_STATUSES.includes(String(body.status))) {
        return NextResponse.json({ ok: false, error: 'Choose active, suspended, or archived as the account status.' }, { status: 400 })
      }
      updates.status = body.status
    }
    if ('tenantId' in body) {
      const tenantId = String(body.tenantId ?? '')
      const tenant = await (await getCollection<any>('tenants')).findOne({ id: tenantId, status: { $ne: 'archived' } })
      if (!tenant) return NextResponse.json({ ok: false, error: 'Choose an existing, non-archived client.' }, { status: 400 })
      updates.tenantId = tenantId
    }
    if ('password' in body) {
      const password = String(body.password ?? '')
      if (password.length < 8 || password.length > 128) {
        return NextResponse.json({ ok: false, error: 'Password must be between 8 and 128 characters.' }, { status: 400 })
      }
      updates.password = await hashPassword(password)
    }
    if (Object.keys(updates).length === 1) {
      return NextResponse.json({ ok: false, error: 'No user updates were provided.' }, { status: 400 })
    }

    await users.updateOne({ _id: currentUser._id }, { $set: updates })
    const saved = await users.findOne({ _id: currentUser._id }, { projection: { password: 0 } })
    return NextResponse.json({ ok: true, user: saved })
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Unable to update user.'
    return NextResponse.json({ ok: false, error: message }, { status: 503 })
  }
}

export async function DELETE(request: Request, { params }: { params: Promise<{ username: string }> }) {
  if (!await isSuperadmin(request)) {
    return NextResponse.json({ ok: false, error: 'Superadmin access required.' }, { status: 403 })
  }

  try {
    const username = decodeURIComponent((await params).username)
    const users = await getCollection<any>('users')
    const user = await users.findOne({ username })
    if (!user) return NextResponse.json({ ok: false, error: 'User not found.' }, { status: 404 })
    if (user.role === 'superadmin') {
      return NextResponse.json({ ok: false, error: 'Superadmin accounts cannot be archived through client management.' }, { status: 403 })
    }
    await users.updateOne({ _id: user._id }, { $set: { status: 'archived', updatedAt: new Date() } })
    return NextResponse.json({ ok: true, archived: true })
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Unable to archive user.'
    return NextResponse.json({ ok: false, error: message }, { status: 503 })
  }
}
