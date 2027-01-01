import { NextResponse } from 'next/server'
import { randomUUID } from 'node:crypto'
import { ensureDatabaseSchema, getCollection, getDb, getMongoClient } from '@/lib/db'
import { hashPassword } from '@/lib/password'
import { getLegacyMigrationCounts, isSuperadmin } from '@/lib/tenancy'

const USERNAME_PATTERN = /^[a-zA-Z0-9._-]{3,32}$/
const TENANT_CATEGORIES = ['Shop', 'Bar/Restaurant']
const LEGACY_NADINE = {
  id: 'nadine',
  name: "Nadine's Shop",
  category: 'Shop',
  status: 'active',
  legacy: true,
}

async function migrationComplete() {
  const tenants = await getCollection<any>('tenants')
  const nadine = await tenants.findOne({ id: 'nadine' })
  const counts = await getLegacyMigrationCounts()
  return Boolean(nadine)
    && counts.unassignedUsers === 0
    && Object.values(counts.records).every((count) => count === 0)
}

export async function GET(request: Request) {
  if (!await isSuperadmin(request)) {
    return NextResponse.json({ ok: false, error: 'Superadmin access required.' }, { status: 403 })
  }

  try {
    await ensureDatabaseSchema()
    const [tenants, users, counts] = await Promise.all([
      (await getCollection<any>('tenants')).find({}).sort({ createdAt: 1 }).toArray(),
      (await getCollection<any>('users')).find({}, { projection: { password: 0 } }).sort({ username: 1 }).toArray(),
      getLegacyMigrationCounts(),
    ])
    const nadine = tenants.find((tenant) => tenant.id === 'nadine')
    const listedTenants = nadine ? tenants : [LEGACY_NADINE, ...tenants]

    return NextResponse.json({
      ok: true,
      tenants: listedTenants,
      users: users.map((user) => ({
        id: String(user._id),
        username: user.username,
        role: user.role ?? null,
        status: user.status ?? 'active',
        tenantId: user.tenantId ?? (user.role === 'superadmin' ? null : 'nadine'),
      })),
      migration: {
        complete: Boolean(nadine)
          && counts.unassignedUsers === 0
          && Object.values(counts.records).every((count) => count === 0),
        counts,
      },
    }, { headers: { 'Cache-Control': 'no-store' } })
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Unable to load clients and users.'
    return NextResponse.json({ ok: false, error: message }, { status: 503 })
  }
}

export async function POST(request: Request) {
  if (!await isSuperadmin(request)) {
    return NextResponse.json({ ok: false, error: 'Superadmin access required.' }, { status: 403 })
  }

  try {
    await ensureDatabaseSchema()
    if (!await migrationComplete()) {
      return NextResponse.json({
        ok: false,
        error: 'Assign the existing Nadine records to her client account before adding another client.',
      }, { status: 409 })
    }

    const input: unknown = await request.json()
    if (!input || typeof input !== 'object' || Array.isArray(input)) {
      return NextResponse.json({ ok: false, error: 'A client and administrator account are required.' }, { status: 400 })
    }
    const body = input as Record<string, unknown>
    const name = String(body.name ?? '').trim()
    const category = String(body.category ?? '')
    const username = String(body.username ?? '').trim().toLowerCase()
    const password = String(body.password ?? '')

    if (name.length < 2 || name.length > 80) {
      return NextResponse.json({ ok: false, error: 'Business name must be between 2 and 80 characters.' }, { status: 400 })
    }
    if (!TENANT_CATEGORIES.includes(category)) {
      return NextResponse.json({ ok: false, error: 'Choose Shop or Bar/Restaurant as the business category.' }, { status: 400 })
    }
    if (!USERNAME_PATTERN.test(username)) {
      return NextResponse.json({ ok: false, error: 'Username must be 3–32 letters, numbers, dots, underscores, or hyphens.' }, { status: 400 })
    }
    if (password.length < 8 || password.length > 128) {
      return NextResponse.json({ ok: false, error: 'Password must be between 8 and 128 characters.' }, { status: 400 })
    }

    const db = await getDb()
    const client = await getMongoClient()
    const session = client.startSession()
    const tenantId = randomUUID()
    const now = new Date()
    const tenant = {
      id: tenantId,
      name,
      category,
      status: 'active',
      createdAt: now,
      updatedAt: now,
    }

    try {
      await session.withTransaction(async () => {
        const existingTenant = await db.collection('tenants').findOne(
          { name: { $regex: `^${name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`, $options: 'i' } },
          { session },
        )
        if (existingTenant) throw new Error('A client with that business name already exists.')

        const existingUser = await db.collection('users').findOne({ username }, { session })
        if (existingUser) throw new Error('That username is already in use.')

        await db.collection('tenants').insertOne(tenant, { session })
        await db.collection('users').insertOne({
          username,
          password: await hashPassword(password),
          role: 'admin',
          status: 'active',
          tenantId,
          createdAt: now,
        }, { session })
      })
    } finally {
      await session.endSession()
    }

    return NextResponse.json({ ok: true, tenant: { ...tenant, adminUsername: username } }, { status: 201 })
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Unable to create client account.'
    const status = message.includes('already exists') || message.includes('already in use') ? 409 : 503
    return NextResponse.json({ ok: false, error: message }, { status })
  }
}
