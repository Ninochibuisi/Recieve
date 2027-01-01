/**
 * Email alerts for the people running a business: a payment came in, a payment needs a look, or
 * their server stopped taking updates. Each member picks which they get. Live only: test payments
 * send nothing. A failing webhook is mailed at most once an hour per project, so a server that is
 * down doesn't flood anyone's inbox.
 */
import type { WebhookEventType } from "@recievr/core";
import type { AccountStore, Member, Role } from "./accounts.js";
import type { Notifier } from "./owner.js";

export type AlertPrefs = { paid: boolean; attention: boolean; webhooks: boolean };
export const ALERT_KINDS = ["paid", "attention", "webhooks"] as const;

/** Until a member chooses: owners hear about payments; whoever runs the money or the integration hears about problems. */
export function defaultAlerts(role: Role): AlertPrefs {
  return { paid: role === "owner", attention: role === "owner" || role === "admin", webhooks: role === "owner" || role === "admin" || role === "developer" };
}
export const alertsOf = (m: Member): AlertPrefs => ({ ...defaultAlerts(m.role), ...m.alerts });

const ATTENTION: Partial<Record<WebhookEventType, (d: Record<string, unknown>) => { subject: string; line: string }>> = {
  "checkout.session.underpaid": (d) => ({ subject: "A customer paid too little", line: `Order ${d.reference} was paid short by ${usd(d.shortfall_cents)}.` }),
  "checkout.session.held": (d) => ({ subject: "A payment is on hold for review", line: `The payment for order ${d.reference} is on hold while it's reviewed. Don't ship until it's released.` }),
  "checkout.session.issue_reported": (d) => ({ subject: "A customer reported a problem", line: `A customer reported a problem with order ${d.reference}.` }),
  "checkout.session.refund_due": (d) => ({ subject: "A customer paid twice", line: `Order ${d.reference} was paid more than once. Refund the extra payment from the payment's page.` }),
  "checkout.session.disputed": (d) => (d.mode === "protected" ? { subject: "A buyer says something is wrong", line: `The buyer of order ${d.reference} says something is wrong. The money waits until it is settled. Answer on the payment's page.` } : { subject: "A card payment is being disputed", line: `The buyer of order ${d.reference} asked their bank for the money back. Answer it in your card account before its deadline, or the bank decides without you.` }),
  "checkout.session.protected": (d) => ({ subject: "Paid and protected: send the order", line: `Order ${d.reference} is paid and the money is waiting. Send it, then say so on the payment's page by ${String(d.send_by).slice(0, 10)}, or the money goes back to the buyer.` }),
  "payout.failed": (d) => ({ subject: "A payout couldn't be sent", line: `Payout ${d.reference} couldn't be sent. The amount is back in your balance.` }),
};

function usd(c: unknown): string {
  const n = typeof c === "number" && Number.isFinite(c) ? c : 0;
  return `$${(n / 100).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
}

export class MerchantAlerts {
  private byProject = new Map<string, string>();
  private loadedAt = 0;
  private lastWebhookMail = new Map<string, number>();

  constructor(
    private readonly store: AccountStore,
    private readonly mail: Notifier,
    private readonly opts: { appOrigin: string; projectName: (id: string) => Promise<string>; now?: () => number; live: boolean },
  ) {}

  private now(): number {
    return this.opts.now ? this.opts.now() : Date.now();
  }

  private async orgOf(projectId: string): Promise<string | null> {
    if (!this.byProject.has(projectId) || this.now() - this.loadedAt > 60_000) {
      this.byProject = new Map((await this.store.orgs()).flatMap((o) => o.projects.map((p) => [p, o.id] as const)));
      this.loadedAt = this.now();
    }
    return this.byProject.get(projectId) ?? null;
  }

  /**
   * A change that could send the business's money somewhere else. Goes to every owner and admin, whatever their
   * email choices, since the 24 hour wait only helps if the people who'd notice are told.
   */
  private async sendSecurity(projectId: string, subject: string, lines: string[], path: string): Promise<void> {
    if (!this.opts.live) return;
    const orgId = await this.orgOf(projectId);
    if (!orgId) return;
    const members = (await this.store.members(orgId)).filter((m) => m.role === "owner" || m.role === "admin");
    const accounts = await Promise.all(members.map((m) => this.store.byId(m.accountId)));
    const to = accounts.filter((a) => a && !a.suspended).map((a) => a!.email);
    const name = await this.opts.projectName(projectId).catch(() => "your project");
    const url = `${this.opts.appOrigin}/#${path}`;
    const body = lines.map((l) => `${name}: ${l}`);
    const text = `${body.join("\n\n")}\n\n${url}\n\nThis is a security notice, so it is always sent.`;
    for (const addr of to) await this.mail.send([addr], subject, text, { heading: subject, body, action: { label: "Check your payout addresses", url }, footnote: "This is a security notice, so it is always sent." });
  }

  private async send(projectId: string, kind: keyof AlertPrefs, subject: string, lines: string[], path: string): Promise<void> {
    if (!this.opts.live) return;
    const orgId = await this.orgOf(projectId);
    if (!orgId) return;
    const members = (await this.store.members(orgId)).filter((m) => alertsOf(m)[kind]);
    const accounts = await Promise.all(members.map((m) => this.store.byId(m.accountId)));
    const to = accounts.filter((a) => a && !a.suspended).map((a) => a!.email);
    if (!to.length) return;
    const name = await this.opts.projectName(projectId).catch(() => "your project");
    const url = `${this.opts.appOrigin}/#${path}`;
    const body = [...lines.map((l) => `${name}: ${l}`)];
    const text = `${body.join("\n\n")}\n\n${url}\n\nChoose which emails you get under Security in your dashboard.`;
    // Each address gets its own copy, so no one sees who else is on the team.
    for (const addr of to) await this.mail.send([addr], subject, text, { heading: subject, body, action: { label: "Open the dashboard", url }, footnote: "Choose which emails you get under Security in your dashboard." });
  }

  /** From the engine and payouts: every update that also goes to the business's webhook. */
  async event(projectId: string, type: WebhookEventType, data: Record<string, unknown>): Promise<void> {
    if (data.sample) return;
    if (type === "checkout.session.completed") {
      await this.send(projectId, "paid", `Paid: ${usd(data.amount_cents)}`, [`Order ${data.reference} is paid in full, ${usd(data.amount_cents)}.`], `/payments/${projectId}/${data.session_id}`);
      return;
    }
    if (type === "project.payout_address_changed" || type === "project.payout_destination_added") {
      const address = String(data.new_address ?? data.address ?? "");
      const from = typeof data.usable_from === "string" ? new Date(data.usable_from).toUTCString() : "after 24 hours";
      await this.sendSecurity(projectId, "A new payout address was added", [`${address} was added as a place your money is paid out to. It is used from ${from}.`, "If you didn't expect this, someone may be signed in to your account. Remove the address, sign out everywhere and check your passkeys under Security before then."], `/projects/${projectId}/payouts`);
      return;
    }
    const a = ATTENTION[type]?.(data);
    if (a) await this.send(projectId, "attention", a.subject, [a.line], data.session_id ? `/payments/${projectId}/${data.session_id}` : `/projects/${projectId}/payouts`);
  }

  /** An update the engine gave up sending after every retry. */
  async webhookGaveUp(projectId: string): Promise<void> {
    const last = this.lastWebhookMail.get(projectId) ?? 0;
    if (this.now() - last < 3_600_000) return;
    this.lastWebhookMail.set(projectId, this.now());
    await this.send(projectId, "webhooks", "Your server isn't taking updates", ["We tried for a day and your server didn't accept an update. Orders may not be marked paid on your side. Check your webhook, then send the update again from the webhook log."], `/projects/${projectId}/developers`);
  }
}
