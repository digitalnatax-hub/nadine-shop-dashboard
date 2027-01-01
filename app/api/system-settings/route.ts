import { NextResponse } from 'next/server'
import { getCollection } from '@/lib/db'
import { readRequestSession } from '@/lib/session'

const DEFAULT_SYSTEM_NAME = "Nadine's Shop"
const MAX_PROFILE_PICTURE_BYTES = 2 * 1024 * 1024

type SystemSettings = {
  systemName: string
  profilePicture?: string | null
}

function isValidProfilePicture(value: unknown): value is string {
  if (typeof value !== 'string') return false

  const match = /^data:image\/(png|jpeg|webp);base64,([A-Za-z0-9+/]+={0,2})$/.exec(value)
  if (!match || match[2].length > Math.ceil(MAX_PROFILE_PICTURE_BYTES / 3) * 4) return false

  const bytes = Buffer.from(match[2], 'base64')
  if (!bytes.length || bytes.length > MAX_PROFILE_PICTURE_BYTES) return false

  if (match[1] === 'png') {
    return bytes.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))
  }
  if (match[1] === 'jpeg') {
    return bytes[0] === 255 && bytes[1] === 216 && bytes[2] === 255
  }
  return bytes.length >= 12
    && bytes.toString('ascii', 0, 4) === 'RIFF'
    && bytes.toString('ascii', 8, 12) === 'WEBP'
}

export async function GET(request: Request) {
  try {
    const settingsCollection = await getCollection<any>('system_settings')
    const saved = await settingsCollection.findOne({ id: 'branding' })
    const settings: SystemSettings = {
      systemName: typeof saved?.systemName === 'string' && saved.systemName.trim()
        ? saved.systemName.trim()
        : DEFAULT_SYSTEM_NAME,
    }

    if (readRequestSession(request)?.role === 'superadmin') {
      settings.profilePicture = typeof saved?.profilePicture === 'string' ? saved.profilePicture : null
    }

    return NextResponse.json(
      { ok: true, settings },
      { headers: { 'Cache-Control': 'no-store' } },
    )
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Unable to load system settings.'
    return NextResponse.json({ ok: false, error: message }, { status: 503 })
  }
}

export async function PATCH(request: Request) {
  if (readRequestSession(request)?.role !== 'superadmin') {
    return NextResponse.json({ ok: false, error: 'Superadmin access required.' }, { status: 403 })
  }

  try {
    const input: unknown = await request.json()
    if (!input || typeof input !== 'object' || Array.isArray(input)) {
      return NextResponse.json({ ok: false, error: 'A settings object is required.' }, { status: 400 })
    }

    const body = input as Record<string, unknown>
    const updates: Partial<SystemSettings> = {}

    if ('systemName' in body) {
      if (typeof body.systemName !== 'string' || !body.systemName.trim() || body.systemName.trim().length > 60) {
        return NextResponse.json({ ok: false, error: 'System name must be between 1 and 60 characters.' }, { status: 400 })
      }
      updates.systemName = body.systemName.trim()
    }

    if ('profilePicture' in body) {
      if (body.profilePicture === null) {
        updates.profilePicture = null
      } else if (isValidProfilePicture(body.profilePicture)) {
        updates.profilePicture = body.profilePicture
      } else {
        return NextResponse.json({ ok: false, error: 'Profile picture must be a valid PNG, JPEG, or WebP image no larger than 2 MB.' }, { status: 400 })
      }
    }

    if (!Object.keys(updates).length) {
      return NextResponse.json({ ok: false, error: 'No system settings were provided.' }, { status: 400 })
    }

    const settingsCollection = await getCollection<any>('system_settings')
    await settingsCollection.updateOne(
      { id: 'branding' },
      { $set: { ...updates, updatedAt: new Date() } },
      { upsert: true },
    )

    const saved = await settingsCollection.findOne({ id: 'branding' })
    const settings: SystemSettings = {
      systemName: typeof saved?.systemName === 'string' && saved.systemName.trim()
        ? saved.systemName.trim()
        : DEFAULT_SYSTEM_NAME,
      profilePicture: typeof saved?.profilePicture === 'string' ? saved.profilePicture : null,
    }

    return NextResponse.json({ ok: true, settings })
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Unable to update system settings.'
    return NextResponse.json({ ok: false, error: message }, { status: 503 })
  }
}
