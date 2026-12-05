import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useRef, useState } from "react";
import { announce } from "../lib/announce";
import { api, type Contact, type Tag } from "../lib/api";
import { useSession } from "../lib/auth";
import { Avatar } from "../lib/avatar";
import {
  type CrmSettings,
  managerName,
  StatusDot,
  useCrmManagers,
  useCrmSettings,
} from "../lib/crm-settings";
import { Icon } from "../lib/icons";
import {
  ComputedCells,
  type ComputedColumn,
  FilterGroup,
  FilterPanel,
  FilterToggle,
  listQueryString,
  Pagination,
  SortMenu,
  useLastSeenRanges,
  useListQuery,
  useListState,
} from "../lib/list-ui";
import { useNavigation } from "../lib/navigation";
import {
  GroupMenu,
  groupedSections,
  type ListGroup,
  SavedViews,
} from "../lib/saved-views";
import {
  Button,
  daysFromToday,
  Empty,
  ErrorNote,
  Loading,
  muted,
  Page,
  PageActions,
  Select,
  Toolbar,
  textOn,
} from "../lib/ui";
import { ContactForm } from "./contact-form";
import { ContactDuplicates } from "./contacts-duplicates";
import { ContactsImport } from "./contacts-import";

/**
 * Everybody the business deals with.
 *
 * Laid out the way the reference lays it out, because that layout is right: a
 * rail of filters on the left that narrows without leaving the screen, and a
 * table on the right that says who somebody is at a glance. The filters run
 * on the server — a business with two thousand contacts cannot filter a list
 * the browser has not finished downloading.
 */
export function Contacts() {
  const qc = useQueryClient();
  const { open, takeIntent } = useNavigation();
  // Opened with the form already up when somebody hit "+" on the CRM
  // dashboard, which is where the reference sends that button too.
  const [adding, setAdding] = useState(() => takeIntent() === "new");
  const [importing, setImporting] = useState(false);

  /**
   * Which rows are ticked, for the actions that work on several at once.
   *
   * Tagging forty contacts one at a time is the job a CRM is supposed to
   * remove, so the reference puts tag, export and delete behind a selection and this
   * does the same.
   */
  const [selected, setSelected] = useState<string[]>([]);
  const toggleSelected = (id: string, on: boolean) =>
    setSelected((current) =>
      on ? [...current, id] : current.filter((x) => x !== id),
    );

  const state = useListState({ sort: "lastSeenAt", order: "desc" });
  const settings = useCrmSettings();
  const managers = useCrmManagers();
  const ranges = useLastSeenRanges();
  const { rows, total, paginated, isLoading, error, response } =
    useListQuery<Contact>("contacts", state);
  const [findingDuplicates, setFindingDuplicates] = useState(false);

  // No error branch on purpose: this only draws a filter group and an "add
  // tag" box, both of which simply go missing. Nothing here says anything
  // about the contacts themselves, and the list already has its own note.
  const tags = useQuery({
    queryKey: ["tags"],
    queryFn: () =>
      api<{ tags: { id: string; name: string; color: string }[] }>("/api/tags"),
  });

  // Who is signed in, for the "contacts I manage" filter. Better Auth's own
  // hook, not /api/_meta — that endpoint describes the instance and its
  // modules, and has never carried a user.
  const session = useSession();
  const myId = session.data?.user?.id;

  /**
   * A selection only means anything against the rows it was made on.
   *
   * Filtering or paging with rows still ticked would leave a "delete 12
   * contacts" button aimed at records nobody can see — so the query the list
   * is showing is part of what the selection belongs to.
   */
  const listKey = `${state.q}|${JSON.stringify(state.filters)}|${state.page}`;
  const shownKey = useRef(listKey);
  if (shownKey.current !== listKey) {
    shownKey.current = listKey;
    if (selected.length) setSelected([]);
  }

  if (error) return <ErrorNote error={error} />;

  return (
    <Page>
      <PageActions>
        {/*
          The button that opens the form, gated the same as the form's own
          Save. A read-only person was offered New contact, given the whole
          form, and refused at the end of it — which is the product's own rule
          about a control you cannot use, broken at the entrance to it.
        */}
        <Button needs={{ crm: ["create"] }} onClick={() => setAdding(true)}>
          <span className="flex items-center gap-1.5">
            <Icon name="plus" size={15} />
            New contact
          </span>
        </Button>
      </PageActions>

      {/* Stacked on a phone, side by side above it: a filter rail beside a
          list needs both to be wide enough to read, and 390px is not two
          columns. `sm:` is the same breakpoint the rest of the kit uses. */}
      <div className="flex flex-col gap-(--gap-stack) sm:flex-row">
        <FilterPanel state={state} placeholder="Search contacts">
          <FilterGroup label="Last seen" icon="clock">
            {ranges.map((range) => (
              <FilterToggle
                key={range.label}
                label={range.label}
                active={state.isFilterActive(range.values)}
                onClick={() => {
                  // The five ranges are alternatives, not a set: picking "today"
                  // while "before last month" is on asks for contacts seen in
                  // both, which is nothing at all.
                  state.setFilter({
                    lastSeenAfter: undefined,
                    lastSeenBefore: undefined,
                  });
                  if (!state.isFilterActive(range.values)) {
                    state.setFilter(range.values);
                  }
                }}
              />
            ))}
          </FilterGroup>

          <FilterGroup label="Status" icon="trending-up">
            {settings.contactStatuses.map((status) => (
              <FilterToggle
                key={status.id}
                label={
                  <span className="flex items-center gap-1.5">
                    <StatusDot color={status.color} />
                    {status.label}
                  </span>
                }
                active={state.isFilterActive({ status: status.id })}
                onClick={() => state.toggleFilter({ status: status.id })}
              />
            ))}
          </FilterGroup>

          {tags.data?.tags.length ? (
            <FilterGroup label="Tags" icon="tag">
              {tags.data.tags.map((tag) => (
                <FilterToggle
                  key={tag.id}
                  label={
                    <span
                      className="rounded px-1.5 py-0.5 text-xs"
                      style={{
                        background: tag.color,
                        color: textOn(tag.color),
                      }}
                    >
                      {tag.name}
                    </span>
                  }
                  active={state.isFilterActive({ tagId: tag.id })}
                  onClick={() => state.toggleFilter({ tagId: tag.id })}
                />
              ))}
            </FilterGroup>
          ) : null}

          <FilterGroup label="Tasks" icon="check-square">
            <FilterToggle
              label="With pending tasks"
              active={state.isFilterActive({ withPendingTasks: "1" })}
              onClick={() => state.toggleFilter({ withPendingTasks: "1" })}
            />
          </FilterGroup>

          <FilterGroup label="Account manager" icon="users">
            {/*
              Everybody who can own a contact, not only "me".
            
              The list comes from the platform's roles rather than a table this
              module keeps, so it is right the moment somebody is given the
              Sales role in Users — and right again when they leave.
            */}
            <FilterToggle
              label="Contacts I manage"
              active={!!myId && state.isFilterActive({ ownerId: myId })}
              onClick={() => myId && state.toggleFilter({ ownerId: myId })}
            />
            {managers
              .filter((manager) => manager.userId !== myId)
              .map((manager) => (
                <FilterToggle
                  key={manager.userId}
                  label={managerName(manager)}
                  active={state.isFilterActive({ ownerId: manager.userId })}
                  onClick={() =>
                    state.toggleFilter({ ownerId: manager.userId })
                  }
                />
              ))}
          </FilterGroup>

          <FilterGroup label="Newsletter" icon="clipboard">
            <FilterToggle
              label="Subscribed"
              active={state.isFilterActive({ hasNewsletter: "1" })}
              onClick={() => state.toggleFilter({ hasNewsletter: "1" })}
            />
          </FilterGroup>
        </FilterPanel>

        <div className="min-w-0 flex-1 flex flex-col gap-(--gap-stack)">
          <Toolbar>
            <SortMenu
              state={state}
              fields={[
                { field: "lastSeenAt", label: "Last seen", order: "desc" },
                { field: "firstSeenAt", label: "First seen", order: "desc" },
                { field: "firstName", label: "First name", order: "asc" },
                { field: "lastName", label: "Last name", order: "asc" },
                { field: "createdAt", label: "Date added", order: "desc" },
              ]}
            />
            <GroupMenu
              state={state}
              fields={[
                { field: "status", label: "Status" },
                { field: "kind", label: "Kind" },
              ]}
            />
            <SavedViews
              resource="contacts"
              state={state}
              defaults={{ sort: "lastSeenAt", order: "desc" }}
            />

            <div className="ml-auto flex flex-wrap items-center gap-(--gap-toolbar)">
              {/*
                Both gated, because both write. Finding duplicates ends in
                merging two people into one and importing creates rows by the
                hundred, and a role holding `crm:["read"]` was offered both —
                then refused at the end, which is the rule this screen's own
                New contact already follows a few lines up. Export is a read
                and stays.
              */}
              <Button
                variant="secondary"
                needs={{ crm: ["update"] }}
                onClick={() => setFindingDuplicates((v) => !v)}
              >
                Duplicates
              </Button>
              <Button
                variant="secondary"
                needs={{ crm: ["create"] }}
                onClick={() => setImporting((v) => !v)}
              >
                Import
              </Button>
              {/* A plain link, not a fetch: the browser downloads it with the
                  filename the server sends, and the session cookie goes along.

                  `listQueryString`, not the filters alone. This built the URL
                  from `state.filters` and dropped whatever was typed in the
                  search box, so a business that searched for one name and
                  pressed Export got the whole book — the published page says
                  the file honours whatever filters are on screen, and the
                  search term is the one people use most. Deals always got this
                  right. Found 2026-09-28. */}
              <a
                href={`/api/contacts/export.csv?${listQueryString(state, false)}`}
                className="inline-flex items-center gap-1.5 rounded-md border border-line px-3 py-1.5 text-sm"
              >
                Export
              </a>
            </div>
          </Toolbar>

          {importing ? (
            <ContactsImport onDone={() => setImporting(false)} />
          ) : null}

          {findingDuplicates ? (
            <ContactDuplicates
              onChanged={() => qc.invalidateQueries({ queryKey: ["contacts"] })}
            />
          ) : null}

          {adding ? (
            <ContactForm
              settings={settings}
              onDone={(created) => {
                setAdding(false);
                qc.invalidateQueries({ queryKey: ["contacts"] });
                if (created) {
                  open({
                    moduleId: "contacts",
                    recordId: created.id,
                    title: created.name,
                  });
                }
              }}
            />
          ) : null}

          {selected.length ? (
            <BulkActions
              selected={selected}
              tags={tags.data?.tags ?? []}
              onDone={() => {
                setSelected([]);
                qc.invalidateQueries({ queryKey: ["contacts"] });
              }}
              onClear={() => setSelected([])}
            />
          ) : null}

          {isLoading ? (
            <Loading />
          ) : rows.length === 0 ? (
            <Empty
              title={
                state.q || state.hasFilters ? "No matches" : "No contacts yet"
              }
            >
              {state.q || state.hasFilters
                ? "Try a different search, or clear the filters."
                : "People who fill in your forms or book with you land here automatically."}
            </Empty>
          ) : (
            <>
              {/*
                A list of rows, not a table of columns.
              
                The reference lays a contact out as one line — who they are, then what
                little there is worth knowing at a glance — rather than as six
                columns of which four are usually "—". A table of email, phone,
                company and status spends most of its width on dashes; this
                spends it on the name and the tags.
              */}
              {groupedSections(
                rows,
                response?.groups as ListGroup[] | undefined,
                state.filters.groupBy,
              ).map((section) => (
                <div key={String(section.group?.value ?? "everyone")}>
                  {section.group ? (
                    /* The count is the whole filtered set, not this page:
                       "Hot — 41" above the three of them the page holds. */
                    <p
                      className="mb-(--gap-tight) flex items-baseline gap-(--gap-toolbar) text-xs uppercase tracking-wide"
                      style={muted}
                    >
                      <span className="font-medium">
                        {state.filters.groupBy === "status"
                          ? (settings.contactStatuses.find(
                              (s) => s.id === section.group?.value,
                            )?.label ?? String(section.group.value ?? "—"))
                          : String(section.group.value ?? "—")}
                      </span>
                      <span>{section.group.count}</span>
                    </p>
                  ) : null}
                  <div
                    className="overflow-hidden rounded border border-line"
                    style={{ background: "var(--surface-raised)" }}
                  >
                    {section.rows.map((c, i) => (
                      <div
                        key={c.id}
                        // `flex-wrap`, so the activity and the status drop to
                        // their own line on a phone rather than squeezing the
                        // name into eighty pixels. At 322px the checkbox, the
                        // avatar and the metadata took everything and "Marion
                        // Cole" came out on two lines.
                        className={`flex flex-wrap items-center gap-(--gap-toolbar) px-3 py-2 ${
                          i > 0 ? "border-line border-t" : ""
                        }`}
                      >
                        <input
                          type="checkbox"
                          aria-label={`Select ${c.name}`}
                          checked={selected.includes(c.id)}
                          onChange={(e) =>
                            toggleSelected(c.id, e.target.checked)
                          }
                        />
                        <Avatar
                          // Only ask for a picture when the record says it has one:
                          // a page of 25 contacts otherwise fires 25 requests that
                          // all come back 404.
                          src={
                            c.avatarPath
                              ? `/api/crm/contacts/${c.id}/image`
                              : null
                          }
                          name={c.name}
                          size={36}
                        />
                        <button
                          type="button"
                          className="min-w-0 flex-1 text-left"
                          onClick={() =>
                            open({
                              moduleId: "contacts",
                              recordId: c.id,
                              title: c.name,
                            })
                          }
                        >
                          <span className="link block font-medium">
                            {c.name}
                          </span>
                          <span
                            className="flex flex-wrap items-center gap-x-1.5 gap-y-1 text-xs"
                            style={muted}
                          >
                            {describe(c, c.companyName ?? undefined)}
                            <ComputedCells
                              columns={
                                response?.computedColumns as
                                  | ComputedColumn[]
                                  | undefined
                              }
                              row={c}
                            />
                            {c.tags?.map((tag) => (
                              <span
                                key={tag.id}
                                className="rounded px-1.5 py-0.5"
                                style={{
                                  background: tag.color,
                                  color: textOn(tag.color),
                                }}
                              >
                                {tag.name}
                              </span>
                            ))}
                          </span>
                        </button>
                        <span
                          className="flex w-full shrink-0 items-center gap-(--gap-toolbar) text-xs sm:w-auto"
                          style={muted}
                        >
                          Last activity {sinceLabel(c.lastSeenAt)}
                          <StatusLabel status={c.status} settings={settings} />
                        </span>
                      </div>
                    ))}
                  </div>
                </div>
              ))}

              {/* Pages appear once there are more contacts than fit comfortably,
                  which is what "after 25+" means in practice. */}
              {paginated ? <Pagination state={state} total={total} /> : null}
            </>
          )}
        </div>
      </div>
    </Page>
  );
}

/**
 * The line under a contact's name: what they do, where, and what is owed.
 *
 * "Operations at Kestrel Media · 2 tasks". Assembled rather than laid out in
 * columns because most contacts have only some of it, and a column per part
 * means a row of dashes for everybody who is missing two.
 */
function describe(contact: Contact, company: string | undefined): string {
  const role = [contact.title, company].filter(Boolean).join(" at ");
  const tasks = contact.openTasks
    ? `${contact.openTasks} task${contact.openTasks === 1 ? "" : "s"}`
    : "";
  return [role, tasks].filter(Boolean).join(" · ");
}

/** The status as its colour and its label, not as a raw id. */
export function StatusLabel({
  status,
  settings,
}: {
  status: string;
  settings: CrmSettings;
}) {
  const found = settings.contactStatuses.find((s) => s.id === status);
  if (!found) return <span style={muted}>—</span>;
  return (
    <span className="flex items-center gap-1.5 text-sm">
      <StatusDot color={found.color} />
      {found.label}
    </span>
  );
}

/**
 * "3 days ago" — an exact timestamp is not what anybody is asking.
 *
 * Counted in the business's days, so "today" and "yesterday" agree with the
 * "Today" filter above the list rather than meaning "within 24 hours".
 */
export function sinceLabel(value: string | null): string {
  if (!value) return "—";
  const days = -daysFromToday(value);
  if (days <= 0) return "today";
  if (days === 1) return "yesterday";
  if (days < 30) return `${days} days ago`;
  const months = Math.floor(days / 30);
  return months === 1 ? "a month ago" : `${months} months ago`;
}

/**
 * What you can do to several contacts at once.
 *
 * Tag, export and delete, which is the reference's set. Deleting is behind a second
 * click because it is the only one of the three that cannot be undone, and a
 * selection of forty is exactly when a misclick is expensive.
 */
function BulkActions({
  selected,
  tags,
  onDone,
  onClear,
}: {
  selected: string[];
  tags: Tag[];
  onDone: () => void;
  onClear: () => void;
}) {
  const [confirming, setConfirming] = useState(false);

  const applyTag = useMutation({
    mutationFn: async (tagId: string) => {
      const count = selected.length;
      // One call per contact, deliberately: the tag endpoint is per-record,
      // and a bulk write path would be a second way to do the same thing with
      // its own scoping rules to get wrong.
      let done = 0;
      for (const id of selected) {
        try {
          await api(`/api/contacts/${id}/tags`, {
            method: "POST",
            body: JSON.stringify({ tagId }),
          });
          done += 1;
        } catch (err) {
          // A plain Error is drawn as "Something went wrong", which hid the
          // count; ErrorNote prints what is on `serverMessage`. Never `message`:
          // on a bare 500 that is the request's log line.
          const said = `${done} of ${count} tagged, then: ${(err as { serverMessage?: string }).serverMessage ?? "the next one failed"}`;
          throw Object.assign(new Error(said), { serverMessage: said });
        }
      }
      return count;
    },
    /*
     * Said out loud, because nothing else here is.
     *
     * The tag appears on rows that are about to be replaced by a refresh
     * and the selection bar goes — so to somebody working by ear, tagging
     * forty contacts and pressing a dead control are the same event.
     */
    onSuccess: (count) => {
      announce(`${count} contact${count === 1 ? "" : "s"} tagged`);
      onDone();
    },
  });

  const remove = useMutation({
    mutationFn: async () => {
      const refused: string[] = [];
      let gone = 0;
      for (const id of selected) {
        try {
          await api(`/api/contacts/${id}`, { method: "DELETE" });
          gone += 1;
        } catch (err) {
          // A customer with invoices cannot be deleted, and the server says
          // so per contact. Carrying on and reporting at the end beats
          // stopping halfway through a selection of forty.
          refused.push(
            (err as { serverMessage?: string }).serverMessage ??
              // Not `message`: on a bare 500 that is the request's log line.
              "One could not be deleted.",
          );
        }
      }
      /*
       * Both halves of what happened, because a selection of forty is
       * usually neither.
       *
       * This threw the first refusal and nothing else: thirty-five contacts
       * were deleted, five were kept, and the screen reported one sentence
       * about one of the five. Somebody reading it has no way to know the
       * other thirty-five are gone — so the safe assumption is that nothing
       * worked, and the safe action is to try again on a list that is no
       * longer the one they selected.
       */
      if (refused.length) {
        const [first] = refused;
        const also =
          refused.length > 1
            ? ` ${refused.length - 1} more could not be deleted either.`
            : "";
        // On `serverMessage`, or ErrorNote draws "Something went wrong" and
        // the count this sentence exists to give is never seen.
        const said = `${gone === 0 ? "Nothing was deleted." : `${gone} deleted.`} ${first}${also}`;
        throw Object.assign(new Error(said), { serverMessage: said });
      }
      return gone;
    },
    onSuccess: (count) => {
      announce(`${count} contact${count === 1 ? "" : "s"} deleted`);
      onDone();
    },
  });

  return (
    <div
      className="flex flex-wrap items-center gap-(--gap-toolbar) rounded border border-line px-3 py-2"
      style={{ background: "var(--surface-raised)" }}
    >
      <span className="text-sm font-medium">{selected.length} selected</span>

      {tags.length ? (
        <span className="flex items-center gap-1.5 text-sm" style={muted}>
          Add tag
          <Select
            value=""
            aria-label="Add a tag to the selected contacts"
            className="w-auto"
            needs={{ crm: ["update"] }}
            disabled={applyTag.isPending}
            onChange={(e) => e.target.value && applyTag.mutate(e.target.value)}
          >
            <option value="">Choose…</option>
            {tags.map((tag) => (
              <option key={tag.id} value={tag.id}>
                {tag.name}
              </option>
            ))}
          </Select>
        </span>
      ) : null}

      <div className="ml-auto flex flex-wrap items-center gap-(--gap-toolbar)">
        <Button variant="secondary" onClick={onClear}>
          Clear
        </Button>
        {confirming ? (
          <Button
            variant="danger"
            needs={{ crm: ["delete"] }}
            onClick={() => remove.mutate()}
            disabled={remove.isPending}
          >
            {remove.isPending
              ? "Deleting…"
              : `Really delete ${selected.length}`}
          </Button>
        ) : (
          <Button variant="secondary" onClick={() => setConfirming(true)}>
            Delete
          </Button>
        )}
      </div>

      {applyTag.error ? <ErrorNote error={applyTag.error} /> : null}
      {remove.error ? <ErrorNote error={remove.error} /> : null}
    </div>
  );
}
