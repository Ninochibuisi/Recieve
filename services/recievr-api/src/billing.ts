/**
 * The billing job: run every few minutes by the one server that runs the timed jobs (see leader.ts).
 *
 * The engine sends each plan's invoice when it's due, exactly once, and marks sent invoices paid or overdue from
 * the checkouts they started, with a webhook for each. This file emails each new invoice to the plan's customer.
 */
import type { RecievrEngine } from "@recievr/engine";
import type { Accounts } from "./accounts.js";

export async function runBillingJob(engine: Pick<RecievrEngine, "runBilling">, accounts: Pick<Accounts, "mailPlanInvoice"> | null, publicUrl: string): Promise<{ issued: number; emailed: number; paid: number; overdue: number }> {
  const run = await engine.runBilling();
  let emailed = 0;
  for (const { merchant, plan, link, invoice } of run.issued) {
    if (!accounts) {
      console.warn(`[recievr] plan ${plan.id}: invoice ${invoice.number} made but not emailed (no mail set up on this server)`);
      continue;
    }
    const r = await accounts.mailPlanInvoice({
      to: plan.customer,
      merchantName: merchant.name,
      domain: merchant.domain,
      label: plan.label,
      reference: link.reference,
      totalCents: link.amountCents,
      ...(link.items ? { items: link.items } : {}),
      url: `${publicUrl.replace(/[/]+$/, "")}/l/${link.id}`,
      dueAt: invoice.dueAt,
      number: invoice.number,
      every: plan.every,
    });
    if (r.sent) emailed++;
    else console.warn(`[recievr] plan ${plan.id}: invoice ${invoice.number} not emailed: ${r.error}`);
  }
  return { issued: run.issued.length, emailed, paid: run.paid, overdue: run.overdue };
}
