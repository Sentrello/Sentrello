import { defineModule, publicBodyLimit } from "@sentrello/module-sdk";
import { registerCrm } from "./crm";
import { registerCrmCustomFields } from "./custom-fields";
import { registerCrmFormulas } from "./formulas";
import { registerInvoicing } from "./invoicing";
import { registerMailbox } from "./mailbox";
import { registerCrmNotes } from "./notes";
/*
 * Imported for its side effect: it places every table this bundle adds as
 * statutory or ordinary. `addRetention` refuses a policy against a table no
 * repository has placed, so the run-log sweep below does not register without
 * it.
 */
import "./retention-classification";
import { registerTrash } from "./trash";
import { sweepWorkflows } from "./workflow-engine";
import { registerWorkflowRetention } from "./workflow-retention";
import { registerWorkflows } from "./workflows";

/**
 * The Round-1 features that sit on top of `crm` and `money`.
 *
 * Every route below guards with `requirePermission(...)`.
 */
export default defineModule({
  id: "pro-core",
  // Built, not source: the host serves this file to the browser as-is.
  ui: `${import.meta.dir}/../ui/index.js`,
  migrations: {
    dir: `${import.meta.dir}/../drizzle`,
    table: "__drizzle_migrations_pro_core",
  },
  /*
   * `money`, not `invoicing` and `accounting`.
   *
   * Those two stopped being modules of their own when they merged into one:
   * `money` imports both and registers them itself, so at the loader there is
   * no `invoicing` to depend on. This asked for one anyway, was never
   * satisfied, and every feature in this package was silently absent —
   * installed, and not there.
   */
  requires: ["crm", "money"],
  register(ctx) {
    /*
     * How much a stranger may post, on the two doors this package opens.
     *
     * Paying an invoice from a portal link is a few bytes, and an outside system
     * starting an automation sends whatever it names the run with. The server's
     * ceiling is sized for reading an archive back in behind a session, and
     * everything between the two was a gap anybody holding one of these links
     * could stand in.
     */
    ctx.app.use("/portal/*", publicBodyLimit());
    ctx.app.use("/api/workflows/hooks/*", publicBodyLimit());

    /**
     * No Reports entry, from 2026-08-25.
     *
     * The report set moved into Accounting on 2026-08-23, and the screen that
     * drew it has moved onto the dashboard. A dashboard *is* a collection of
     * reports; a page called Reports beside a page full of figures was two
     * places to look for one answer, and the one somebody opened first decided
     * which numbers they believed.
     */
    registerCrm(ctx);
    registerCrmCustomFields(ctx);
    registerCrmFormulas(ctx);
    registerCrmNotes(ctx);
    registerInvoicing(ctx);
    registerMailbox(ctx);
    registerTrash(ctx);
    registerWorkflows(ctx);
    registerWorkflowRetention(ctx);

    /**
     * Everything nobody has looked at yet, and every automation that has
     * finished waiting.
     *
     * Every minute, which is the promise. A change also nudges the dispatcher
     * in the same process so the common case feels instant, and nothing depends
     * on that: a lost nudge, a crash or a restart costs a minute rather than
     * the automation.
     */
    ctx.registerJob({
      name: "sweep-workflows",
      cron: "* * * * *",
      handler: async () => {
        return sweepWorkflows();
      },
    });
  },
});
