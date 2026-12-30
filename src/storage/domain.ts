import type { Context } from '@deepseek-ai/cordis'
import { defineDomain, domainTable } from '@deepseek-ai/dsh-storage-domain'
import { BindingRepository, bindingSchema } from './bindings.ts'
import { ReceiptStore, receiptSchema } from './receipts.ts'

const spec = defineDomain({
  name: 'wecom_channel',
  version: 2,
  compatibleVersions: [1],
  tables: {
    bindings: domainTable(bindingSchema),
    receipts: domainTable(receiptSchema),
  },
})

export async function openStorage(ctx: Context) {
  const domain = await ctx.storageDomain.open(spec)
  return {
    bindings: new BindingRepository(domain.table('bindings')),
    receipts: new ReceiptStore(domain.table('receipts')),
    close: () => domain.close(),
  }
}
