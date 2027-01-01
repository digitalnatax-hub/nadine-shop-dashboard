import { NextResponse } from 'next/server'
import { randomInt, randomUUID } from 'node:crypto'
import { ensureDatabaseSchema, getMongoClient } from '@/lib/db'
import { getRequestContext, getTenantCollection } from '@/lib/tenancy'

const PAYMENT_METHODS = ['cash', 'petty_cash', 'bank', 'mobile_money', 'other']

function isBusinessAdmin(request: Request) {
  return getRequestContext(request).then((context) => context?.role === 'admin' && context.businessCategory === 'Bar/Restaurant')
}

export async function GET(request: Request) {
  if (!await isBusinessAdmin(request)) {
    return NextResponse.json({ ok: false, error: 'Business administrator access required.' }, { status: 403 })
  }

  try {
    await ensureDatabaseSchema()
    const serverId = new URL(request.url).searchParams.get('serverId')
    const filter = serverId ? { serverId } : {}
    const orders = await (await getTenantCollection<any>(request, 'server_orders')).find(filter).sort({ date: -1, createdAt: -1 }).toArray()
    return NextResponse.json({ ok: true, orders })
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Unable to load server orders.'
    return NextResponse.json({ ok: false, error: message }, { status: 503 })
  }
}

export async function POST(request: Request) {
  const context = await getRequestContext(request)
  if (context?.role !== 'admin' || context.businessCategory !== 'Bar/Restaurant') {
    return NextResponse.json({ ok: false, error: 'Business administrator access required.' }, { status: 403 })
  }

  try {
    await ensureDatabaseSchema()
    const body = await request.json()
    const serverId = String(body.serverId ?? '')
    const requestedItems = Array.isArray(body.items) ? body.items : []
    const vat = Boolean(body.vat)
    const paidAmount = Number(body.paidAmount ?? 0)
    const paymentMethod = String(body.paymentMethod ?? 'cash')
    if (!serverId || requestedItems.length === 0) {
      return NextResponse.json({ ok: false, error: 'Choose a server and add at least one product.' }, { status: 400 })
    }
    if (!Number.isFinite(paidAmount) || paidAmount < 0) {
      return NextResponse.json({ ok: false, error: 'Payment received must be a valid non-negative amount.' }, { status: 400 })
    }
    if (paidAmount > 0 && !PAYMENT_METHODS.includes(paymentMethod)) {
      return NextResponse.json({ ok: false, error: 'Choose a valid payment method for the amount received.' }, { status: 400 })
    }

    const orderId = randomUUID()
    const saleId = `SRV-${orderId}`
    const today = new Date().toISOString().slice(0, 10)
    const servers = await getTenantCollection<any>(request, 'servers')
    const products = await getTenantCollection<any>(request, 'products')
    const sales = await getTenantCollection<any>(request, 'sales')
    const orders = await getTenantCollection<any>(request, 'server_orders')
    const debts = await getTenantCollection<any>(request, 'debts')
    const debtPayments = await getTenantCollection<any>(request, 'debt_payments')
    const cashMovements = await getTenantCollection<any>(request, 'cash_movements')
    const pettyCash = await getTenantCollection<any>(request, 'petty_cash')
    const client = await getMongoClient()
    const session = client.startSession()
    let savedOrder: Record<string, unknown> | null = null

    try {
      await session.withTransaction(async () => {
        const server = await servers.findOne({ id: serverId, status: 'active' }, { session })
        if (!server) throw new Error('The selected server is not active.')

        const items: { productId: number; name: string; qty: number; unit: string; price: number; buy: number }[] = []
        for (const requested of requestedItems) {
          const productId = Number(requested.productId)
          const qty = Number(requested.qty)
          if (!Number.isFinite(productId) || !Number.isFinite(qty) || qty <= 0) {
            throw new Error('Each order item needs a valid product and quantity.')
          }
          const product = await products.findOne({ id: productId }, { session })
          if (!product) throw new Error('A selected product no longer exists.')
          const updated = await products.updateOne(
            { id: productId, stock: { $gte: qty } },
            { $inc: { stock: -qty } },
            { session },
          )
          if (!updated.modifiedCount) throw new Error(`${product.name} does not have enough stock.`)

          const duplicate = items.find((item) => item.productId === productId)
          if (duplicate) duplicate.qty += qty
          else items.push({
            productId,
            name: product.name,
            qty,
            unit: product.unit,
            price: Number(product.sell),
            buy: Number(product.buy ?? product.buy_price ?? 0),
          })
        }

        const subtotal = items.reduce((sum, item) => sum + item.price * item.qty, 0)
        const total = Math.round(subtotal * (vat ? 1.18 : 1))
        if (!Number.isInteger(paidAmount)) throw new Error('Payment received must be a whole RWF amount.')
        if (paidAmount > total) throw new Error('Payment received cannot be greater than the order total.')
        const balance = total - paidAmount
        const debtId = Date.now() * 1000 + randomInt(1000)
        const paymentId = `DP-SRV-${orderId}`
        const paymentStatus = balance === 0 ? 'paid' : paidAmount > 0 ? 'partial' : 'unpaid'
        const profit = items.reduce((sum, item) => sum + (item.price - item.buy) * item.qty, 0)
        const order = {
          id: orderId,
          serverId,
          serverName: server.name,
          saleId,
          debtId,
          date: today,
          items,
          subtotal,
          total,
          paidAmount,
          balance,
          paymentStatus,
          status: 'recorded',
          createdAt: new Date(),
          createdBy: context.username,
        }
        const sale = {
          id: saleId,
          date: today,
          customer: `Server: ${server.name}`,
          serverId,
          serverName: server.name,
          serverOrderId: orderId,
          items,
          subtotal,
          total,
          vatRate: vat ? 0.18 : 0,
          vatAmount: total - subtotal,
          profit,
          vat,
          paymentStatus,
          amountPaid: paidAmount,
          customerBalance: balance,
          createdAt: new Date(),
          user: context.username,
        }

        await sales.insertOne(sale, { session })
        await orders.insertOne(order, { session })
        await debts.insertOne({
          id: debtId,
          name: `Server: ${server.name}`,
          phone: '',
          amount: balance,
          original: total,
          paidAmount,
          kind: 'customer',
          due: today,
          status: balance === 0 ? 'paid' : 'unpaid',
          description: `Server order ${orderId}`,
          serverId,
          serverOrderId: orderId,
          saleId,
          createdAt: new Date(),
        }, { session })
        if (paidAmount > 0 && paymentMethod === 'petty_cash') {
          await debtPayments.insertOne({
            id: paymentId,
            debtId,
            kind: 'customer',
            amount: paidAmount,
            paymentMethod,
            date: today,
            reference: orderId,
            user: context.username,
            createdAt: new Date(),
          }, { session })
          await pettyCash.insertOne({
            id: `PC-SRV-${orderId}`,
            date: today,
            amount: paidAmount,
            reason: `Server order payment: ${server.name}`,
            type: 'customer_payment',
            category: 'Server order receipt',
            paymentMethod,
            reference: paymentId,
            user: context.username,
            createdAt: new Date(),
          }, { session })
        } else if (paidAmount > 0) {
          await debtPayments.insertOne({
            id: paymentId,
            debtId,
            kind: 'customer',
            amount: paidAmount,
            paymentMethod,
            date: today,
            reference: orderId,
            user: context.username,
            createdAt: new Date(),
          }, { session })
          await cashMovements.insertOne({
            id: `PAY-${paymentId}`,
            date: today,
            account: paymentMethod,
            type: 'customer_receipt',
            amount: paidAmount,
            reference: paymentId,
            user: context.username,
            createdAt: new Date(),
          }, { session })
        }
        savedOrder = order
      })
    } finally {
      await session.endSession()
    }

    return NextResponse.json({ ok: true, order: savedOrder }, { status: 201 })
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Unable to record server order.'
    const status = message.includes('stock') || message.includes('not active') ? 409 : message.includes('cannot be greater') || message.includes('whole RWF') ? 400 : 503
    return NextResponse.json({ ok: false, error: message }, { status })
  }
}
