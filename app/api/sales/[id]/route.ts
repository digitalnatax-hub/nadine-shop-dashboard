import { NextResponse } from 'next/server'
import type { Document } from 'mongodb'
import { ensureDatabaseSchema } from '@/lib/db'
import { getTenantCollection } from '@/lib/tenancy'

type SaleItem = { productId?: number; name: string; qty: number; unit: string; price: number; buy: number }
type DebtRecord = Document & {
  id?: number
  paymentSaleIds?: string[]
  saleId?: string
  paidAmount?: number
  original?: number
  amount?: number
  status?: string
  paidAt?: Date | null
}

export async function PATCH(request: Request, { params }: { params: Promise<{ id: string }> }) {
  try {
    await ensureDatabaseSchema()
    const { id } = await params
    const body = await request.json()
    const sales = await getTenantCollection<any>(request, 'sales')
    const products = await getTenantCollection<any>(request, 'products')
    const sale = await sales.findOne({ id })
    if (!sale) return NextResponse.json({ ok: false, error: 'Sale not found.' }, { status: 404 })
    if (sale.serverOrderId) return NextResponse.json({ ok: false, error: 'Server orders must be changed through the Servers page.' }, { status: 409 })
    if (sale.creditDebtId !== undefined) return NextResponse.json({ ok: false, error: 'Settled credit sales cannot be edited. Reverse the payment first.' }, { status: 400 })

    const requested = Array.isArray(body.items) ? body.items : []
    if (!requested.length) return NextResponse.json({ ok: false, error: 'A sale must contain at least one item.' }, { status: 400 })

    const oldItems: SaleItem[] = sale.items ?? []
    const newItems: SaleItem[] = []
    for (const item of requested) {
      const qty = Number(item.qty)
      const price = Number(item.price)
      const productId = Number(item.productId)
      if (!Number.isFinite(qty) || qty < 0 || !Number.isFinite(productId) || !Number.isFinite(price) || price < 0) {
        return NextResponse.json({ ok: false, error: 'Sale item quantities and products must be valid.' }, { status: 400 })
      }
      if (qty === 0) continue
      const product = await products.findOne({ id: productId })
      const previous = oldItems.find((entry) => Number(entry.productId) === productId || entry.name === String(item.name ?? ''))
      if (!product && !previous) return NextResponse.json({ ok: false, error: 'A selected product no longer exists.' }, { status: 400 })
      newItems.push({
        productId,
        name: previous?.name ?? product.name,
        qty,
        unit: previous?.unit ?? product.unit,
        price,
        buy: previous?.buy ?? Number(product.buy ?? product.buy_price ?? 0),
      })
    }
    if (!newItems.length) return NextResponse.json({ ok: false, error: 'A sale must contain at least one item.' }, { status: 400 })

    const stockChanges = new Map<number, number>()
    for (const item of oldItems) {
      const product = item.productId ? { id: item.productId } : await products.findOne({ name: item.name })
      if (product) stockChanges.set(Number(product.id), (stockChanges.get(Number(product.id)) ?? 0) + item.qty)
    }
    for (const item of newItems) {
      stockChanges.set(item.productId!, (stockChanges.get(item.productId!) ?? 0) - item.qty)
    }

    const applied: { id: number; delta: number }[] = []
    try {
      for (const [productId, delta] of stockChanges) {
        if (delta === 0) continue
        const filter = delta < 0 ? { id: productId, stock: { $gte: -delta } } : { id: productId }
        const result = await products.updateOne(filter, { $inc: { stock: delta } })
        if (!result.modifiedCount) throw new Error('The updated quantities exceed available stock.')
        applied.push({ id: productId, delta })
      }

      const subtotal = newItems.reduce((sum, item) => sum + item.price * item.qty, 0)
      const profit = newItems.reduce((sum, item) => sum + (item.price - item.buy) * item.qty, 0)
      const vat = Boolean(body.vat)
      const updatedSale = { ...sale, date: String(body.date ?? sale.date), items: newItems, vat, total: subtotal * (vat ? 1.18 : 1), profit, updatedAt: new Date() }
      updatedSale.subtotal = subtotal
      updatedSale.vatRate = vat ? 0.18 : 0
      updatedSale.vatAmount = updatedSale.total - subtotal
      updatedSale.paymentStatus = 'paid'
      updatedSale.amountPaid = updatedSale.total
      updatedSale.customerBalance = 0
      await sales.updateOne({ _id: sale._id }, { $set: updatedSale })
      if (sale.creditDebtId === undefined) {
        await (await getTenantCollection<any>(request, 'cash_movements')).updateOne({ id: `SALE-${id}` }, { $set: { amount: updatedSale.total, date: updatedSale.date } })
      }
      return NextResponse.json({ ok: true, sale: { id, date: updatedSale.date, items: newItems, vat, total: updatedSale.total, profit } })
    } catch (error) {
      for (const change of applied.reverse()) await products.updateOne({ id: change.id }, { $inc: { stock: -change.delta } })
      throw error
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Unable to update sale.'
    return NextResponse.json({ ok: false, error: message }, { status: 400 })
  }
}

export async function DELETE(request: Request, { params }: { params: Promise<{ id: string }> }) {
  try {
    await ensureDatabaseSchema()
    const { id } = await params
    const sales = await getTenantCollection<any>(request, 'sales')
    const products = await getTenantCollection<any>(request, 'products')
    const sale = await sales.findOne({ id })
    if (!sale) return NextResponse.json({ ok: false, error: 'Sale not found.' }, { status: 404 })
    if (sale.serverOrderId) return NextResponse.json({ ok: false, error: 'Server orders must be changed through the Servers page.' }, { status: 409 })

    if (sale.creditDebtId !== undefined) {
      const debts = await getTenantCollection<DebtRecord>(request, 'debts')
      const creditSaleDebt = await debts.findOne({ id: Number(sale.creditDebtId), saleId: id })
      if (creditSaleDebt) {
        if (Number(creditSaleDebt.paidAmount ?? 0) > 0 || Number(creditSaleDebt.amount ?? 0) < Number(creditSaleDebt.original ?? 0)) {
          return NextResponse.json({ ok: false, error: 'A credit sale cannot be deleted after a customer payment has been recorded.' }, { status: 409 })
        }
        const deletedSale = await sales.deleteOne({ _id: sale._id })
        if (!deletedSale.deletedCount) return NextResponse.json({ ok: false, error: 'Sale changed before it could be deleted.' }, { status: 409 })
        const deletedDebt = await debts.deleteOne({ _id: creditSaleDebt._id })
        if (!deletedDebt.deletedCount) {
          const saleToRestore = { ...sale }
          delete saleToRestore._id
          await sales.insertOne(saleToRestore)
          return NextResponse.json({ ok: false, error: 'The linked customer balance could not be deleted.' }, { status: 409 })
        }
        for (const item of sale.items ?? []) {
          if (item.productId) await products.updateOne({ id: Number(item.productId) }, { $inc: { stock: Number(item.qty) } })
        }
        return NextResponse.json({ ok: true, deletedCreditSale: true })
      }
      const debt = await debts.findOne({
        id: Number(sale.creditDebtId),
        $or: [{ paymentSaleIds: id }, { saleId: id }],
      })
      if (!debt) {
        if (sale.paymentAmount === undefined) {
          return NextResponse.json({ ok: false, error: 'The settled debt record was not found.' }, { status: 409 })
        }
        const removedPayment = await sales.deleteOne({ _id: sale._id, paymentAmount: sale.paymentAmount })
        if (!removedPayment.deletedCount) return NextResponse.json({ ok: false, error: 'The legacy payment changed before it could be deleted.' }, { status: 409 })
        await (await getTenantCollection<any>(request, 'cash_movements')).deleteOne({ id: `PAY-LEGACY-${id}` })
        return NextResponse.json({ ok: true, removedOrphanedPayment: true })
      }
      const paymentAmount = Number(sale.paymentAmount ?? sale.total ?? 0)
      const oldPaidAmount = Number(debt.paidAmount ?? debt.original ?? 0)
      const oldBalance = Number(debt.amount ?? 0)
      const nextPaidAmount = Math.max(0, oldPaidAmount - paymentAmount)
      const nextBalance = oldBalance + paymentAmount
      const paymentSaleIds = debt.paymentSaleIds
      const reopened = await debts.updateOne(
        {
          id: debt.id,
          $or: [{ paymentSaleIds: id }, { saleId: id }],
          ...(paymentSaleIds === undefined ? { paymentSaleIds: { $exists: false } } : { paymentSaleIds }),
        },
        {
          $set: {
            status: 'unpaid',
            amount: nextBalance,
            paidAmount: nextPaidAmount,
            paidAt: null,
            ...(paymentSaleIds === undefined ? {} : { paymentSaleIds: paymentSaleIds.filter((paymentSaleId) => paymentSaleId !== id) }),
          },
        },
      )
      if (!reopened.modifiedCount) return NextResponse.json({ ok: false, error: 'Debt balance could not be restored.' }, { status: 409 })
      const deletedSettlement = await sales.deleteOne({ _id: sale._id })
      if (!deletedSettlement.deletedCount) {
        await debts.updateOne({ id: debt.id }, { $set: { status: debt.status, amount: oldBalance, paidAmount: oldPaidAmount, paidAt: debt.paidAt } })
        return NextResponse.json({ ok: false, error: 'The payment sale could not be reversed.' }, { status: 409 })
      }
      await (await getTenantCollection<any>(request, 'cash_movements')).deleteOne({ id: `PAY-LEGACY-${id}` })
      if (debt.saleId) {
        await sales.updateOne({ id: debt.saleId }, { $set: {
          paymentStatus: nextPaidAmount === 0 ? 'unpaid' : 'partial',
          amountPaid: nextPaidAmount,
          customerBalance: nextBalance,
        } })
      }
      return NextResponse.json({ ok: true, reversedSettlement: true })
    }

    const restored = new Map<number, number>()
    for (const item of sale.items ?? []) {
      const product = item.productId
        ? await products.findOne({ id: Number(item.productId) })
        : await products.findOne({ name: item.name })
      if (!product) continue
      await products.updateOne({ id: Number(product.id) }, { $inc: { stock: Number(item.qty) } })
      restored.set(Number(product.id), (restored.get(Number(product.id)) ?? 0) + Number(item.qty))
    }

    const deleted = await sales.deleteOne({ _id: sale._id })
    if (!deleted.deletedCount) {
      for (const [productId, qty] of restored) await products.updateOne({ id: productId }, { $inc: { stock: -qty } })
      return NextResponse.json({ ok: false, error: 'Sale changed before it could be deleted.' }, { status: 409 })
    }
    await (await getTenantCollection<any>(request, 'cash_movements')).deleteOne({ id: `SALE-${id}` })
    return NextResponse.json({ ok: true })
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Unable to delete sale.'
    return NextResponse.json({ ok: false, error: message }, { status: 503 })
  }
}