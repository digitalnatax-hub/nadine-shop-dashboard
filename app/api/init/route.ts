import { NextResponse } from 'next/server'
import { ensureDatabaseSchema } from '@/lib/db'
import { isSuperadmin } from '@/lib/tenancy'

export async function POST(request: Request) {
  if (!await isSuperadmin(request)) {
    return NextResponse.json({ ok: false, error: 'Superadmin access required.' }, { status: 403 })
  }

  try {
    await ensureDatabaseSchema()
    return NextResponse.json({ ok: true, message: 'MongoDB schema is ready.' })
  } catch (error) {
    const message = error instanceof Error ? error.message : 'MongoDB is not reachable.'
    return NextResponse.json({ ok: false, error: message }, { status: 503 })
  }
}
