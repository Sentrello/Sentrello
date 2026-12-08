import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { api, type Tag } from "../lib/api";
import { useSession } from "../lib/auth";
import { Avatar } from "../lib/avatar";
import {
  FALLBACK_SETTINGS,
  isDecided,
  managerName,
  useCrmManagers,
  useCrmSettings,
} from "../lib/crm-settings";
import { Icon } from "../lib/icons";
import {
  ComputedCells,
  type ComputedColumn,
  listQueryString,
  useArrivingFilters,
  useListState,
} from "../lib/list-ui";
import { problem, toCents } from "../lib/money";
import { RelatedLink, useNavigation } from "../lib/navigation";
import { SavedViews } from "../lib/saved-views";
import {
  Button,
  Card,
  ErrorNote,
  Field,
  formatCount,
  formatDate,
  formatMoney,
  Input,
  Loading,
  MenuItem,
  muted,
  Page,
  PageActions,
  RowMenu,
  Select,
  Toolbar,
} from "../lib/ui";

/**
 * The pipeline, as a board.
 *
 * Each column carries its total, because the question a business asks a
 * pipeline is "how much is in play", not "how many cards are there". A board
 * that only counts cards makes a £2,000 job look like a £20,000 one.
 */

interface Deal {
  id: string;
  name: string;
  stage: string;
  amountCents: number;
  category: string | null;
  expectedCloseOn: string | null;
  position: number;
  companyId: string | null;
  /**
   * Whose job it is, resolved for the page by the list route.
   *
   * The board used to build its own lookup by fetching every company, which
   * is capped at a thousand rows — so at a larger business a card lost the
   * customer's name and, with it, the initials on its avatar.
   */
  companyName: string | null;
  /** Whether the company has a logo worth asking the server for. */
  companyLogo?: boolean;
  archivedAt: string | null;
  /** Worked out on read by whatever module defines computed columns. */
  computed?: Record<string, { value: number | string | null; reason?: string }>;
}

/** Left to right, in the order a deal actually travels. */
/**
 * What the board draws before the server has answered.
 *
 * These used to *be* the pipeline, hard-coded here, which meant every business
 * ran the process a developer picked. They are now only the fallback: CRM
 * Settings owns the real list, and an instance that has never opened it gets
 * exactly these.
 */

interface Stage {
  id: string;
  label: string;
}

/**
 * Moving a card without dragging it.
 *
 * Drag and drop is the natural gesture and it is not available to everybody —
 * a keyboard, a screen reader and a touch screen all need somewhere else to
 * go. Three dots is the smallest thing that provides it.
 */
/**
 * Moving a deal, from the card it is on.
 *
 * This was a hand-rolled panel and it had all three faults `RowMenu` exists to
 * solve, which is what a hand-rolled panel gets you.
 *
 * It was absolutely positioned inside a `<section className="… overflow-x-auto">`,
 * so a card near the right edge of a column had its menu clipped by the
 * scroller — the board is horizontal, so that is most of them on a narrow
 * window. `RowMenu` measures the trigger and draws into a portal on the body,
 * which no ancestor can cut.
 *
 * And it closed on `onMouseLeave` and nothing else. No Escape, no click
 * outside, no close on blur. Open it with a keyboard and there was no way to
 * shut it with one; open it on a touchscreen, where there is no such thing as
 * leaving with the pointer, and it stayed open until something else was
 * pressed.
 */
/**
 * Which rows a move up or down actually changes, and to what.
 *
 * Every card whose index changed, not just the two that swapped. A column whose
 * deals all carry position 0 — which is every column on every instance before
 * anybody touches one — cannot be reordered by exchanging two zeroes. So the
 * column is written out in its new order and only the rows that differ are
 * returned: the whole column the first time it is touched, two on each move
 * after that.
 *
 * Off either end is no move rather than a clamped one. "Move up" on the top
 * card is not offered, and a caller that asks anyway gets nothing rather than a
 * write that looks like it did something.
 */
export function reindexed(
  column: { id: string; position: number }[],
  id: string,
  by: -1 | 1,
): { id: string; position: number }[] {
  const from = column.findIndex((d) => d.id === id);
  const to = from + by;
  if (from < 0 || to < 0 || to >= column.length) return [];

  const next = [...column];
  const [lifted] = next.splice(from, 1);
  if (lifted) next.splice(to, 0, lifted);

  return next
    .map((d, position) => ({ id: d.id, position, was: d.position }))
    .filter((row) => row.was !== row.position)
    .map(({ id: rowId, position }) => ({ id: rowId, position }));
}

function StageMenu({
  deal,
  stages,
  onMove,
  onReorder,
  canMoveUp,
  canMoveDown,
}: {
  deal: Deal;
  stages: Stage[];
  onMove: (id: string, stage: string) => void;
  /** Up or down inside the column it is already in. */
  onReorder: (id: string, by: -1 | 1) => void;
  canMoveUp: boolean;
  canMoveDown: boolean;
}) {
  return (
    <div className="shrink-0">
      {/*
        Named for the deal, not for one of the things the menu does.

        `RowMenu` builds "More for <label>", so a label of "Move Walk A" read
        as "More for Move Walk A" — and the menu stopped being only about
        moving when ordering went into it.
      */}
      <RowMenu label={deal.name}>
        {(close) => [
          /*
           * Order inside the column, which the board could not do at all until
           * 2026-09-29 — the route took a position and nothing sent one.
           *
           * Here rather than as a drag target between cards: a drop zone
           * between two cards is a mouse gesture, and this menu exists
           * precisely because the mouse gesture is not available to everybody.
           * The first card has no "up" and the last has no "down", offered as
           * absent rather than as a control that does nothing.
           */
          canMoveUp ? (
            <MenuItem
              key="up"
              needs={{ crm: ["update"] }}
              onClick={() => {
                onReorder(deal.id, -1);
                close();
              }}
            >
              Move up
            </MenuItem>
          ) : null,
          canMoveDown ? (
            <MenuItem
              key="down"
              needs={{ crm: ["update"] }}
              onClick={() => {
                onReorder(deal.id, 1);
                close();
              }}
            >
              Move down
            </MenuItem>
          ) : null,
          ...stages
            .filter((s) => s.id !== deal.stage)
            .map((s) => (
              /*
               * Moving a deal between stages is the write this board exists
               * for, and it was open to anybody who could read the board.
               * Built in a loop over the stages, so there is one handler for
               * however many columns a business has and it calls a prop
               * rather than a mutation — which is why the scanner that reads
               * handlers never saw it.
               */
              <MenuItem
                key={s.id}
                needs={{ crm: ["update"] }}
                onClick={() => {
                  onMove(deal.id, s.id);
                  close();
                }}
              >
                Move to {s.label}
              </MenuItem>
            )),
        ]}
      </RowMenu>
    </div>
  );
}

function Column({
  stages,
  stage,
  label,
  deals,
  columns,
  onMove,
  onReorder,
  quiet = false,
}: {
  /** Every stage, so a card can be moved to any of them without a mouse. */
  stages: Stage[];
  stage: string;
  label: string;
  deals: Deal[];
  /** Columns a module works out, when this instance has one that does. */
  columns: ComputedColumn[] | undefined;
  onMove: (id: string, stage: string) => void;
  /** Up or down within this column, by one place. */
  onReorder: (id: string, by: -1 | 1) => void;
  /**
   * Stay silent when the whole board is empty.
   *
   * Five columns each saying "Nothing here." is five ways of saying one
   * thing, and it is what the board says to every new business on its first
   * morning. The board says it once instead, above them, and these go back
   * to meaning what they were for: this stage is empty and the others are
   * not.
   */
  quiet?: boolean;
}) {
  const { open } = useNavigation();
  const total = deals.reduce((sum, d) => sum + d.amountCents, 0);

  return (
    // biome-ignore lint/a11y/noStaticElementInteractions: a drop target; keyboard users get the stage select on each card
    <div
      className="flex w-64 shrink-0 flex-col rounded-lg border border-line p-2"
      style={{ background: "var(--surface)" }}
      // Dropping is how a card changes column. Keyboard users get the select
      // on each card instead, so the board is not mouse-only.
      onDragOver={(e) => e.preventDefault()}
      onDrop={(e) => {
        e.preventDefault();
        const id = e.dataTransfer.getData("text/plain");
        if (id) onMove(id, stage);
      }}
    >
      <div className="mb-2 flex items-baseline justify-between px-1">
        <span className="text-sm font-medium">{label}</span>
        <span className="text-xs" style={muted}>
          {formatCount(deals.length)} · {formatMoney(total)}
        </span>
      </div>

      <div className="flex flex-col gap-(--gap-toolbar)">
        {deals.map((d, index) => (
          // biome-ignore lint/a11y/noStaticElementInteractions: dragging is an addition; keyboard users get the stage select on each card
          <div
            key={d.id}
            draggable
            onDragStart={(e) => e.dataTransfer.setData("text/plain", d.id)}
            className="rounded border border-line p-2"
            style={{ background: "var(--surface-raised)" }}
          >
            <div className="flex items-start gap-(--gap-toolbar)">
              {/*
                Whose deal it is, at a glance. A column of names alone tells
                you what is in play but not who with, which is the first thing
                anybody looking at a pipeline wants to know.
              */}
              {d.companyId ? (
                <Avatar
                  src={
                    d.companyLogo
                      ? `/api/crm/companies/${d.companyId}/image`
                      : null
                  }
                  // The company's initials, not the deal's: the mark is there
                  // to say who the job is for, and "RR" for "Roof
                  // replacement" says nothing at all.
                  name={d.companyName ?? d.name}
                  size={24}
                  rounded="md"
                />
              ) : null}
              <div className="min-w-0 flex-1">
                <RelatedLink
                  to={{ moduleId: "deals", recordId: d.id, title: d.name }}
                >
                  {d.name}
                </RelatedLink>
                <div
                  className="mt-0.5 flex flex-wrap gap-x-(--gap-toolbar) text-xs"
                  style={muted}
                >
                  {/*
                    The date came down the wire and nothing drew it.

                    `expectedCloseOn` has been on every row of this query since
                    the board was written, and `crm.md` has always said the card
                    carries it — a field fetched, typed, and read by nobody,
                    which is this project's commonest defect. It is also the one
                    thing a pipeline is looked at for: a deal that should have
                    closed last month is what you came to find.
                  */}
                  <span>
                    {formatMoney(d.amountCents)}
                    {d.category ? ` · ${d.category}` : ""}
                    {d.expectedCloseOn
                      ? ` · closes ${formatDate(d.expectedCloseOn)}`
                      : ""}
                  </span>
                  <ComputedCells columns={columns} row={d} />
                </div>
              </div>

              {/*
                The same move, reachable without a mouse.

                A menu rather than the select that used to sit across the
                bottom of every card: a deal is a thing you drag, and a
                permanent dropdown on each one made the board look like a
                form. Behind a button it stays out of the way and the board
                stays operable from the keyboard, which dragging alone is not.
              */}
              <StageMenu
                deal={d}
                stages={stages}
                onMove={onMove}
                onReorder={onReorder}
                canMoveUp={index > 0}
                canMoveDown={index < deals.length - 1}
              />
            </div>
          </div>
        ))}
        {deals.length === 0 && !quiet ? (
          <p className="px-1 py-2 text-xs" style={muted}>
            Nothing here.
          </p>
        ) : null}
      </div>
    </div>
  );
}

export function Deals() {
  const qc = useQueryClient();
  const [adding, setAdding] = useState(false);
  const [name, setName] = useState("");
  const [amount, setAmount] = useState("");

  /**
   * A board is never paged: every column has to show everything in it, or the
   * totals across the top are lies. So the query goes out unpaged, and the
   * narrowing is done by the search and the filters instead.
   *
   * Unpaged is still capped — a thousand rows, said in `truncated` — and that
   * is the one case where the paragraph above stops being true. So the flag
   * is read and the board says the totals are of what it can see, instead of
   * printing a figure that is confidently short. Narrowing the filters is the
   * answer, and it is the answer the board already has.
   */
  const state = useListState({ sort: "position", order: "asc" });
  // A stage somebody pressed on the dashboard. The Clear beside the search is
  // already the way back, so nothing else is needed here.
  useArrivingFilters(state);
  const query = listQueryString(state, false);
  const { data, isLoading, error } = useQuery({
    queryKey: ["deals", query],
    queryFn: () =>
      api<{
        deals: Deal[];
        computedColumns?: ComputedColumn[];
        truncated?: boolean;
      }>(`/api/deals?${query}`),
    placeholderData: (previous) => previous,
  });

  /**
   * The pipeline this business actually runs, from CRM Settings.
   *
   * Falls back to the defaults rather than an empty board while it loads, and
   * on an instance that has never configured them.
   */
  const settings = useCrmSettings();
  const stages = settings.dealStages.length
    ? settings.dealStages
    : FALLBACK_SETTINGS.dealStages;

  const session = useSession();
  const myId = session.data?.user?.id;
  const managers = useCrmManagers();

  // No error branch on purpose: all this feeds is the tag filter, which just
  // disappears. A dropdown with nothing in it claims nothing about the deals,
  // and a note beside every lookup on a board is how notes get ignored.
  const tags = useQuery({
    queryKey: ["tags"],
    queryFn: () => api<{ tags: Tag[] }>("/api/tags"),
  });

  const move = useMutation({
    mutationFn: ({ id, stage }: { id: string; stage: string }) =>
      api(`/api/deals/${id}/move`, {
        method: "PATCH",
        body: JSON.stringify({ stage }),
      }),
    onSuccess: () => qc.invalidateQueries({ queryKey: ["deals"] }),
  });

  const create = useMutation({
    mutationFn: () =>
      api("/api/deals", {
        method: "POST",
        body: JSON.stringify({
          name,
          // Typed in pounds or dollars; stored as integer cents, like all money
          // in this system.
          amountCents: toCents(amount),
          stage: "opportunity",
        }),
      }),
    onSuccess: () => {
      setName("");
      setAmount("");
      setAdding(false);
      qc.invalidateQueries({ queryKey: ["deals"] });
    },
  });

  // Archived deals are already excluded by the server unless asked for.
  //
  // Above the early return below, because the mutation under it is a hook and a
  // hook after a return is a hook that does not always run.
  const deals = data?.deals ?? [];
  const byStage = (stage: string) =>
    deals
      .filter((d) => d.stage === stage)
      .sort((a, b) => a.position - b.position || a.name.localeCompare(b.name));

  /**
   * Where a deal sits inside its column.
   *
   * `PATCH /api/deals/:id/move` has taken a `position` since it was written,
   * validated it and clamped it — and nothing in the product ever sent one, so
   * every deal kept the position it was created with and the board fell back to
   * sorting by name. The site sold "ordering" on the strength of that until
   * 2026-09-29.
   *
   * **Every card whose index changed, not just the two that swapped.** A column
   * whose deals all carry position 0 — which is every column on every instance
   * today — cannot be reordered by swapping two zeroes. So the whole column is
   * written out in its new order and only the rows that actually differ are
   * sent: N calls the first time a column is touched, two on each after that,
   * and a column that somebody has already ordered costs exactly the two.
   */
  const reorder = useMutation({
    mutationFn: async ({ id, by }: { id: string; by: -1 | 1 }) => {
      const deal = deals.find((d) => d.id === id);
      if (!deal) return;
      await Promise.all(
        reindexed(byStage(deal.stage), id, by).map((row) =>
          api(`/api/deals/${row.id}/move`, {
            method: "PATCH",
            body: JSON.stringify({ position: row.position }),
          }),
        ),
      );
    },
    onSuccess: () => qc.invalidateQueries({ queryKey: ["deals"] }),
  });

  if (error) return <ErrorNote error={error} />;

  // By this business's own names for finished, not by ours. See `isDecided`.
  const openTotal = deals
    .filter((d) => !isDecided(settings, d.stage))
    .reduce((sum, d) => sum + d.amountCents, 0);

  return (
    <Page>
      <PageActions>
        <Button
          needs={{ crm: ["create"] }}
          onClick={() => setAdding((v) => !v)}
        >
          {adding ? "Cancel" : "New deal"}
        </Button>
      </PageActions>

      <Toolbar>
        {/* Matches the deal's own name, its company, and anybody attached
            to it — which is how people actually refer to a job. */}
        <Input
          value={state.q}
          onChange={(e) => state.setQ(e.target.value)}
          placeholder="Search deals, companies, contacts"
          aria-label="Search deals"
          className="w-72"
        />

        {settings.dealCategories.length ? (
          <Select
            value={state.filters.category ?? ""}
            aria-label="Filter by category"
            className="w-auto"
            onChange={(e) =>
              state.setFilter({ category: e.target.value || undefined })
            }
          >
            <option value="">Every category</option>
            {settings.dealCategories.map((category) => (
              <option key={category} value={category}>
                {category}
              </option>
            ))}
          </Select>
        ) : null}

        {tags.data?.tags.length ? (
          <Select
            value={state.filters.tagId ?? ""}
            aria-label="Filter by tag"
            className="w-auto"
            onChange={(e) =>
              state.setFilter({ tagId: e.target.value || undefined })
            }
          >
            <option value="">Every tag</option>
            {tags.data.tags.map((tag) => (
              <option key={tag.id} value={tag.id}>
                {tag.name}
              </option>
            ))}
          </Select>
        ) : null}

        {/*
          Whose deals to show. "Mine" is the common case and stays first; the
          rest of the list is everybody the platform says can own a record,
          rather than a list this module keeps for itself.
        */}
        <Select
          value={state.filters.ownerId ?? ""}
          aria-label="Account manager"
          className="w-auto"
          onChange={(e) =>
            state.setFilter({ ownerId: e.target.value || undefined })
          }
        >
          <option value="">Everybody's deals</option>
          {myId ? <option value={myId}>Deals I manage</option> : null}
          {managers
            .filter((manager) => manager.userId !== myId)
            .map((manager) => (
              <option key={manager.userId} value={manager.userId}>
                {managerName(manager)}
              </option>
            ))}
        </Select>

        {/* "Worth at least" — the other half of "my open deals over five
            thousand". Typed in whole currency, sent as integer cents. */}
        <span className="flex items-center gap-1.5 text-sm" style={muted}>
          Worth at least
          <Input
            value={
              state.filters.minAmountCents
                ? String(Number(state.filters.minAmountCents) / 100)
                : ""
            }
            inputMode="numeric"
            aria-label="Minimum amount"
            className="w-24"
            onChange={(e) => {
              const whole = Number(e.target.value);
              state.setFilter({
                minAmountCents:
                  e.target.value.trim() && Number.isFinite(whole)
                    ? String(Math.round(whole * 100))
                    : undefined,
              });
            }}
          />
        </span>

        <SavedViews
          resource="deals"
          state={state}
          defaults={{ sort: "position", order: "asc" }}
        />

        {state.hasFilters || state.q ? (
          <button
            type="button"
            className="text-xs link-muted"
            onClick={() => {
              state.clearFilters();
              state.setQ("");
            }}
          >
            Clear
          </button>
        ) : null}

        <div className="ml-auto flex flex-wrap items-center gap-(--gap-toolbar)">
          {/* The filters travel with it, so the file is the board somebody is
              looking at rather than the whole pipeline. */}
          <a
            href={`/api/deals/export.csv?${listQueryString(state, false)}`}
            className="inline-flex items-center gap-1.5 rounded-md border border-line px-3 py-1.5 text-sm"
          >
            Export
          </a>
        </div>
      </Toolbar>

      <p className="text-sm" style={muted}>
        {formatMoney(openTotal)} in play across {formatCount(deals.length)}{" "}
        {deals.length === 1 ? "deal" : "deals"}
        {data?.truncated
          ? " — the first 1,000 only. Search or filter to see the rest; the totals above count what is shown."
          : ""}
      </p>

      {adding ? (
        <Card>
          <div className="grid gap-(--gap-toolbar) sm:grid-cols-2">
            <Field label="Name">
              <Input value={name} onChange={(e) => setName(e.target.value)} />
            </Field>
            <Field label="Amount" hint="What the job is worth.">
              <Input
                value={amount}
                figure="money"
                onChange={(e) => setAmount(e.target.value)}
              />
            </Field>
          </div>
          <Toolbar className="mt-(--gap-stack)">
            <Button
              needs={{ crm: ["create"] }}
              onClick={() => create.mutate()}
              disabled={
                !name.trim() ||
                create.isPending ||
                problem(amount) !== undefined
              }
            >
              {create.isPending ? "Saving…" : "Save"}
            </Button>
          </Toolbar>
          {create.error ? <ErrorNote error={create.error} /> : null}
        </Card>
      ) : null}

      {move.error ? <ErrorNote error={move.error} /> : null}
      {reorder.error ? <ErrorNote error={reorder.error} /> : null}

      {isLoading ? <Loading /> : null}

      {/* Scrolls sideways rather than squeezing five columns onto a phone. */}
      {/*
        Reachable by keyboard, because it scrolls.
        A board wider than the window is content somebody using arrow keys
        cannot reach at all unless the container can take focus — the columns
        past the fold might as well not exist for them.
      */}
      {deals.length === 0 && !isLoading ? (
        <p className="text-sm" style={muted}>
          {state.hasFilters || state.q
            ? "No deal matches that. Clear the search, or the filters beside it, to see the board again."
            : `Nothing on the board yet. A deal is a job you are hoping to win — the first one you add starts in ${stages[0]?.label ?? "the first stage"}, and you move it along as it goes.`}
        </p>
      ) : null}

      <section
        className="flex gap-(--gap-toolbar) overflow-x-auto pb-2"
        // biome-ignore lint/a11y/noNoninteractiveTabindex: WCAG 2.1.1 requires a scrollable region to be keyboard-operable and tabindex=0 on the scroll container is the documented remedy; the rule does not model scrolling containers
        tabIndex={0}
        aria-label="Deal stages"
      >
        {stages.map((s) => (
          <Column
            key={s.id}
            stages={stages}
            stage={s.id}
            label={s.label}
            deals={byStage(s.id)}
            columns={data?.computedColumns}
            onMove={(id, stage) => move.mutate({ id, stage })}
            onReorder={(id, by) => reorder.mutate({ id, by })}
            quiet={deals.length === 0}
          />
        ))}
      </section>
    </Page>
  );
}
