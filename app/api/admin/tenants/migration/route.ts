import { NextResponse } from 'next/server'
import { getCollection, getDb, getMongoClient } from '@/lib/db'
import { getLegacyMigrationCounts, isSuperadmin, TENANT_DATA_COLLECTIONS } from '@/lib/tenancy'

const NADINE_TENANT = {
  id: 'nadine',
  name: "Nadine's Shop",
  category: 'Shop',
  status: 'active',
}

async function migrationStatus() {
  const tenants = await getCollection<any>('tenants')
  const nadine = await tenants.findOne({ id: NADINE_TENANT.id })
  const counts = await getLegacyMigrationCounts()

  return {
    complete: Boolean(nadine)
      && counts.unassignedUsers === 0
      && Object.values(counts.records).every((count) => count === 0),
    nadine,
    counts,
  }
}

export async function GET(request: Request) {
  if (!await isSuperadmin(request)) {
    return NextResponse.json({ ok: false, error: 'Superadmin access required.' }, { status: 403 })
  }

  try {
    return NextResponse.json({ ok: true, migration: await migrationStatus() }, {
      headers: { 'Cache-Control': 'no-store' },
    })
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Unable to inspect legacy records.'
    return NextResponse.json({ ok: false, error: message }, { status: 503 })
  }
}

export async function POST(request: Request) {
  if (!await isSuperadmin(request)) {
    return NextResponse.json({ ok: false, error: 'Superadmin access required.' }, { status: 403 })
  }

  try {
    const body = await request.json() as { confirm?: unknown }
    if (body.confirm !== 'assign-nadine-legacy-records') {
      return NextResponse.json({ ok: false, error: 'Explicit confirmation is required to assign existing records to Nadine.' }, { status: 400 })
    }

    const db = await getDb()
    const client = await getMongoClient()
    const session = client.startSession()
    const assigned: Record<string, number> = {}

    try {
      await session.withTransaction(async () => {
        const tenants = db.collection('tenants')
        const otherTenants = await tenants.countDocuments({ id: { $ne: NADINE_TENANT.id } }, { session })
        if (otherTenants) {
          throw new Error('Legacy records cannot be assigned while another client already exists. Resolve the migration state first.')
        }

        const existingNadine = await tenants.findOne({ id: NADINE_TENANT.id }, { session })
        if (existingNadine && existingNadine.name !== NADINE_TENANT.name) {
          throw new Error('An existing client already uses Nadine’s migration ID with a different business name.')
        }
        if (!existingNadine) {
          await tenants.insertOne({ ...NADINE_TENANT, createdAt: new Date(), migratedAt: new Date() }, { session })
        }

        const otherTenantFilter = {
          tenantId: { $exists: true, $nin: [null, NADINE_TENANT.id] },
        }
        const collections = [...TENANT_DATA_COLLECTIONS, 'users'] as const
        for (const name of collections) {
          const collection = db.collection(name)
          const otherRecords = name === 'users'
            ? await collection.countDocuments({ ...otherTenantFilter, role: { $ne: 'superadmin' } }, { session })
            : await collection.countDocuments(otherTenantFilter, { session })
          if (otherRecords) {
            throw new Error(`The ${name} collection already contains records assigned to another client.`)
          }
        }

        const missingTenant = { $or: [{ tenantId: { $exists: false } }, { tenantId: null }] }
        for (const name of TENANT_DATA_COLLECTIONS) {
          const result = await db.collection(name).updateMany(missingTenant, { $set: { tenantId: NADINE_TENANT.id } }, { session })
          assigned[name] = result.modifiedCount
        }
        const userResult = await db.collection('users').updateMany(
          { role: { $ne: 'superadmin' }, ...missingTenant },
          { $set: { tenantId: NADINE_TENANT.id } },
          { session },
        )
        assigned.users = userResult.modifiedCount
      })
    } finally {
      await session.endSession()
    }

    return NextResponse.json({ ok: true, assigned, migration: await migrationStatus() })
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Unable to assign legacy records.'
    const status = message.includes('already exists') || message.includes('already contains') || message.includes('already exists while')
      ? 409
      : message.includes('Explicit confirmation') ? 400 : 503
    return NextResponse.json({ ok: false, error: message }, { status })
  }
}
