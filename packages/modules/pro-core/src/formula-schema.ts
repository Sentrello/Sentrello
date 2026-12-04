/*
 * Every row here says which organization owns it, and Postgres is told so.
 *
 * It was only ever a text column. Deleting an organization therefore left
 * this module's rows standing — invisible, because every query in the product
 * filters by organization, and so found only by the sweeps that walk every
 * row regardless: those pick orphans up, count them, and work on them for a
 * business that no longer exists. `ON DELETE CASCADE` makes
 * `DELETE FROM organizations` the whole of removing a business, and it reaches
 * this module's schema whether or not the module is loaded.
 */
import { organizations } from "@sentrello/db";
import {
  index,
  jsonb,
  pgSchema,
  text,
  timestamp,
  unique,
  uuid,
} from "@sentrello/db/orm";
import type { Expr } from "./formulas";

/**
 * The module's own Postgres schema, as `workflows`, `mailbox` and `trash`
 * have. "fields" on its own is a word half this product would like.
 */
export const formulas = pgSchema("formulas");

/**
 * One field a business worked out rather than typed.
 *
 * **A definition, and nothing else.** There is no column anywhere holding a
 * computed value, and that is the whole design: a formula is worked out when
 * somebody looks at it. A stored copy would be a second place the answer
 * lives, and it would be wrong the moment the clock passed midnight on any
 * formula counting days — which is most of the useful ones.
 *
 * Kept here rather than beside the custom fields in `crm_settings`, because
 * that column is Core's and this module may not add to it. The shape is the
 * same on purpose — a whole list written at once — so there is one idea about
 * how a business defines an extra field, not two.
 */
export const fields = formulas.table(
  "fields",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    organizationId: text("organization_id")
      .notNull()
      .references(() => organizations.id, { onDelete: "cascade" }),
    /** contact | company | deal — the same subjects the custom fields use. */
    subject: text("subject").notNull(),
    /** The slug it is addressed by, from the same `fieldId` the SDK uses. */
    key: text("key").notNull(),
    label: text("label").notNull(),
    /**
     * money | whole | days — how the answer should be read, not how it is
     * stored. Every answer is an integer; this says whether the integer is
     * cents, a count, or a number of days.
     */
    result: text("result").notNull().default("whole"),
    /**
     * The sum itself, as a tree rather than as a sentence.
     *
     * Never a string of anything. A formula is untrusted text from one
     * customer's user on a machine holding every other customer's — the shape
     * below has no room for a name this module did not put in it, which is a
     * stronger promise than any amount of care taken while parsing one.
     */
    expression: jsonb("expression").$type<Expr>().notNull(),
    createdAt: timestamp("created_at").defaultNow().notNull(),
    updatedAt: timestamp("updated_at").defaultNow().notNull(),
  },
  (t) => [
    index("formula_fields_org_idx").on(t.organizationId, t.subject),
    // Two formulas with one key on one subject would each claim the same
    // column on the screen, and each other's references.
    unique("formula_fields_key").on(t.organizationId, t.subject, t.key),
  ],
);
