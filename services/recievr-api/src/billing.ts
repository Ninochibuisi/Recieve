/**
 * The billing job: run every few minutes by the one server that runs the timed jobs (see leader.ts).
 *
 * The engine sends each plan's invoice when it's due, exactly once, and marks sent invoices paid or overdue from
 * the checkouts they started, with a webhook for each. This file emails each new invoice to the plan's customer.
 */
import type { RecievrEngine } from "@recievr/engine";
import type { Accounts } from "./accounts.js";

export async function runBillingJob(engine: Pick<RecievrEngine, "runBilling" | "dueReminders">, accounts: Pick<Accounts, "mailPlanInvoice" | "mailReminder"> | null, publicUrl: string): Promise<{ issued: number; emailed: number; paid: number; overdue: number; reminded: number }> {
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
  const reminded = accounts ? await sendReminders(engine, accounts, publicUrl) : 0;
  return { issued: run.issued.length, emailed, paid: run.paid, overdue: run.overdue, reminded };
}

/** Unpaid invoices, reminded around their due date. Each is recorded as sent before it's emailed. */
async function sendReminders(engine: Pick<RecievrEngine, "dueReminders">, accounts: Pick<Accounts, "mailReminder">, publicUrl: string): Promise<number> {
  let n = 0;
  for (const { merchant, link, to, dueAt, day, amountCents, reference } of await engine.dueReminders()) {
    const url = `${publicUrl.replace(/[/]+$/, "")}/l/${link.id}`;
    const r = await accounts.mailReminder({ to, merchantName: merchant.name, domain: merchant.domain, label: link.label, reference, totalCents: amountCents, url, stopUrl: `${url}/reminders`, dueAt, day });
    if (r.sent) n++;
    else console.warn(`[recievr] invoice ${link.id}: reminder not emailed: ${r.error}`);
  }
  return n;
}
