import { NextResponse } from 'next/server'
import { randomUUID } from 'node:crypto'
import { ensureDatabaseSchema } from '@/lib/db'
import { getRequestContext, getTenantCollection } from '@/lib/tenancy'

function isBusinessAdmin(request: Request) {
  return getRequestContext(request).then((context) => context?.role === 'admin' && context.businessCategory === 'Bar/Restaurant')
}

export async function GET(request: Request) {
  if (!await isBusinessAdmin(request)) {
    return NextResponse.json({ ok: false, error: 'Business administrator access required.' }, { status: 403 })
  }

  try {
    await ensureDatabaseSchema()
    const [servers, orders] = await Promise.all([
      (await getTenantCollection<any>(request, 'servers')).find({}).sort({ name: 1 }).toArray(),
      (await getTenantCollection<any>(request, 'server_orders')).find({}).toArray(),
    ])
    const serverTotals = new Map<string, { balance: number; orders: number }>()
    for (const order of orders) {
      const current = serverTotals.get(order.serverId) ?? { balance: 0, orders: 0 }
      current.balance += Number(order.balance ?? 0)
      current.orders += 1
      serverTotals.set(order.serverId, current)
    }

    return NextResponse.json({
      ok: true,
      servers: servers.map((server) => ({
        id: server.id,
        name: server.name,
        status: server.status ?? 'active',
        outstanding: serverTotals.get(server.id)?.balance ?? 0,
        orderCount: serverTotals.get(server.id)?.orders ?? 0,
      })),
    })
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Unable to load servers.'
    return NextResponse.json({ ok: false, error: message }, { status: 503 })
  }
}

export async function POST(request: Request) {
  if (!await isBusinessAdmin(request)) {
    return NextResponse.json({ ok: false, error: 'Business administrator access required.' }, { status: 403 })
  }

  try {
    await ensureDatabaseSchema()
    const body = await request.json()
    const name = String(body.name ?? '').trim()
    if (name.length < 2 || name.length > 80) {
      return NextResponse.json({ ok: false, error: 'Server name must be between 2 and 80 characters.' }, { status: 400 })
    }

    const servers = await getTenantCollection<any>(request, 'servers')
    const existing = await servers.findOne({ name: { $regex: `^${name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`, $options: 'i' } })
    if (existing) return NextResponse.json({ ok: false, error: 'A server with that name already exists.' }, { status: 409 })

    const server = { id: randomUUID(), name, status: 'active', createdAt: new Date() }
    await servers.insertOne(server)
    return NextResponse.json({ ok: true, server }, { status: 201 })
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Unable to add server.'
    return NextResponse.json({ ok: false, error: message }, { status: 503 })
  }
}
