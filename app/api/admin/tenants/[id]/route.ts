import { NextResponse } from 'next/server'
import { getCollection } from '@/lib/db'
import { isSuperadmin, type TenantCategory } from '@/lib/tenancy'

const TENANT_CATEGORIES: TenantCategory[] = ['Shop', 'Bar/Restaurant']
const TENANT_STATUSES = ['active', 'suspended', 'archived']

export async function PATCH(request: Request, { params }: { params: Promise<{ id: string }> }) {
  if (!await isSuperadmin(request)) {
    return NextResponse.json({ ok: false, error: 'Superadmin access required.' }, { status: 403 })
  }

  try {
    const { id } = await params
    const input: unknown = await request.json()
    if (!input || typeof input !== 'object' || Array.isArray(input)) {
      return NextResponse.json({ ok: false, error: 'Client updates are required.' }, { status: 400 })
    }

    const body = input as Record<string, unknown>
    const updates: Record<string, unknown> = { updatedAt: new Date() }
    if ('name' in body) {
      const name = String(body.name ?? '').trim()
      if (name.length < 2 || name.length > 80) {
        return NextResponse.json({ ok: false, error: 'Business name must be between 2 and 80 characters.' }, { status: 400 })
      }
      updates.name = name
    }
    if ('category' in body) {
      if (!TENANT_CATEGORIES.includes(body.category as TenantCategory)) {
        return NextResponse.json({ ok: false, error: 'Choose Shop or Bar/Restaurant as the business category.' }, { status: 400 })
      }
      updates.category = body.category
    }
    if ('status' in body) {
      if (!TENANT_STATUSES.includes(String(body.status))) {
        return NextResponse.json({ ok: false, error: 'Choose active, suspended, or archived as the client status.' }, { status: 400 })
      }
      updates.status = body.status
    }
    if (Object.keys(updates).length === 1) {
      return NextResponse.json({ ok: false, error: 'No client updates were provided.' }, { status: 400 })
    }

    const tenants = await getCollection<any>('tenants')
    const result = await tenants.updateOne({ id }, { $set: updates })
    if (!result.matchedCount) {
      return NextResponse.json({ ok: false, error: 'Client not found.' }, { status: 404 })
    }

    const tenant = await tenants.findOne({ id })
    return NextResponse.json({ ok: true, tenant })
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Unable to update client.'
    return NextResponse.json({ ok: false, error: message }, { status: 503 })
  }
}

export async function DELETE(request: Request, { params }: { params: Promise<{ id: string }> }) {
  if (!await isSuperadmin(request)) {
    return NextResponse.json({ ok: false, error: 'Superadmin access required.' }, { status: 403 })
  }

  try {
    const { id } = await params
    const tenants = await getCollection<any>('tenants')
    const result = await tenants.updateOne({ id, status: { $ne: 'archived' } }, { $set: { status: 'archived', updatedAt: new Date() } })
    if (!result.modifiedCount) {
      return NextResponse.json({ ok: false, error: 'Client not found or already archived.' }, { status: 404 })
    }
    return NextResponse.json({ ok: true, archived: true })
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Unable to archive client.'
    return NextResponse.json({ ok: false, error: message }, { status: 503 })
  }
}
