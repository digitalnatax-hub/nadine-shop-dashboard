import { NextResponse } from 'next/server'
import { getRequestContext, getTenantCollection } from '@/lib/tenancy'

export async function PATCH(request: Request, { params }: { params: Promise<{ id: string }> }) {
  const context = await getRequestContext(request)
  if (context?.role !== 'admin' || context.businessCategory !== 'Bar/Restaurant') {
    return NextResponse.json({ ok: false, error: 'Business administrator access required.' }, { status: 403 })
  }

  try {
    const { id } = await params
    const body = await request.json()
    const updates: Record<string, string> = {}
    if ('name' in body) {
      const name = String(body.name ?? '').trim()
      if (name.length < 2 || name.length > 80) {
        return NextResponse.json({ ok: false, error: 'Server name must be between 2 and 80 characters.' }, { status: 400 })
      }
      updates.name = name
    }
    if ('status' in body) {
      if (!['active', 'inactive'].includes(String(body.status))) {
        return NextResponse.json({ ok: false, error: 'Choose active or inactive as the server status.' }, { status: 400 })
      }
      updates.status = String(body.status)
    }
    if (!Object.keys(updates).length) {
      return NextResponse.json({ ok: false, error: 'No server updates were provided.' }, { status: 400 })
    }

    const servers = await getTenantCollection<any>(request, 'servers')
    const result = await servers.updateOne({ id }, { $set: { ...updates, updatedAt: new Date() } })
    if (!result.matchedCount) return NextResponse.json({ ok: false, error: 'Server not found.' }, { status: 404 })
    return NextResponse.json({ ok: true })
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Unable to update server.'
    return NextResponse.json({ ok: false, error: message }, { status: 503 })
  }
}
