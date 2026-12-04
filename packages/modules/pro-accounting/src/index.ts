import { defineModule } from "@sentrello/module-sdk";
import { registerBankFeeds } from "./bank-feeds";
import { registerBankPayments } from "./bank-payments";
import { registerBankRules } from "./bank-rules";
import { registerBanking } from "./banking";
import { registerBudgets } from "./budgets";
import { registerContractors } from "./contractors";
import { registerCurrency } from "./currency";
import { registerAccountingCustomFields } from "./custom-fields";
import { registerDimensions } from "./dimensions";
import { registerFixedAssets } from "./fixed-assets";
import { registerJournalEntries } from "./journal-entries";
import { registerProReports } from "./pro-reports";
import { registerPurchases } from "./purchases";
import { registerReconciliation } from "./reconciliation";
import { registerRecurringBills } from "./recurring-bills";
import { registerRecurringInvoices } from "./recurring-invoices";
/*
 * Imported for its side effect of being on the load path: this bundle adds no
 * table of its own, and says so there rather than leaving it to be inferred
 * from an absence.
 */
import "./retention-classification";
import { registerStatements } from "./statements";
import { registerTaxes } from "./taxes";
import { registerVendorCredits } from "./vendor-credits";
import { registerYearEnd } from "./year-end";

/**
 * The rest of Bookkeeping, beside what `money` holds.
 *
 * Banking — bank accounts and transfers, live feeds, the rule engine,
 * statement matching and reconciliation. Assets and periods — fixed assets and
 * their depreciation, budgets, and year-end close. Payables — purchases and
 * bills, vendor credits, bank payments and payees, recurring bills, and
 * contractor tax. And the rest: journal entries, custom fields, dimensions,
 * tax, currency, the wider report set, recurring invoicing — the engine that
 * raises invoices unattended, and the screens that set its schedules up — and
 * customer statements, the document a customer asks for by phone.
 *
 * `requires: ["money"]`, not `["accounting"]` or `["invoicing"]`. Those two
 * stopped being modules of their own when they merged — `money` registers
 * both and answers for either — and pro-core's own `requires` named the
 * module that stopped existing after that merge, which is exactly how it went
 * dark.
 *
 * No `migrations` field, unlike pro-core. The twenty-one tables only this
 * module reads and writes — `bills`, `bankConnections`, `fixedAssets` and the
 * rest — stay defined in the platform schema's one migration chain, a
 * deliberate trade against running a second chain that could disagree with the
 * first. This bundle has no schema of its own to own.
 */
export default defineModule({
  id: "pro-accounting",
  // Built, not source: the host serves this file to the browser as-is.
  ui: `${import.meta.dir}/../ui/index.js`,
  requires: ["money"],
  register(ctx) {
    /**
     * The doors onto these screens, registered by the module that draws them.
     *
     * The screens ship in this bundle, and a nav entry's `moduleId` is what
     * tells the browser which bundle a screen comes from — so the entries have
     * to be this module's. The ids are addresses in the browser, so every
     * bookmark still opens the page it named, and the orders slot the pages
     * beside `money`'s under the one Money entry.
     */
    /*
     * Each page names its own heading and its own position.
     *
     * These do not pass through the Money module's arrangement: it composes
     * invoicing and accounting, and this bundle is registered by the loader
     * beside it. So a table of sections over there cannot reach these, and
     * without this every one of these pages rendered at the top of Money's
     * panel beside the dashboard, under no heading at all — worse than the
     * flat list it was meant to fix. Caught by `nav.test.ts`, which loads this
     * bundle against the real `money` module.
     *
     * The heading strings must match the ones Money uses. That is not a
     * convention anybody has to remember: the same test pins the full set, so
     * a new heading invented here fails rather than quietly opening a seventh
     * group in somebody's sidebar.
     */
    for (const page of [
      {
        id: "accounting-bills",
        label: "Bills",
        icon: "receipt",
        section: "Spending",
        order: 20,
      },
      {
        id: "accounting-banking",
        label: "Banking",
        icon: "wallet",
        section: "Banking",
        order: 21,
      },
      {
        id: "accounting-reports",
        label: "Reports",
        icon: "chart",
        section: "The books",
        order: 22.3,
      },
      {
        id: "accounting-budgets",
        label: "Budgets",
        icon: "chart",
        section: "Planning",
        order: 23,
      },
      {
        id: "accounting-assets",
        label: "Assets",
        icon: "boxes",
        section: "Planning",
        order: 23.1,
      },
      /*
       * Settings, so it sits with the settings.
       *
       * It was the last entry under "Tax", beside the four returns — a
       * screen of rates and defaults among four screens that file a legal
       * declaration. Settings are the last thing in a menu wherever you
       * are, which is the rule the whole product follows now.
       */
      {
        id: "accounting-tax",
        label: "Tax and currency",
        icon: "settings",
        section: "Settings",
        order: 25.1,
      },
    ]) {
      ctx.registerNav({
        ...page,
        parent: "money",
        group: "Money",
        requires: { bookkeeping: ["read"] },
      });
    }
    ctx.registerNav({
      id: "recurring",
      label: "Recurring",
      // 20.5 was shared with `money`'s US sales tax page, and the sequence
      // held only because the sort is stable.
      order: 19.2,
      parent: "money",
      section: "Getting paid",
      group: "Money",
      icon: "repeat",
      requires: { invoicing: ["read"] },
    });

    registerBanking(ctx);
    registerBankFeeds(ctx);
    registerBankRules(ctx);
    registerReconciliation(ctx);
    registerFixedAssets(ctx);
    registerBudgets(ctx);
    registerYearEnd(ctx);
    registerPurchases(ctx);
    registerVendorCredits(ctx);
    registerBankPayments(ctx);
    registerContractors(ctx);
    registerRecurringBills(ctx);
    registerRecurringInvoices(ctx);
    registerStatements(ctx);
    registerJournalEntries(ctx);
    registerAccountingCustomFields(ctx);
    registerDimensions(ctx);
    registerTaxes(ctx);
    registerCurrency(ctx);
    registerProReports(ctx);
  },
});
