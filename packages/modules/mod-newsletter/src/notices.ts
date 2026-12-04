import { db, eq } from "@sentrello/db";
import { escapeHtml } from "@sentrello/email/templates";
import { newsletterSettings } from "./schema";
import { transactionalMail } from "./smtp";

/**
 * Telling the business's own people what the module just did.
 *
 * `settings.notifyEmails` says of itself "told when an import finishes, a
 * campaign lands, or sending fails", the settings screen offers a box for it with
 * that sentence as its hint, and **nothing has ever sent them anything.** A
 * business typed its own address in and was told nothing — which is worse than
 * having no such field, because somebody who filled it in stopped watching.
 *
 * Transactional, not bulk: this is a notice to staff, so it goes by the
 * platform's own mailer first and only falls back to one of the module's own
 * servers — the reverse of a campaign, which must never leave by the address that
 * carries receipts. `transactionalMail` is where that order is decided and why.
 *
 * Never throws. A notice that failed must not fail the campaign it is about, and
 * a business with no mail provider configured simply gets no notice — the same
 * answer the expiry digest gives, and an honest one.
 */
export async function tellTheOffice(
  organizationId: string,
  subject: string,
  body: string,
): Promise<number> {
  try {
    const [row] = await db
      .select({
        notifyEmails: newsletterSettings.notifyEmails,
        fromEmail: newsletterSettings.fromEmail,
      })
      .from(newsletterSettings)
      .where(eq(newsletterSettings.organizationId, organizationId))
      .limit(1);

    const to = (row?.notifyEmails ?? []).filter((address: string) =>
      address.includes("@"),
    );
    if (to.length === 0) return 0;

    const mail = await transactionalMail(
      organizationId,
      row?.fromEmail ?? null,
    );
    if (!mail) return 0;

    /*
     * One message each rather than one with everybody in it. Three colleagues on
     * a notice is three people who can see each other's addresses, and a business
     * that lists a shared inbox beside a personal one has not agreed to that.
     */
    let sent = 0;
    for (const address of to) {
      await mail.send({
        to: address,
        subject,
        // Text, not markup: the body carries a campaign's subject, which staff
        // type, and a provider's refusal, which a stranger's server wrote.
        html: `<p>${escapeHtml(body)}</p>`,
        text: body,
      });
      sent += 1;
    }
    return sent;
  } catch (err) {
    console.warn(`[newsletter] could not send a notice: ${err}`);
    return 0;
  }
}
