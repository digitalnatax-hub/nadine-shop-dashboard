import type {
  Collection,
  BulkWriteOptions,
  CountDocumentsOptions,
  DeleteOptions,
  Document,
  FindOneAndUpdateOptions,
  Filter,
  FindOptions,
  InsertOneOptions,
  OptionalUnlessRequiredId,
  ReplaceOptions,
  UpdateFilter,
  UpdateOptions,
  WithoutId,
} from 'mongodb'
import { getCollection } from '@/lib/db'
import { readRequestSession } from '@/lib/session'

export type TenantCategory = 'Shop' | 'Bar/Restaurant'
export type UserRole = 'admin' | 'cashier' | 'superadmin'

export type RequestContext = {
  username: string
  role: UserRole
  tenantId?: string
  businessName?: string
  businessCategory?: TenantCategory
  includeLegacyRecords?: boolean
}

export const TENANT_DATA_COLLECTIONS = [
  'products',
  'sales',
  'debts',
  'petty_cash',
  'debt_payments',
  'inventory_purchases',
  'cash_movements',
  'business_expenses',
  'finance_settings',
] as const

type TenantDocument<T extends Document> = T & { tenantId: string }

const requestContexts = new WeakMap<Request, Promise<RequestContext | null>>()

const isUserRole = (role: unknown): role is UserRole =>
  role === 'admin' || role === 'cashier' || role === 'superadmin'

export function getRequestContext(request: Request) {
  const existing = requestContexts.get(request)
  if (existing) return existing

  const context = resolveRequestContext(request)
  requestContexts.set(request, context)
  return context
}

async function resolveRequestContext(request: Request): Promise<RequestContext | null> {
  const session = readRequestSession(request)
  if (!session) return null

  const users = await getCollection<Document>('users')
  const user = await users.findOne({ username: session.username })
  if (!user || user.role !== session.role || !isUserRole(user.role)) return null
  if (user.status && user.status !== 'active') return null

  if (user.role === 'superadmin') {
    return { username: user.username, role: user.role }
  }

  const legacyAccount = ['admin', 'cashier'].includes(user.username)
    && !user.tenantId
    && !session.tenantId
  const tenantId = String(user.tenantId ?? session.tenantId ?? (legacyAccount ? 'nadine' : ''))
  if (!tenantId) return null

  const tenants = await getCollection<Document>('tenants')
  const tenant = await tenants.findOne({ id: tenantId })
  if (!tenant && !legacyAccount) return null
  if (tenant && tenant.status && tenant.status !== 'active') return null

  return {
    username: user.username,
    role: user.role,
    tenantId,
    businessName: String(tenant?.name ?? "Nadine's Shop"),
    businessCategory: (tenant?.category ?? 'Shop') as TenantCategory,
    includeLegacyRecords: legacyAccount,
  }
}

function scopedFilter<T extends Document>(filter: Filter<TenantDocument<T>>, context: RequestContext): Filter<TenantDocument<T>> {
  const tenantScope = context.includeLegacyRecords
    ? { $or: [{ tenantId: context.tenantId }, { tenantId: { $exists: false } }] }
    : { tenantId: context.tenantId }

  return { $and: [filter, tenantScope] } as Filter<TenantDocument<T>>
}

function scopedUpdate<T extends Document>(update: UpdateFilter<TenantDocument<T>>, tenantId: string): UpdateFilter<TenantDocument<T>> {
  const operators = { ...update }
  if (operators.$unset) {
    operators.$unset = { ...operators.$unset }
    delete operators.$unset.tenantId
  }
  operators.$set = { ...operators.$set, tenantId } as UpdateFilter<TenantDocument<T>>['$set']
  return operators
}

export async function getTenantCollection<T extends Document>(request: Request, name: string) {
  const context = await getRequestContext(request)
  if (!context || context.role === 'superadmin' || !context.tenantId) {
    throw new Error('Authenticated tenant access is required.')
  }

  const tenantId = context.tenantId
  const collection = await getCollection<TenantDocument<T>>(name)
  return new Proxy(collection, {
    get(target, property) {
      if (property === 'find') {
        return (filter: Filter<TenantDocument<T>> = {}, options?: FindOptions) =>
          target.find(scopedFilter(filter, context), options)
      }
      if (property === 'findOne') {
        return (filter: Filter<TenantDocument<T>>, options?: FindOptions) =>
          target.findOne(scopedFilter(filter, context), options)
      }
      if (property === 'insertOne') {
        return (document: OptionalUnlessRequiredId<TenantDocument<T>>, options?: InsertOneOptions) =>
          target.insertOne({ ...document, tenantId }, options)
      }
      if (property === 'insertMany') {
        return (documents: readonly OptionalUnlessRequiredId<TenantDocument<T>>[], options?: BulkWriteOptions) =>
          target.insertMany(documents.map((document) => ({ ...document, tenantId })), options)
      }
      if (property === 'updateOne') {
        return (filter: Filter<TenantDocument<T>>, update: UpdateFilter<TenantDocument<T>>, options?: UpdateOptions) =>
          target.updateOne(scopedFilter(filter, context), scopedUpdate(update, tenantId), options)
      }
      if (property === 'updateMany') {
        return (filter: Filter<TenantDocument<T>>, update: UpdateFilter<TenantDocument<T>>, options?: UpdateOptions) =>
          target.updateMany(scopedFilter(filter, context), scopedUpdate(update, tenantId), options)
      }
      if (property === 'findOneAndUpdate') {
        return (filter: Filter<TenantDocument<T>>, update: UpdateFilter<TenantDocument<T>>, options?: FindOneAndUpdateOptions) => {
          const scoped = scopedFilter(filter, context)
          const securedUpdate = scopedUpdate(update, tenantId)
          return options
            ? target.findOneAndUpdate(scoped, securedUpdate, options)
            : target.findOneAndUpdate(scoped, securedUpdate)
        }
      }
      if (property === 'replaceOne') {
        return (filter: Filter<TenantDocument<T>>, replacement: WithoutId<TenantDocument<T>>, options?: ReplaceOptions) =>
          target.replaceOne(scopedFilter(filter, context), { ...replacement, tenantId }, options)
      }
      if (property === 'deleteOne') {
        return (filter: Filter<TenantDocument<T>> = {}, options?: DeleteOptions) =>
          target.deleteOne(scopedFilter(filter, context), options)
      }
      if (property === 'deleteMany') {
        return (filter: Filter<TenantDocument<T>> = {}, options?: DeleteOptions) =>
          target.deleteMany(scopedFilter(filter, context), options)
      }
      if (property === 'countDocuments') {
        return (filter: Filter<TenantDocument<T>> = {}, options?: CountDocumentsOptions) =>
          target.countDocuments(scopedFilter(filter, context), options)
      }
      return Reflect.get(target, property, target)
    },
  })
}

export function isSuperadmin(request: Request) {
  return getRequestContext(request).then((context) => context?.role === 'superadmin')
}

export async function getLegacyMigrationCounts() {
  const counts = await Promise.all(TENANT_DATA_COLLECTIONS.map(async (name) => {
    const collection = await getCollection<Document>(name)
    const count = await collection.countDocuments({ $or: [{ tenantId: { $exists: false } }, { tenantId: null }] })
    return [name, count] as const
  }))
  const users = await getCollection<Document>('users')
  const unassignedUsers = await users.countDocuments({
    role: { $ne: 'superadmin' },
    $or: [{ tenantId: { $exists: false } }, { tenantId: null }],
  })

  return { records: Object.fromEntries(counts), unassignedUsers }
}
