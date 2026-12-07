import "./index.css";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import type { ReactNode } from "react";
import { useState } from "react";
import { api, listUi, may, registerScreen, ui } from "./runtime";

const {
  Button,
  Card,
  ConfirmButton,
  CountrySelect,
  Empty,
  ErrorNote,
  Field,
  Input,
  Loading,
  MenuItem,
  Page,
  REFUSED,
  Row,
  SectionHeading,
  Select,
  StatFigure,
  StatusBadge,
  Table,
  Textarea,
  Toolbar,
  Writable,
  formatDate,
  formatMoney,
  muted,
} = ui;
const { useListState, Pagination, SortMenu, useColumns, ColumnsMenu } = listUi;

/**
 * Links, from the business's side.
 *
 * Three screens, because there are three jobs: writing links, reading what
 * happened, and the settings that only get touched at setup. A single screen
 * with all of it would put a domain-verification form beside the thing
 * somebody opens twenty times a day.
 */

interface Link {
  id: string;
  domainId: string | null;
  key: string;
  url: string;
  folderId: string | null;
  comment: string | null;
  archivedAt: string | null;
  expiresAt: string | null;
  expiredUrl: string | null;
  indexable: boolean;
  hasPassword: boolean;
  cloak: boolean;
  iosUrl: string | null;
  androidUrl: string | null;
  geo: Record<string, string> | null;
  utmSource: string | null;
  utmMedium: string | null;
  utmCampaign: string | null;
  utmTerm: string | null;
  utmContent: string | null;
  externalId: string | null;
  previewTitle: string | null;
  previewDescription: string | null;
  previewImageUrl: string | null;
  testVariants: { url: string; percent: number }[] | null;
  testStartedAt: string | null;
  testEndsAt: string | null;
  trackConversion: boolean;
  createdAt: string;
  clicks: number;
  people: number;
  tagIds: string[];
}

interface Domain {
  id: string;
  host: string;
  verifyToken: string;
  verifiedAt: string | null;
  rootUrl: string | null;
  notFoundUrl: string | null;
}

/**
 * A label across folders, which until 2026-09-28 could only be made.
 *
 * The manager below created one, coloured it and deleted it. Nothing put one
 * on a link, nothing showed one on a row, and nothing filtered by one — so
 * the whole of the feature a customer could reach was a list of words with
 * no use. `tagIds` on the link routes, the ownership check behind it and the
 * `link_tags` table were all finished and waiting.
 */
interface Tag {
  id: string;
  name: string;
  color: string;
}

interface Folder {
  id: string;
  name: string;
}

/**
 * A tag as it reads everywhere: its colour, its word, and nothing else.
 *
 * The colour was settable from the day the manager was written and drawn
 * nowhere, which made it a picker with no effect. A dot rather than a filled
 * pill: a business picks its own colours and some of them are unreadable
 * behind text, and the point of the colour is to be findable down a long
 * list rather than to be a background.
 */
function TagChip({ tag, children }: { tag: Tag; children?: ReactNode }) {
  return (
    <span className="flex items-center gap-(--gap-tight) rounded border border-line px-2 py-1 text-xs">
      <span
        aria-hidden="true"
        className="inline-block size-2 shrink-0 rounded-full"
        style={{ background: tag.color }}
      />
      {tag.name}
      {children}
    </span>
  );
}

/** The business's tags — the manager, the filter, the chips and the form. */
/**
 * Issuing the tracking key and adding a webhook hand out a credential or send
 * clicks elsewhere, which the server gates on settings as well.
 */
const CONNECTS = { links: ["update"], settings: ["update"] };

const useTags = () =>
  useQuery({
    queryKey: ["links-tags"],
    queryFn: () => api<{ tags: Tag[] }>("/api/links/tags"),
  });

/**
 * The folders and tags a link can be filed under.
 *
 * Both were half-built: the links screen offered a folder as a *filter* and
 * there was no way to make one, rename one or get rid of one, and tags had no
 * screen at all. The routes for all of it existed and were reachable from
 * nothing — the sweep only caught the two deletes, because a screen fetching
 * `/api/links/${id}` wildcard-matches every two-segment route beneath it, and
 * only the method told them apart.
 *
 * Deleting either is deliberately gentle: a folder's links are not deleted
 * with it, and a tag comes off the links carrying it. Neither loses a link,
 * which is the only thing here somebody would mind losing.
 */
function FoldersAndTags({
  folders,
  onChanged,
}: {
  // Handed down rather than fetched: folders have a POST and a DELETE and no
  // GET of their own — the list rides along with `/api/links`, which the
  // screen above has already asked for. Fetching a route that does not exist
  // is what the reverse sweep caught this doing, an hour after it was written.
  folders: Folder[];
  onChanged: () => void;
}) {
  const qc = useQueryClient();
  const [folder, setFolder] = useState("");
  const [tag, setTag] = useState("");

  const tags = useTags();

  const settle = () => {
    qc.invalidateQueries({ queryKey: ["links-tags"] });
    onChanged();
  };

  const addFolder = useMutation({
    mutationFn: () =>
      api("/api/links/folders", {
        method: "POST",
        body: JSON.stringify({ name: folder }),
      }),
    onSuccess: () => {
      setFolder("");
      settle();
    },
  });
  const dropFolder = useMutation({
    mutationFn: (id: string) =>
      api(`/api/links/folders/${id}`, { method: "DELETE" }),
    onSuccess: settle,
  });
  /**
   * A tag's colour, which the route has always accepted and nothing ever sent —
   * so every tag a business made came out the same grey, and a set of coloured
   * tags is the only thing that makes a long list scannable.
   */
  const [tagColour, setTagColour] = useState("#94a3b8");

  const addTag = useMutation({
    mutationFn: () =>
      api("/api/links/tags", {
        method: "POST",
        body: JSON.stringify({ name: tag, color: tagColour }),
      }),
    onSuccess: () => {
      setTag("");
      setTagColour("#94a3b8");
      settle();
    },
  });
  const dropTag = useMutation({
    mutationFn: (id: string) =>
      api(`/api/links/tags/${id}`, { method: "DELETE" }),
    onSuccess: settle,
  });

  return (
    <Card className="flex flex-col gap-(--gap-stack)">
      <div>
        <SectionHeading level={3}>Folders</SectionHeading>
        <p className="mb-2 text-xs" style={muted}>
          Somewhere to put a campaign's links. Deleting one leaves its links
          where they are, filed under nothing.
        </p>
        <div className="flex flex-wrap items-center gap-(--gap-toolbar)">
          {folders.map((f) => (
            <span
              key={f.id}
              className="flex items-center gap-(--gap-tight) rounded border border-line px-2 py-1 text-xs"
            >
              {f.name}
              {/* Not asked: the links inside it stay, as the line above
                  says — a folder is a way of looking, not a container. */}
              <MenuItem
                className="link-danger w-auto p-0"
                needs={{ links: ["delete"] }}
                aria-label={`Delete the ${f.name} folder`}
                onClick={() => dropFolder.mutate(f.id)}
              >
                ×
              </MenuItem>
            </span>
          ))}
        </div>
        <Toolbar className="mt-2">
          <Field label="New folder">
            {/* Typeable for a reader; it only feeds "Add", on
                `links:["create"]`. Likewise the tag's name and color. */}
            <Input
              needs={{ links: ["create"] }}
              value={folder}
              onChange={(e) => setFolder(e.currentTarget.value)}
            />
          </Field>
          <Button
            needs={{ links: ["create"] }}
            disabled={!folder.trim() || addFolder.isPending}
            onClick={() => addFolder.mutate()}
          >
            Add
          </Button>
        </Toolbar>
      </div>

      <div>
        <SectionHeading level={3}>Tags</SectionHeading>
        <p className="mb-2 text-xs" style={muted}>
          What a link is for, across folders. Deleting one takes it off the
          links carrying it and leaves the links alone.
        </p>
        <div className="flex flex-wrap items-center gap-(--gap-toolbar)">
          {(tags.data?.tags ?? []).map((t) => (
            <TagChip key={t.id} tag={t}>
              {/* Not asked: a tag is a word, and it comes off the links
                  rather than taking them with it. */}
              <MenuItem
                className="link-danger w-auto p-0"
                needs={{ links: ["delete"] }}
                aria-label={`Delete the ${t.name} tag`}
                onClick={() => dropTag.mutate(t.id)}
              >
                ×
              </MenuItem>
            </TagChip>
          ))}
        </div>
        <Toolbar className="mt-2">
          <Field label="New tag">
            <Input
              needs={{ links: ["create"] }}
              value={tag}
              onChange={(e) => setTag(e.currentTarget.value)}
            />
          </Field>
          <Field label="Color">
            <Input
              needs={{ links: ["create"] }}
              type="color"
              value={tagColour}
              className="w-12 p-0.5"
              onChange={(e) => setTagColour(e.currentTarget.value)}
            />
          </Field>
          <Button
            needs={{ links: ["create"] }}
            disabled={!tag.trim() || addTag.isPending}
            onClick={() => addTag.mutate()}
          >
            Add
          </Button>
        </Toolbar>
      </div>

      {addFolder.error ? <ErrorNote error={addFolder.error} /> : null}
      {dropFolder.error ? <ErrorNote error={dropFolder.error} /> : null}
      {addTag.error ? <ErrorNote error={addTag.error} /> : null}
      {dropTag.error ? <ErrorNote error={dropTag.error} /> : null}
    </Card>
  );
}

/** Where a link actually lives, which is what somebody copies. */
function addressOf(link: Link, domains: Domain[]): string {
  const domain = domains.find((d) => d.id === link.domainId);
  if (domain) return `https://${domain.host}/${link.key}`;
  return `${window.location.origin}/l/${link.key}`;
}

function Links() {
  const qc = useQueryClient();
  const [editing, setEditing] = useState<Link | "new" | null>(null);
  const [copied, setCopied] = useState<string | null>(null);
  /** The link whose QR code is open, for the campaigns that go on paper. */
  const [qrFor, setQrFor] = useState<Link | null>(null);

  /**
   * The shared list machinery: search, the folder filter, and — the way back
   * from being archived — `archived=yes`, all riding in one state whose
   * every change goes back to page one. Deleting a clicked link archives it
   * instead, and this filter is the door back.
   *
   * The endpoint answers domains and folders beside the rows, so they are
   * read off `response` rather than fetched again.
   */
  const state = useListState({ sort: "createdAt", order: "desc" });
  /*
   * Where it goes is the column to lose first: a long destination truncated to a
   * column's width tells somebody almost nothing, and the link itself is what
   * anybody is scanning for. People and clicks answer different questions and a
   * business watching one has no use for the other.
   */
  const columns = useColumns("links", [
    { field: "link", label: "Link", fixed: true },
    { field: "destination", label: "Goes to" },
    { field: "clicks", label: "Clicks" },
    { field: "people", label: "People" },
  ]);
  const showArchived = state.isFilterActive({ archived: "yes" });
  const { rows, total, paginated, isLoading, error, response } =
    listUi.useListQuery<Link>("links", state);

  const tags = useTags();
  const byTag = new Map((tags.data?.tags ?? []).map((tag) => [tag.id, tag]));

  const refresh = () => qc.invalidateQueries({ queryKey: ["links"] });

  const unarchive = useMutation({
    mutationFn: (id: string) =>
      api(`/api/links/${id}`, {
        method: "PUT",
        body: JSON.stringify({ archived: false }),
      }),
    onSuccess: refresh,
  });

  // Filing is a setup job, not a daily one, so it opens rather than sitting
  // above the list somebody came here to read.
  const [filing, setFiling] = useState(false);

  const remove = useMutation({
    mutationFn: (id: string) => api(`/api/links/${id}`, { method: "DELETE" }),
    onSuccess: refresh,
  });

  if (isLoading) return <Loading />;
  if (error) return <ErrorNote error={error} />;

  const links = rows;
  const domains = (response?.domains as Domain[] | undefined) ?? [];
  const folders = (response?.folders as Folder[] | undefined) ?? [];

  return (
    <Page>
      <Toolbar className="justify-between">
        <Toolbar>
          <Field label="Find">
            <Input
              value={state.q}
              placeholder="a name or a destination"
              onChange={(e) => state.setQ(e.target.value)}
            />
          </Field>
          {folders.length > 0 ? (
            <Field label="Folder">
              <Select
                value={state.filters.folderId ?? ""}
                onChange={(e) =>
                  state.setFilter({ folderId: e.target.value || undefined })
                }
              >
                <option value="">all of them</option>
                {folders.map((folder) => (
                  <option key={folder.id} value={folder.id}>
                    {folder.name}
                  </option>
                ))}
              </Select>
            </Field>
          ) : null}
          {/*
            Beside the folder filter and not instead of it: a folder is where
            a link lives and a tag crosses folders, so "the spring push" and
            "the website's links" are two different questions. The server
            narrows on it, because a filter applied to a page of rows pages
            the wrong set.
          */}
          {(tags.data?.tags ?? []).length > 0 ? (
            <Field label="Tag">
              <Select
                value={state.filters.tagId ?? ""}
                onChange={(e) =>
                  state.setFilter({ tagId: e.target.value || undefined })
                }
              >
                <option value="">all of them</option>
                {(tags.data?.tags ?? []).map((tag) => (
                  <option key={tag.id} value={tag.id}>
                    {tag.name}
                  </option>
                ))}
              </Select>
            </Field>
          ) : null}
          <SortMenu
            state={state}
            fields={[
              { field: "createdAt", label: "Newest", order: "desc" },
              { field: "key", label: "Name", order: "asc" },
            ]}
          />
          <ColumnsMenu state={columns} />
        </Toolbar>
        {/*
          The three buttons in one group, so `justify-between` above has two
          children rather than four. It had four, which spread them evenly
          across the row and left "New link" floating in the middle with white
          space either side — a primary action that reads as unrelated to
          anything beside it.
        */}
        <Toolbar>
          {/* Opened the new-link form for a reader; a link posts on
              `links:["create"]`. "Folders and tags" stays live: it lists
              them, and its adding boxes carry their own `needs`. */}
          <Button
            needs={{ links: ["create"] }}
            onClick={() => setEditing("new")}
          >
            New link
          </Button>
          <Button variant="secondary" onClick={() => setFiling((was) => !was)}>
            {filing ? "Done" : "Folders and tags"}
          </Button>
          <Button
            variant="secondary"
            onClick={() => state.toggleFilter({ archived: "yes" })}
          >
            {showArchived ? "Show current" : "Show archived"}
          </Button>
        </Toolbar>
      </Toolbar>

      {filing ? <FoldersAndTags folders={folders} onChanged={refresh} /> : null}

      {editing ? (
        /*
          Keyed by the link, so choosing "edit" on a second row while the
          form is open rebuilds it. Without that, React keeps the mounted
          component and every `useState` initialiser holds the first link's
          values — while the save posts to the second link's id, writing one
          link's destination, tags and targeting over another's.
        */
        <LinkForm
          key={editing === "new" ? "new" : editing.id}
          link={editing === "new" ? null : editing}
          domains={domains}
          folders={folders}
          tags={tags.data?.tags ?? []}
          onDone={() => {
            setEditing(null);
            refresh();
          }}
        />
      ) : null}

      {links.length === 0 ? (
        <Empty
          title={
            state.q || state.hasFilters ? "Nothing matches" : "No links yet"
          }
        >
          {state.q || state.hasFilters
            ? "Try a different search, another folder, or the archive."
            : "A short link is worth having because it is short and because it carries your own name. Point a domain at this instance on the settings screen, and these become yours rather than ours."}
        </Empty>
      ) : (
        <Table
          headers={[
            "Link",
            ...(columns.shown("destination") ? ["Goes to"] : []),
            ...(columns.shown("clicks")
              ? [{ label: "Clicks", money: true }]
              : []),
            ...(columns.shown("people")
              ? [{ label: "People", money: true }]
              : []),
            "",
          ]}
        >
          {links.map((link) => {
            const address = addressOf(link, domains);
            return (
              <Row key={link.id}>
                <td className="py-2">
                  <button
                    type="button"
                    className="link"
                    title="Copy"
                    onClick={() => {
                      navigator.clipboard?.writeText(address);
                      setCopied(link.id);
                    }}
                  >
                    {address.replace(/^https?:\/\//, "")}
                  </button>
                  {copied === link.id ? (
                    <span className="ml-2 text-xs" style={muted}>
                      copied
                    </span>
                  ) : null}
                  <div className="text-xs" style={muted}>
                    {[
                      link.hasPassword ? "password" : null,
                      link.expiresAt
                        ? `expires ${formatDate(link.expiresAt)}`
                        : null,
                      link.testVariants?.length
                        ? `${link.testVariants.length}-way test`
                        : null,
                      link.geo ? "by country" : null,
                      link.iosUrl || link.androidUrl ? "by device" : null,
                      link.trackConversion ? "tracking sales" : null,
                      link.cloak ? "cloaked" : null,
                    ]
                      .filter(Boolean)
                      .join(" · ")}
                  </div>
                  {/*
                    What the link is for, in the business's own words. The
                    row said what the link *does* — password, expiry, test —
                    and never what it was part of, because nothing could put
                    a tag on one.
                  */}
                  {link.tagIds.length > 0 ? (
                    <div className="mt-1 flex flex-wrap items-center gap-(--gap-tight)">
                      {link.tagIds
                        .map((id) => byTag.get(id))
                        .filter((tag): tag is Tag => Boolean(tag))
                        .map((tag) => (
                          <TagChip key={tag.id} tag={tag} />
                        ))}
                    </div>
                  ) : null}
                </td>
                {columns.shown("destination") ? (
                  <td className="max-w-xs truncate">{link.url}</td>
                ) : null}
                {columns.shown("clicks") ? (
                  <td className="money">{link.clicks}</td>
                ) : null}
                {/**
                 * People, not clicks, because one person refreshing a page is
                 * not a campaign working.
                 */}
                {columns.shown("people") ? (
                  <td className="money">{link.people}</td>
                ) : null}
                <td className="space-x-3">
                  <button
                    type="button"
                    className="text-xs link-muted"
                    onClick={() => setEditing(link)}
                  >
                    {/* "view" to a reader: the form opens dimmed, and it is
                        the only place a link's settings are shown. */}
                    {may("links", "update") ? "edit" : "view"}
                  </button>
                  <button
                    type="button"
                    className="text-xs link-muted"
                    onClick={() =>
                      setQrFor((was) => (was?.id === link.id ? null : link))
                    }
                  >
                    QR code
                  </button>
                  {link.archivedAt ? (
                    <MenuItem
                      className="text-xs link-muted w-auto p-0"
                      needs={{ links: ["update"] }}
                      disabled={unarchive.isPending}
                      onClick={() => unarchive.mutate(link.id)}
                    >
                      put back
                    </MenuItem>
                  ) : link.clicks > 0 ? (
                    /* Archiving, which "put back" undoes — nothing to ask. */
                    <MenuItem
                      className="text-xs link-muted w-auto p-0"
                      needs={{ links: ["delete"] }}
                      disabled={remove.isPending}
                      onClick={() => remove.mutate(link.id)}
                    >
                      archive
                    </MenuItem>
                  ) : (
                    /*
                      The other half of the same button, and the half that
                      does not come back. No clicks does not mean nowhere: a
                      link goes on a flyer weeks before anybody scans it, and
                      the row is what makes the address work.
                    */
                    <ConfirmButton
                      needs={{ links: ["delete"] }}
                      danger
                      className="text-xs"
                      title={`Delete /${link.key}?`}
                      message="Nobody has followed it yet, so it goes for good rather than into the archive. Anywhere it has already been printed, emailed or put on a sign stops working the moment it does."
                      confirmLabel="Delete it"
                      disabled={remove.isPending}
                      onConfirm={() => remove.mutate(link.id)}
                    >
                      delete
                    </ConfirmButton>
                  )}
                </td>
              </Row>
            );
          })}
        </Table>
      )}
      {paginated ? <Pagination state={state} total={total} /> : null}

      {qrFor ? (
        /**
         * The printed half of a link. The image is an SVG so the same file
         * prints on a business card and a billboard, and it encodes the
         * address with `?qr=1` on it — which is how a scan is counted apart
         * from a pasted link in the analytics.
         */
        <Card className="flex flex-col gap-(--gap-toolbar)">
          <SectionHeading
            level={3}
            trailing={
              <button
                type="button"
                className="text-xs link-muted"
                onClick={() => setQrFor(null)}
              >
                close
              </button>
            }
          >
            {addressOf(qrFor, domains).replace(/^https?:\/\//, "")}
          </SectionHeading>
          <img
            src={`/api/links/${qrFor.id}/qr`}
            alt={`QR code for ${qrFor.key}`}
            className="h-48 w-48 rounded bg-white p-2"
          />
          <p className="text-sm" style={muted}>
            Scans show up in the analytics as their own source.{" "}
            <a
              className="link"
              href={`/api/links/${qrFor.id}/qr`}
              download={`${qrFor.key}-qr.svg`}
            >
              Download the SVG
            </a>{" "}
            — it scales to any size a printer asks for.
          </p>
        </Card>
      ) : null}
      {remove.error ? <ErrorNote error={remove.error} /> : null}
      {unarchive.error ? <ErrorNote error={unarchive.error} /> : null}
    </Page>
  );
}

/**
 * Writing a link.
 *
 * The two fields that matter are at the top and everything else is folded
 * away. A shortener whose form asks fifteen questions is one people use twice.
 */
function LinkForm({
  link,
  domains,
  folders,
  tags,
  onDone,
}: {
  link: Link | null;
  domains: Domain[];
  folders: Folder[];
  tags: Tag[];
  onDone: () => void;
}) {
  // A reader opens this as "view": it is the only place a link's targeting,
  // test and preview are shown, so it opens whole and dimmed.
  const writable = may("links", link ? "update" : "create");
  const [more, setMore] = useState(!writable);
  /**
   * Country targeting, as rows rather than as the object it is stored in.
   *
   * The column, the validation and the branch in the redirect were all
   * written and correct, and the form never asked — while the list happily
   * printed "by country" beside a link, for a setting nobody could reach.
   * A pair per row, because a country code typed into a text box is the
   * shape of mistake nothing can catch: `UK` is not a country code.
   */
  const [places, setPlaces] = useState<{ country: string; url: string }[]>(
    Object.entries(link?.geo ?? {}).map(([country, url]) => ({ country, url })),
  );
  /** Which tags are on the link. The server has taken these all along. */
  const [tagIds, setTagIds] = useState<string[]>(link?.tagIds ?? []);
  const [draft, setDraft] = useState({
    url: link?.url ?? "",
    key: link?.key ?? "",
    domainId: link?.domainId ?? "",
    folderId: link?.folderId ?? "",
    comment: link?.comment ?? "",
    expiresAt: link?.expiresAt?.slice(0, 10) ?? "",
    password: "",
    /** Blank keeps a password, so taking one off needs its own say-so. */
    removePassword: false,
    iosUrl: link?.iosUrl ?? "",
    androidUrl: link?.androidUrl ?? "",
    utmSource: link?.utmSource ?? "",
    utmMedium: link?.utmMedium ?? "",
    utmCampaign: link?.utmCampaign ?? "",
    /*
     * The other two campaign parameters.
     *
     * Five are stored and put on every destination; three had a box. A
     * business running paid search has the keyword in `utm_term` and the
     * advert in `utm_content`, which is how they tell two adverts apart, and
     * neither could be typed anywhere.
     */
    utmTerm: link?.utmTerm ?? "",
    utmContent: link?.utmContent ?? "",
    /*
     * The business's own id for this link — a product code, an order number.
     *
     * A column and an index since the first migration, asked for nowhere.
     * It is what makes a link findable from another system, and it is on
     * every webhook this module sends, so without a way to set it the
     * webhook carried a null in the one field a receiver could match on.
     */
    externalId: link?.externalId ?? "",
    previewTitle: link?.previewTitle ?? "",
    previewDescription: link?.previewDescription ?? "",
    previewImageUrl: link?.previewImageUrl ?? "",
    trackConversion: link?.trackConversion ?? false,
    cloak: link?.cloak ?? false,
    /**
     * Where somebody lands after the link has stopped working, and whether
     * search engines may index it.
     *
     * Both accepted by the route since this module was written and sent by
     * nothing. An expired link with no `expiredUrl` gives a dead end, which is
     * the worst outcome for the one visitor who kept the link longest.
     */
    expiredUrl: link?.expiredUrl ?? "",
    indexable: link?.indexable ?? false,
    /**
     * The split test, which could be *shown* and never made.
     *
     * The list has always rendered "3-way test" beside a link that has one, and
     * nothing anywhere could create one — the badge described a feature that
     * existed only through the API. The window is the same story: a test with
     * no dates runs for ever, which is not a test, it is a permanent random
     * redirect nobody remembers turning on.
     */
    testVariants: link?.testVariants ?? [],
    testStartedAt: link?.testStartedAt?.slice(0, 10) ?? "",
    testEndsAt: link?.testEndsAt?.slice(0, 10) ?? "",
  });

  const save = useMutation({
    mutationFn: () =>
      api(link ? `/api/links/${link.id}` : "/api/links", {
        method: link ? "PUT" : "POST",
        body: JSON.stringify({
          url: draft.url,
          // Left out entirely when blank, so the server invents one rather
          // than being handed an empty string to refuse.
          ...(draft.key ? { key: draft.key } : {}),
          domainId: draft.domainId || null,
          folderId: draft.folderId || null,
          comment: draft.comment,
          expiresAt: draft.expiresAt || null,
          // Absent means "leave it": this form is never shown the password it
          // is editing, so it cannot send one back.
          ...(draft.removePassword
            ? { password: null }
            : draft.password
              ? { password: draft.password }
              : {}),
          iosUrl: draft.iosUrl,
          androidUrl: draft.androidUrl,
          utmSource: draft.utmSource,
          utmMedium: draft.utmMedium,
          utmCampaign: draft.utmCampaign,
          utmTerm: draft.utmTerm,
          utmContent: draft.utmContent,
          externalId: draft.externalId,
          previewTitle: draft.previewTitle,
          previewDescription: draft.previewDescription,
          previewImageUrl: draft.previewImageUrl,
          tagIds,
          /*
            An empty object is how country targeting is turned off, and the
            server reads it that way; a row with no address yet is dropped
            rather than refused, so half-typed rows do not block a save.
          */
          geo: Object.fromEntries(
            places
              .filter((place) => place.country && place.url.trim())
              .map((place) => [place.country, place.url.trim()]),
          ),
          trackConversion: draft.trackConversion,
          cloak: draft.cloak,
          expiredUrl: draft.expiredUrl,
          indexable: draft.indexable,
          // An empty list is how a test is turned off, and the server reads it
          // that way; sending nothing would leave one running.
          testVariants: draft.testVariants.filter((v) => v.url.trim()),
          testStartedAt: draft.testStartedAt || null,
          testEndsAt: draft.testEndsAt || null,
        }),
      }),
    onSuccess: onDone,
  });

  const verified = domains.filter((domain) => domain.verifiedAt);

  return (
    <Card className="flex flex-col gap-(--gap-stack)">
      {/* Every box here was typeable for a reader; the save asks
          `links:["update"]`, or `links:["create"]` for a new link. */}
      <Writable
        needs={link ? { links: ["update"] } : { links: ["create"] }}
        className="flex flex-col gap-(--gap-stack)"
      >
        <Toolbar>
          <Field label="Send people to">
            <Input
              className="w-96"
              value={draft.url}
              placeholder="https://example.com/spring-sale"
              onChange={(e) => setDraft({ ...draft, url: e.target.value })}
            />
          </Field>
          {verified.length > 0 ? (
            <Field label="On">
              <Select
                value={draft.domainId}
                onChange={(e) =>
                  setDraft({ ...draft, domainId: e.target.value })
                }
              >
                <option value="">this instance</option>
                {verified.map((domain) => (
                  <option key={domain.id} value={domain.id}>
                    {domain.host}
                  </option>
                ))}
              </Select>
            </Field>
          ) : null}
          <Field label="Called" hint="Leave blank and one is made up.">
            <Input
              value={draft.key}
              placeholder="spring"
              onChange={(e) => setDraft({ ...draft, key: e.target.value })}
            />
          </Field>
          <Button
            needs={link ? { links: ["update"] } : { links: ["create"] }}
            disabled={save.isPending || !draft.url.trim()}
            onClick={() => save.mutate()}
          >
            {save.isPending ? "Saving…" : link ? "Save" : "Make it"}
          </Button>
          {writable ? (
            <Button variant="secondary" onClick={onDone}>
              Cancel
            </Button>
          ) : null}
        </Toolbar>

        {writable ? (
          <button
            type="button"
            className="text-xs link-muted"
            onClick={() => setMore(!more)}
          >
            {more
              ? "fewer options"
              : "tags, campaign, targeting, expiry, password, preview"}
          </button>
        ) : null}

        {more ? (
          <div className="flex flex-col gap-(--gap-stack) border-line border-t pt-3">
            {/*
            Tags, which the route has accepted as `tagIds` since the module
            was written and no screen ever sent. Checkboxes rather than a
            multi-select: a business has a dozen tags, all of them are worth
            seeing at once, and a select that needs a modifier key held down
            to pick two is the control people get wrong.
          */}
            {tags.length > 0 ? (
              <fieldset className="flex flex-wrap items-center gap-(--gap-toolbar)">
                <legend className="mb-1 text-xs" style={muted}>
                  Tags — what this link is part of, across folders
                </legend>
                {tags.map((tag) => (
                  <label
                    key={tag.id}
                    className="flex items-center gap-(--gap-tight) text-sm"
                  >
                    <input
                      type="checkbox"
                      checked={tagIds.includes(tag.id)}
                      onChange={(e) =>
                        setTagIds(
                          e.currentTarget.checked
                            ? [...tagIds, tag.id]
                            : tagIds.filter((id) => id !== tag.id),
                        )
                      }
                    />
                    <TagChip tag={tag} />
                  </label>
                ))}
              </fieldset>
            ) : (
              <p className="text-xs" style={muted}>
                No tags yet — "Folders and tags" above the list makes them, and
                they turn up here.
              </p>
            )}
            <Toolbar>
              <Field label="Campaign source">
                <Input
                  value={draft.utmSource}
                  placeholder="newsletter"
                  onChange={(e) =>
                    setDraft({ ...draft, utmSource: e.target.value })
                  }
                />
              </Field>
              <Field label="Medium">
                <Input
                  value={draft.utmMedium}
                  placeholder="email"
                  onChange={(e) =>
                    setDraft({ ...draft, utmMedium: e.target.value })
                  }
                />
              </Field>
              <Field label="Campaign">
                <Input
                  value={draft.utmCampaign}
                  placeholder="spring-2026"
                  onChange={(e) =>
                    setDraft({ ...draft, utmCampaign: e.target.value })
                  }
                />
              </Field>
              <Field label="Keyword" hint="utm_term — the search you paid for.">
                <Input
                  value={draft.utmTerm}
                  placeholder="garden-office"
                  onChange={(e) =>
                    setDraft({ ...draft, utmTerm: e.target.value })
                  }
                />
              </Field>
              <Field
                label="Which advert"
                hint="utm_content — how two adverts to the same page are told apart."
              >
                <Input
                  value={draft.utmContent}
                  placeholder="banner-b"
                  onChange={(e) =>
                    setDraft({ ...draft, utmContent: e.target.value })
                  }
                />
              </Field>
            </Toolbar>
            <Toolbar>
              <Field label="On an iPhone, go to">
                <Input
                  value={draft.iosUrl}
                  onChange={(e) =>
                    setDraft({ ...draft, iosUrl: e.target.value })
                  }
                />
              </Field>
              <Field label="On Android, go to">
                <Input
                  value={draft.androidUrl}
                  onChange={(e) =>
                    setDraft({ ...draft, androidUrl: e.target.value })
                  }
                />
              </Field>
            </Toolbar>
            <div>
              <SectionHeading level={3}>
                Somewhere else by country
              </SectionHeading>
              <p className="mb-2 text-sm" style={muted}>
                A visitor whose country we can tell goes here instead. A phone
                rule wins over this one, deliberately: somebody who set an
                iPhone address meant it. Where the country is unknown, the
                link's own destination is used.
              </p>
              {places.map((place, at) => (
                // Position is the identity: two rows can hold the same country
                // for a moment while somebody is changing one of them.
                // biome-ignore lint/suspicious/noArrayIndexKey: rows in a form
                <Toolbar key={at} className="mb-2">
                  <Field label={at === 0 ? "Country" : ""}>
                    <CountrySelect
                      anywhere
                      value={place.country}
                      placeholder="pick one"
                      onChange={(code) =>
                        setPlaces(
                          places.map((row, i) =>
                            i === at ? { ...row, country: code } : row,
                          ),
                        )
                      }
                    />
                  </Field>
                  <Field label={at === 0 ? "Goes to" : ""}>
                    <Input
                      value={place.url}
                      placeholder="https://…"
                      onChange={(e) =>
                        setPlaces(
                          places.map((row, i) =>
                            i === at
                              ? { ...row, url: e.currentTarget.value }
                              : row,
                          ),
                        )
                      }
                    />
                  </Field>
                  <button
                    type="button"
                    className="mb-2 text-xs link-muted"
                    onClick={() => setPlaces(places.filter((_, i) => i !== at))}
                  >
                    remove
                  </button>
                </Toolbar>
              ))}
              <Button
                variant="secondary"
                onClick={() => setPlaces([...places, { country: "", url: "" }])}
              >
                Add a country
              </Button>
            </div>
            <Toolbar>
              <Field label="Stops working on">
                <Input
                  type="date"
                  value={draft.expiresAt}
                  onChange={(e) =>
                    setDraft({ ...draft, expiresAt: e.target.value })
                  }
                />
              </Field>
              <Field
                label="Then send them to"
                hint="Where somebody who follows it afterwards lands. Blank is a dead end."
              >
                <Input
                  value={draft.expiredUrl}
                  placeholder="https://…"
                  onChange={(e) =>
                    setDraft({ ...draft, expiredUrl: e.target.value })
                  }
                />
              </Field>
              <Field
                label="Password"
                hint={
                  link?.hasPassword
                    ? "One is set. Leave blank to keep it."
                    : "Anyone with the link is asked for this."
                }
              >
                <Input
                  type="password"
                  value={draft.password}
                  disabled={draft.removePassword}
                  onChange={(e) =>
                    setDraft({ ...draft, password: e.target.value })
                  }
                />
              </Field>
              {link?.hasPassword ? (
                <label className="flex items-center gap-(--gap-tight) text-sm">
                  <input
                    type="checkbox"
                    checked={draft.removePassword}
                    onChange={(e) =>
                      setDraft({ ...draft, removePassword: e.target.checked })
                    }
                  />
                  Remove the password, so anyone with the link can open it
                </label>
              ) : null}
              {folders.length > 0 ? (
                <Field label="Folder">
                  <Select
                    value={draft.folderId}
                    onChange={(e) =>
                      setDraft({ ...draft, folderId: e.target.value })
                    }
                  >
                    <option value="">none</option>
                    {folders.map((folder) => (
                      <option key={folder.id} value={folder.id}>
                        {folder.name}
                      </option>
                    ))}
                  </Select>
                </Field>
              ) : null}
            </Toolbar>
            <Toolbar>
              <label className="flex items-center gap-(--gap-tight) text-sm">
                <input
                  type="checkbox"
                  checked={draft.trackConversion}
                  onChange={(e) =>
                    setDraft({ ...draft, trackConversion: e.target.checked })
                  }
                />
                Follow people past the click, to signups and sales
              </label>
              {/**
               * Cloaking is off by default and says what it costs. It breaks the
               * back button and hides the real address from the visitor, which
               * some businesses want on printed packaging and nobody should
               * switch on without knowing.
               */}
              <label className="flex items-center gap-(--gap-tight) text-sm">
                <input
                  type="checkbox"
                  checked={draft.cloak}
                  onChange={(e) =>
                    setDraft({ ...draft, cloak: e.target.checked })
                  }
                />
                Keep this address in the bar (breaks the back button)
              </label>
              {/*
              Off by default and deliberately so: a short link is usually one
              copy of a page that already exists somewhere, and letting a search
              engine index both is how a business competes with itself.
            */}
              <label className="flex items-center gap-(--gap-tight) text-sm">
                <input
                  type="checkbox"
                  checked={draft.indexable}
                  onChange={(e) =>
                    setDraft({ ...draft, indexable: e.target.checked })
                  }
                />
                Let search engines index this link
              </label>
            </Toolbar>
            <div className="pt-2">
              <SectionHeading level={3}>Split the traffic</SectionHeading>
              <p className="text-sm mb-2" style={muted}>
                Between two and four addresses, each with the share of visitors
                it gets. Leave it empty for no test.
              </p>
              {draft.testVariants.map((variant, at) => (
                // Position is the identity: these are rows in a form, and two
                // addresses can legitimately be the same while being edited.
                // biome-ignore lint/suspicious/noArrayIndexKey: rows in a form
                <Toolbar key={at} className="mb-2">
                  <Field label={at === 0 ? "Address" : ""}>
                    <Input
                      value={variant.url}
                      placeholder="https://…"
                      onChange={(e) =>
                        setDraft({
                          ...draft,
                          testVariants: draft.testVariants.map((v, i) =>
                            i === at ? { ...v, url: e.currentTarget.value } : v,
                          ),
                        })
                      }
                    />
                  </Field>
                  <Field label={at === 0 ? "Share" : ""}>
                    <Input
                      type="number"
                      min={1}
                      max={100}
                      className="w-20"
                      value={String(variant.percent)}
                      onChange={(e) =>
                        setDraft({
                          ...draft,
                          testVariants: draft.testVariants.map((v, i) =>
                            i === at
                              ? { ...v, percent: Number(e.currentTarget.value) }
                              : v,
                          ),
                        })
                      }
                    />
                  </Field>
                  <button
                    type="button"
                    className="mb-2 text-xs link-muted"
                    onClick={() =>
                      setDraft({
                        ...draft,
                        testVariants: draft.testVariants.filter(
                          (_, i) => i !== at,
                        ),
                      })
                    }
                  >
                    remove
                  </button>
                </Toolbar>
              ))}
              {draft.testVariants.length < 4 ? (
                <Button
                  variant="secondary"
                  onClick={() =>
                    setDraft({
                      ...draft,
                      testVariants: [
                        ...draft.testVariants,
                        { url: "", percent: 50 },
                      ],
                    })
                  }
                >
                  Add an address
                </Button>
              ) : null}
              {draft.testVariants.length ? (
                <Toolbar className="mt-3">
                  <Field label="Test runs from">
                    <Input
                      type="date"
                      value={draft.testStartedAt}
                      onChange={(e) =>
                        setDraft({ ...draft, testStartedAt: e.target.value })
                      }
                    />
                  </Field>
                  <Field
                    label="Until"
                    hint="A test with no end is a permanent random redirect."
                  >
                    <Input
                      type="date"
                      value={draft.testEndsAt}
                      onChange={(e) =>
                        setDraft({ ...draft, testEndsAt: e.target.value })
                      }
                    />
                  </Field>
                </Toolbar>
              ) : null}
            </div>

            <div>
              <SectionHeading level={3}>
                How it looks when pasted
              </SectionHeading>
              <p className="mb-2 text-sm" style={muted}>
                What a chat window or a social site draws when somebody shares
                this link. Leave it empty and the destination's own card is
                used, which is usually the right thing.
              </p>
              <Toolbar>
                <Field label="Title">
                  <Input
                    className="w-96"
                    value={draft.previewTitle}
                    placeholder="Spring sale — 20% off everything"
                    onChange={(e) =>
                      setDraft({ ...draft, previewTitle: e.target.value })
                    }
                  />
                </Field>
                <Field label="Picture" hint="A full https address to an image.">
                  <Input
                    value={draft.previewImageUrl}
                    placeholder="https://acme.com/spring.png"
                    onChange={(e) =>
                      setDraft({ ...draft, previewImageUrl: e.target.value })
                    }
                  />
                </Field>
              </Toolbar>
              <Field label="Description">
                <Textarea
                  className="w-full"
                  rows={2}
                  value={draft.previewDescription}
                  onChange={(e) =>
                    setDraft({ ...draft, previewDescription: e.target.value })
                  }
                />
              </Field>
            </div>

            <Toolbar>
              <Field
                label="Your own id for this link"
                hint="A product code or an order number. It comes back on every webhook."
              >
                <Input
                  value={draft.externalId}
                  placeholder="SKU-4417"
                  onChange={(e) =>
                    setDraft({ ...draft, externalId: e.target.value })
                  }
                />
              </Field>
            </Toolbar>

            <Field label="A note to yourself">
              <Input
                className="w-full"
                value={draft.comment}
                onChange={(e) =>
                  setDraft({ ...draft, comment: e.target.value })
                }
              />
            </Field>
          </div>
        ) : null}
      </Writable>
      {/* Outside the fieldset, so a reader can put the view away. */}
      {writable ? null : (
        <Toolbar>
          <Button variant="secondary" onClick={onDone}>
            Close
          </Button>
        </Toolbar>
      )}
      {save.error ? <ErrorNote error={save.error} /> : null}
    </Card>
  );
}

const INTERVALS = [
  ["24h", "today"],
  ["7d", "this week"],
  ["30d", "this month"],
  ["90d", "three months"],
  ["1y", "this year"],
  ["all", "all of it"],
];

const GROUPS = [
  ["country", "Country"],
  /*
   * The middle one of the three the geography gives back.
   *
   * The route has grouped by it since it was written and the published page
   * lists "country, region, city" as what you can break traffic down by. The
   * picker offered two of the three, so the claim was true of the API and
   * false of the product — and the one missing is the one that answers "is
   * this campaign working in Ontario or only in Toronto".
   */
  ["region", "Region"],
  ["city", "City"],
  ["device", "Device"],
  ["browser", "Browser"],
  ["os", "System"],
  ["referer", "Came from"],
  ["trigger", "Link or QR"],
];

/**
 * What happened.
 *
 * The funnel first, because it is the answer: clicks, then the people who did
 * something, then what they spent. A page that opened on a bar chart of
 * browsers would be answering a question nobody asked.
 */
function Analytics() {
  const [interval, setInterval] = useState("30d");
  const [linkId, setLinkId] = useState("");
  const [groupBy, setGroupBy] = useState("country");

  /*
   * Every link, for the picker — and the count, so it can say when that is
   * not every link. The route answers an unpaged caller with 500 and its own
   * total beside them; without the total a business past the cap would find
   * a link simply absent from the list, with nothing anywhere saying why.
   *
   * No note when this one fails: it fills a picker, and a picker with no
   * options claims nothing about the business. A note per lookup on a screen
   * of four of them teaches people to read past all four.
   */
  const links = useQuery({
    queryKey: ["links", "", ""],
    queryFn: () =>
      api<{ links: Link[]; domains: Domain[]; total?: number }>("/api/links"),
  });
  const shown = links.data?.links.length ?? 0;
  const missing = Math.max(0, (links.data?.total ?? shown) - shown);
  const scope = `interval=${interval}${linkId ? `&linkId=${linkId}` : ""}`;

  const funnel = useQuery({
    queryKey: ["links-funnel", scope],
    queryFn: () =>
      api<{
        clicks: number;
        people: number;
        leads: number;
        sales: number;
        salesCents: number;
        /** Per A/B destination, when one link is in scope. */
        variants: {
          url: string;
          clicks: number;
          people: number;
          leads: number;
          sales: number;
          salesCents: number;
        }[];
      }>(`/api/links/analytics/funnel?${scope}`),
  });
  const grouped = useQuery({
    queryKey: ["links-grouped", scope, groupBy],
    queryFn: () =>
      api<{
        rows: { value: string; clicks: number; people: number }[];
        /* Only on the three groupings that depend on placing a visitor. */
        geography?: { placed: boolean; fileConfigured: boolean };
      }>(`/api/links/analytics?${scope}&groupBy=${groupBy}`),
  });
  /**
   * Clicks over time, which the totals cannot show.
   *
   * The funnel says how many; grouping says where from. Neither answers "did
   * the post on Tuesday do anything", which is the question somebody opens
   * this screen with. The route has always answered it and nothing asked.
   *
   * Hourly for a day, daily beyond it — an hourly chart of a quarter is nine
   * hundred bars nobody can read.
   *
   * And no note when it fails: the card simply is not drawn, so nothing is
   * said about the period either way, and the two cards below run against the
   * same routes and do say when a fetch failed.
   */
  const overTime = useQuery({
    queryKey: ["links-timeseries", scope, interval],
    queryFn: () =>
      api<{ by: string; rows: { at: string; clicks: number }[] }>(
        `/api/links/analytics/timeseries?${scope}&by=${
          interval === "24h" ? "hour" : "day"
        }`,
      ),
  });

  const byLink = useQuery({
    queryKey: ["links-by-link", interval],
    queryFn: () =>
      api<{
        rows: {
          linkId: string;
          key: string;
          url: string;
          clicks: number;
          leads: number;
          sales: number;
          salesCents: number;
        }[];
      }>(`/api/links/analytics/by-link?interval=${interval}`),
  });

  return (
    <Page>
      <Toolbar>
        <Field label="Over">
          <Select
            value={interval}
            onChange={(e) => setInterval(e.target.value)}
          >
            {INTERVALS.map(([value, label]) => (
              <option key={value} value={value}>
                {label}
              </option>
            ))}
          </Select>
        </Field>
        <Field
          label="Link"
          hint={
            missing > 0
              ? `the ${shown} newest — ${missing} more not listed`
              : undefined
          }
        >
          <Select value={linkId} onChange={(e) => setLinkId(e.target.value)}>
            <option value="">all of them</option>
            {(links.data?.links ?? []).map((link) => (
              <option key={link.id} value={link.id}>
                {link.key}
              </option>
            ))}
          </Select>
        </Field>
      </Toolbar>

      {funnel.data ? (
        <div className="grid gap-(--gap-toolbar) sm:grid-cols-5">
          <Figure label="Clicks" value={String(funnel.data.clicks)} />
          <Figure label="People" value={String(funnel.data.people)} />
          <Figure label="Signed up" value={String(funnel.data.leads)} />
          <Figure label="Bought" value={String(funnel.data.sales)} />
          <Figure label="Revenue" value={formatMoney(funnel.data.salesCents)} />
        </div>
      ) : null}

      {/*
        Which destination won, which is the only question a split test asks.

        `clicks.variant_url` has recorded where each visitor was sent since
        split testing was built and nothing read it: a business could set two
        destinations, split the traffic and never find out. Shown only with one
        link in scope — across an account the same "variant B" belongs to
        several unrelated tests.
      */}
      {funnel.data?.variants?.length ? (
        <Card>
          <SectionHeading level={3}>How the split did</SectionHeading>
          <Table
            headers={[
              "Sent to",
              "Clicks",
              "People",
              "Signed up",
              "Bought",
              { label: "Revenue", money: true },
            ]}
          >
            {funnel.data.variants.map((row) => (
              <Row key={row.url}>
                <td className="py-2 break-all">{row.url}</td>
                <td>{row.clicks}</td>
                <td>{row.people}</td>
                <td>{row.leads}</td>
                <td>{row.sales}</td>
                <td className="money">{formatMoney(row.salesCents)}</td>
              </Row>
            ))}
          </Table>
        </Card>
      ) : null}

      {/*
        When they came, as bars. Plain divs on purpose: a charting library is
        300KB in a bundle a customer downloads to see fourteen numbers.
      */}
      {overTime.data?.rows.length ? (
        <Card>
          <SectionHeading level={3}>When the clicks came</SectionHeading>
          <div className="flex h-28 items-end gap-1">
            {overTime.data.rows.map((row) => {
              const most = Math.max(
                ...(overTime.data?.rows ?? []).map((r) => r.clicks),
                1,
              );
              return (
                <div
                  key={row.at}
                  className="flex-1 rounded-t"
                  title={`${row.at}: ${row.clicks}`}
                  style={{
                    height: `${Math.max(2, (row.clicks / most) * 100)}%`,
                    // The host's own brand token, with the brand as the
                    // fallback rather than the teal it used to be.
                    background: "var(--brand-on-white-text, #c4470f)",
                    minWidth: 2,
                  }}
                />
              );
            })}
          </div>
          <div className="mt-1 flex justify-between text-xs" style={muted}>
            <span>{overTime.data.rows[0]?.at}</span>
            <span>{overTime.data.rows.at(-1)?.at}</span>
          </div>
        </Card>
      ) : null}

      <Card>
        <SectionHeading
          level={3}
          trailing={
            /* The heading beside it is not a label: a screen reader announces
               this as "combo box" with no name at all, so somebody using one
               cannot tell what it changes. Critical under WCAG 4.1.2. */
            <Select
              value={groupBy}
              className="w-40"
              aria-label="Group the clicks by"
              onChange={(e) => setGroupBy(e.target.value)}
            >
              {GROUPS.map(([value, label]) => (
                <option key={value} value={value}>
                  {label}
                </option>
              ))}
            </Select>
          }
        >
          Where the clicks came from
        </SectionHeading>
        {/*
          The error first, where it used to sit underneath.
          A grouping that failed has no rows either, so the line above it read
          "Nothing yet in this period" — a flat statement about a business's
          own traffic, made out of a request nobody managed to answer. The
          note below said otherwise, and the two of them together left a
          reader to decide which one to believe.
        */}
        {grouped.error ? (
          <ErrorNote error={grouped.error} />
        ) : (grouped.data?.rows ?? []).length === 0 ? (
          <p className="text-sm" style={muted}>
            Nothing yet in this period.
          </p>
        ) : (
          <Bars rows={grouped.data?.rows ?? []} />
        )}
        {/*
          Why the three location groupings are empty, said here rather than in
          a server log the person looking at this screen will never read.
          Without a header or a file every visitor is "unknown", which reads
          as "nobody came from anywhere" instead of "this is not set up".
        */}
        {grouped.data?.geography && !grouped.data.geography.placed ? (
          <p className="mt-2 text-sm" style={muted}>
            No visitor has been placed yet, so country, region and city stay
            empty. Either put this instance behind a proxy that forwards a
            country header — Cloudflare and most content networks do, and
            nothing needs configuring here — or point{" "}
            <code>SENTRELLO_GEOIP_CSV</code> at a geography file.{" "}
            {grouped.data.geography.fileConfigured
              ? "A file is configured; if this stays empty, check the server log for the line naming it."
              : "No file is configured on this instance."}
          </p>
        ) : null}
      </Card>

      <Card>
        <SectionHeading level={3}>Which link earned what</SectionHeading>
        {/* Above the empty line for the reason the card above gives: a table
            that never loaded is not a quarter that earned nothing. */}
        {byLink.error ? (
          <ErrorNote error={byLink.error} />
        ) : (byLink.data?.rows ?? []).length === 0 ? (
          <p className="text-sm" style={muted}>
            Nothing yet in this period.
          </p>
        ) : (
          <Table
            headers={[
              "Link",
              { label: "Clicks", money: true },
              { label: "Signed up", money: true },
              { label: "Bought", money: true },
              { label: "Revenue", money: true },
            ]}
          >
            {(byLink.data?.rows ?? []).map((row) => (
              <Row key={row.linkId}>
                <td className="py-2">
                  {row.key}
                  <div className="max-w-sm truncate text-xs" style={muted}>
                    {row.url}
                  </div>
                </td>
                <td className="money">{row.clicks}</td>
                <td className="money">{row.leads}</td>
                <td className="money">{row.sales}</td>
                <td className="money">{formatMoney(row.salesCents)}</td>
              </Row>
            ))}
          </Table>
        )}
      </Card>
    </Page>
  );
}

/** The shared figure, on a card — the platform's dashboard tile. */
function Figure({ label, value }: { label: string; value: string }) {
  return (
    <Card>
      <StatFigure label={label} value={value} />
    </Card>
  );
}

/**
 * A bar per row, drawn with a div.
 *
 * No charting library: this is a proportion, and a dependency that ships a
 * hundred kilobytes into a customer's browser to draw a rectangle is a
 * dependency somebody has to keep patched for ever.
 */
function Bars({
  rows,
}: {
  rows: { value: string; clicks: number; people: number }[];
}) {
  const most = Math.max(...rows.map((row) => row.clicks), 1);
  return (
    <ul className="flex flex-col gap-(--gap-tight)">
      {rows.slice(0, 20).map((row) => (
        <li key={row.value} className="text-sm">
          <div className="flex justify-between">
            <span>{row.value}</span>
            <span style={muted}>
              {row.clicks} {row.clicks === 1 ? "click" : "clicks"} ·{" "}
              {row.people} {row.people === 1 ? "person" : "people"}
            </span>
          </div>
          <div
            className="h-1.5 rounded"
            style={{
              width: `${Math.max(2, (row.clicks / most) * 100)}%`,
              background: "var(--color-brand-500)",
            }}
          />
        </li>
      ))}
    </ul>
  );
}

/**
 * Where the bare host and an unknown key go, on a domain already claimed.
 *
 * Its own component because each row holds its own two boxes, and a page of
 * domains sharing one pair would write whichever was last typed into
 * whichever row was last clicked.
 */
function DomainAddresses({
  domain,
  onSave,
  saving,
}: {
  domain: Domain;
  onSave: (patch: { rootUrl: string; notFoundUrl: string }) => void;
  saving: boolean;
}) {
  const [rootUrl, setRootUrl] = useState(domain.rootUrl ?? "");
  const [notFoundUrl, setNotFoundUrl] = useState(domain.notFoundUrl ?? "");
  const changed =
    rootUrl !== (domain.rootUrl ?? "") ||
    notFoundUrl !== (domain.notFoundUrl ?? "");

  return (
    <Toolbar className="mt-2">
      <Field
        label="A bare visit goes to"
        hint="Somebody who types the domain on its own. Blank leaves it unanswered."
      >
        {/* Both were typeable for a reader; saved on `links:["domains"]`. */}
        <Input
          needs={{ links: ["domains"] }}
          value={rootUrl}
          placeholder="https://acme.com"
          onChange={(e) => setRootUrl(e.target.value)}
        />
      </Field>
      <Field
        label="An unknown link goes to"
        hint="A typo in a short link, or one that was deleted."
      >
        <Input
          needs={{ links: ["domains"] }}
          value={notFoundUrl}
          placeholder="https://acme.com"
          onChange={(e) => setNotFoundUrl(e.target.value)}
        />
      </Field>
      <Button
        variant="secondary"
        needs={{ links: ["domains"] }}
        disabled={!changed || saving}
        onClick={() => onSave({ rootUrl, notFoundUrl })}
      >
        Save
      </Button>
    </Toolbar>
  );
}

/**
 * Domains, tracking, and what is kept about visitors.
 *
 * The screen somebody opens twice: once at setup, and once when a lawyer asks
 * what the business holds about people who clicked a link.
 */
function Settings() {
  const qc = useQueryClient();
  const [host, setHost] = useState("");
  /**
   * The two addresses a custom domain needs besides the short links themselves.
   *
   * Both accepted by the route since this module was written and sent by
   * nothing, so every custom domain answered a bare visit and an unknown link
   * with whatever the fallback is. Somebody who types `links.acme.com` into a
   * browser — which people do, having seen it on a van — got that, and so did
   * anybody following a link with a typo in it.
   */
  const [rootUrl, setRootUrl] = useState("");
  const [notFoundUrl, setNotFoundUrl] = useState("");
  const [issued, setIssued] = useState<string | null>(null);

  const domains = useQuery({
    queryKey: ["link-domains"],
    queryFn: () => api<{ domains: Domain[] }>("/api/links/domains"),
  });
  const settings = useQuery({
    queryKey: ["link-settings"],
    queryFn: () =>
      api<{
        visitorWindowDays: number;
        storeAddresses: boolean;
        addressRetentionDays: number;
        hasTrackingKey: boolean;
        addressesHeld: number;
      }>("/api/links/settings"),
  });
  const snippet = useQuery({
    queryKey: ["link-snippet"],
    queryFn: () =>
      api<{ snippet: string; leadExample: string; saleExample: string }>(
        "/api/links/tracking-snippet",
      ),
  });

  const refresh = () => {
    qc.invalidateQueries({ queryKey: ["link-domains"] });
    qc.invalidateQueries({ queryKey: ["link-settings"] });
  };

  const add = useMutation({
    mutationFn: () =>
      api("/api/links/domains", {
        method: "POST",
        body: JSON.stringify({
          host,
          ...(rootUrl.trim() ? { rootUrl: rootUrl.trim() } : {}),
          ...(notFoundUrl.trim() ? { notFoundUrl: notFoundUrl.trim() } : {}),
        }),
      }),
    onSuccess: () => {
      setHost("");
      setRootUrl("");
      setNotFoundUrl("");
      refresh();
    },
  });
  const verify = useMutation({
    mutationFn: (id: string) =>
      api(`/api/links/domains/${id}/verify`, { method: "POST" }),
    onSuccess: refresh,
  });
  const drop = useMutation({
    mutationFn: (id: string) =>
      api(`/api/links/domains/${id}`, { method: "DELETE" }),
    onSuccess: refresh,
  });
  /**
   * The two addresses, changed after the fact.
   *
   * They could only be typed on the way in, and nobody knows them then: a
   * domain gets claimed, verified, used, and only later does somebody think
   * about the person who typed the bare host. Changing one meant deleting
   * the domain and claiming it again — which the server rightly refuses the
   * moment one live link is on it.
   */
  const retarget = useMutation({
    mutationFn: (patch: { id: string; rootUrl: string; notFoundUrl: string }) =>
      api(`/api/links/domains/${patch.id}`, {
        method: "PUT",
        body: JSON.stringify({
          rootUrl: patch.rootUrl.trim(),
          notFoundUrl: patch.notFoundUrl.trim(),
        }),
      }),
    onSuccess: refresh,
  });
  const issue = useMutation({
    mutationFn: () =>
      api<{ trackingKey: string }>("/api/links/tracking-key", {
        method: "POST",
      }),
    onSuccess: (made) => {
      setIssued(made.trackingKey);
      refresh();
    },
  });
  const savePrivacy = useMutation({
    mutationFn: (patch: Record<string, unknown>) =>
      api("/api/links/settings", {
        method: "PUT",
        body: JSON.stringify(patch),
      }),
    onSuccess: refresh,
  });

  /**
   * Erasing one person, on request.
   *
   * `POST /api/links/forget` has existed since this module was written, takes a
   * permission, and had no screen — so a business asked to erase somebody could
   * only do it from a database console, which is not a thing a nine-person firm
   * has. This card already tells the reader that in the UK and the EU an IP
   * address is personal data; the button that acts on that was the missing half.
   *
   * The route's own answer is what gets shown, rather than a message written
   * here: it says how many addresses were cleared and that the clicks remain
   * counted, which is the part a business needs to be able to repeat to whoever
   * asked.
   */
  const [forgetting, setForgetting] = useState("");
  const forget = useMutation({
    mutationFn: () =>
      api<{ cleared: number; note: string }>("/api/links/forget", {
        method: "POST",
        body: JSON.stringify({ address: forgetting.trim() }),
      }),
    onSuccess: () => {
      setForgetting("");
      refresh();
    },
  });

  return (
    <Page>
      <Card className="flex flex-col gap-(--gap-stack)">
        <div>
          <SectionHeading level={3}>Your own domain</SectionHeading>
          <p className="text-sm" style={muted}>
            A short link is worth having because it is short and because it
            carries your name. Point a domain at this instance and add the
            record it gives you — until that record is there, nothing is served
            on it.
          </p>
        </div>
        {/* The domain and its two addresses were typeable for a reader;
            adding a domain posts on `links:["domains"]`. */}
        <Writable needs={{ links: ["domains"] }}>
          <Toolbar>
            <Field label="Domain">
              <Input
                value={host}
                placeholder="links.acme.com"
                onChange={(e) => setHost(e.target.value)}
              />
            </Field>
            <Field
              label="A bare visit goes to"
              hint="Somebody who types the domain on its own, having seen it on a van."
            >
              <Input
                value={rootUrl}
                placeholder="https://acme.com"
                onChange={(e) => setRootUrl(e.target.value)}
              />
            </Field>
            <Field
              label="An unknown link goes to"
              hint="A typo in a short link, or one that was deleted."
            >
              <Input
                value={notFoundUrl}
                placeholder="https://acme.com"
                onChange={(e) => setNotFoundUrl(e.target.value)}
              />
            </Field>
            <Button
              needs={{ links: ["domains"] }}
              disabled={add.isPending || !host.trim()}
              onClick={() => add.mutate()}
            >
              Add it
            </Button>
          </Toolbar>
        </Writable>
        {add.error ? <ErrorNote error={add.error} /> : null}

        {(domains.data?.domains ?? []).map((domain) => (
          <div key={domain.id} className="border-line border-t pt-3 text-sm">
            <div className="flex flex-wrap items-center justify-between gap-(--gap-toolbar)">
              <span>
                {domain.host}{" "}
                <span style={muted}>
                  {domain.verifiedAt
                    ? `verified ${formatDate(domain.verifiedAt)}`
                    : "not verified yet"}
                </span>
              </span>
              <span className="space-x-3">
                {domain.verifiedAt ? null : (
                  <MenuItem
                    className="text-xs link-muted w-auto p-0"
                    needs={{ links: ["domains"] }}
                    disabled={verify.isPending}
                    onClick={() => verify.mutate(domain.id)}
                  >
                    check the record
                  </MenuItem>
                )}
                {/* Not asked: the server refuses while any live link is on
                    this host, so there is nothing out in the world to break. */}
                <MenuItem
                  className="text-xs link-muted w-auto p-0"
                  needs={{ links: ["domains"] }}
                  disabled={drop.isPending}
                  onClick={() => drop.mutate(domain.id)}
                >
                  remove
                </MenuItem>
              </span>
            </div>
            {domain.verifiedAt ? null : (
              <pre className="mt-2 overflow-x-auto rounded bg-(--surface-sunken) p-2 text-xs">
                {`TXT  ${domain.host}  ${domain.verifyToken}`}
              </pre>
            )}
            <DomainAddresses
              domain={domain}
              saving={retarget.isPending}
              onSave={(patch) => retarget.mutate({ id: domain.id, ...patch })}
            />
          </div>
        ))}
        {verify.error ? <ErrorNote error={verify.error} /> : null}
        {drop.error ? <ErrorNote error={drop.error} /> : null}
        {retarget.error ? <ErrorNote error={retarget.error} /> : null}
      </Card>

      <Card className="flex flex-col gap-(--gap-stack)">
        <div>
          <SectionHeading level={3}>Following people to a sale</SectionHeading>
          <p className="text-sm" style={muted}>
            Paste the snippet on your own site, then have your server tell this
            instance when somebody signs up or buys. Nothing is loaded from us
            and no third party sees your visitors.
          </p>
        </div>
        <Toolbar>
          <Button
            needs={CONNECTS}
            disabled={issue.isPending}
            onClick={() => issue.mutate()}
          >
            {settings.data?.hasTrackingKey
              ? "Issue a new key"
              : "Issue a tracking key"}
          </Button>
          {settings.data?.hasTrackingKey && !issued ? (
            <span style={muted}>
              A key is set. Issuing another replaces it.
            </span>
          ) : null}
        </Toolbar>
        {issued ? (
          <div>
            <p className="text-sm">Copy this now — it is not shown again.</p>
            <pre className="mt-1 overflow-x-auto rounded bg-(--surface-sunken) p-2 text-xs">
              {issued}
            </pre>
          </div>
        ) : null}
        {snippet.data ? (
          <details>
            <summary className="cursor-pointer text-sm" style={muted}>
              What to paste, and what to send
            </summary>
            <pre className="mt-2 overflow-x-auto rounded bg-(--surface-sunken) p-2 text-xs">
              {snippet.data.snippet}
            </pre>
            <pre className="mt-2 overflow-x-auto rounded bg-(--surface-sunken) p-2 text-xs">
              {snippet.data.leadExample}
            </pre>
            <pre className="mt-2 overflow-x-auto rounded bg-(--surface-sunken) p-2 text-xs">
              {snippet.data.saleExample}
            </pre>
          </details>
        ) : null}
        {issue.error ? <ErrorNote error={issue.error} /> : null}
      </Card>

      {settings.data ? (
        <Card className="flex flex-col gap-(--gap-stack)">
          <div>
            <SectionHeading level={3}>
              What is kept about visitors
            </SectionHeading>
            <p className="text-sm" style={muted}>
              People who click a link are not your customers and have not agreed
              to anything. This is what this instance holds about them.
            </p>
          </div>
          <Toolbar>
            <Field
              label="Recognize a returning visitor for"
              hint="Longer means a repeat visit is not counted as a new person."
            >
              <Select
                value={String(settings.data.visitorWindowDays)}
                needs={{ links: ["update"] }}
                onChange={(e) =>
                  savePrivacy.mutate({
                    visitorWindowDays: Number(e.target.value),
                  })
                }
              >
                {[1, 7, 30, 90, 365].map((days) => (
                  <option key={days} value={days}>
                    {days === 1 ? "a day" : `${days} days`}
                  </option>
                ))}
              </Select>
            </Field>
            <label className="flex items-center gap-(--gap-tight) self-end text-sm">
              <input
                type="checkbox"
                checked={settings.data.storeAddresses}
                disabled={!may("links", "update")}
                title={may("links", "update") ? undefined : REFUSED}
                onChange={(e) =>
                  savePrivacy.mutate({ storeAddresses: e.target.checked })
                }
              />
              Keep the visitor's IP address
            </label>
            {settings.data.storeAddresses ? (
              <Field label="For">
                <Select
                  value={String(settings.data.addressRetentionDays)}
                  needs={{ links: ["update"] }}
                  onChange={(e) =>
                    savePrivacy.mutate({
                      addressRetentionDays: Number(e.target.value),
                    })
                  }
                >
                  {[7, 30, 90, 365].map((days) => (
                    <option key={days} value={days}>
                      {days} days
                    </option>
                  ))}
                </Select>
              </Field>
            ) : null}
          </Toolbar>
          <p className="text-sm" style={muted}>
            {settings.data.storeAddresses
              ? `Holding ${settings.data.addressesHeld} addresses. They are cleared automatically once they are older than the period above, and turning this off clears them all at once. In the UK and the EU an IP address is personal data — say so in your privacy notice.`
              : "No addresses are held. Visitors are counted by a one-way hash that stops meaning anything when the period above ends."}
          </p>

          <div className="pt-2">
            <SectionHeading level={3}>Forget one person</SectionHeading>
            <p className="mb-2 text-sm" style={muted}>
              Somebody asking to be erased. Clears every stored copy of their
              address; the clicks stay counted, because they are your own
              traffic figures and deleting them would rewrite last month's
              report.
            </p>
            <Toolbar>
              <Field label="Their address">
                {/* Typeable for a reader; erasing asks `links:["delete"]`. */}
                <Input
                  needs={{ links: ["delete"] }}
                  value={forgetting}
                  placeholder="203.0.113.42"
                  onChange={(e) => setForgetting(e.currentTarget.value)}
                />
              </Field>
              <Button
                needs={{ links: ["delete"] }}
                variant="danger"
                disabled={!forgetting.trim() || forget.isPending}
                onClick={() => forget.mutate()}
              >
                Forget them
              </Button>
            </Toolbar>
            {forget.error ? <ErrorNote error={forget.error} /> : null}
            {forget.data ? (
              <p className="mt-2 text-sm" style={muted}>
                {forget.data.cleared} cleared. {forget.data.note}
              </p>
            ) : null}
          </div>
          {savePrivacy.error ? <ErrorNote error={savePrivacy.error} /> : null}
        </Card>
      ) : null}

      <Webhooks />
      {domains.error ? <ErrorNote error={domains.error} /> : null}
      {settings.error ? <ErrorNote error={settings.error} /> : null}
    </Page>
  );
}

interface Hook {
  id: string;
  url: string;
  events: string[];
  createdAt: string;
}

interface Delivery {
  id: string;
  event: string;
  status: string;
  attempts: number;
  lastStatus: number | null;
  lastError: string | null;
  nextAttemptAt: string;
  deliveredAt: string | null;
  createdAt: string;
}

/**
 * Telling the business's own systems what happened.
 *
 * An endpoint, a secret shown once, and — the part that makes it trustworthy
 * rather than a black box — the log: what fired, what the receiver answered,
 * and what is being retried. A webhook a business cannot see failing is one
 * they find out about from their own missing data.
 */
function Webhooks() {
  const qc = useQueryClient();
  const [url, setUrl] = useState("");
  const [wanted, setWanted] = useState<string[]>(["click", "lead", "sale"]);
  /**
   * Plain http, accepted knowingly.
   *
   * Refused unless this is ticked, because a webhook carrying business data
   * over http is a webhook anybody on the path can read. The box only
   * appears once somebody has typed an http address, so nobody is asked to
   * think about it who does not have to.
   */
  const [allowInsecure, setAllowInsecure] = useState(false);
  const [secret, setSecret] = useState<string | null>(null);
  const [showLog, setShowLog] = useState<string | null>(null);

  const hooks = useQuery({
    queryKey: ["link-webhooks"],
    queryFn: () => api<{ webhooks: Hook[] }>("/api/links/webhooks"),
  });

  const add = useMutation({
    mutationFn: () =>
      api<{ webhook: Hook; secret: string }>("/api/links/webhooks", {
        method: "POST",
        body: JSON.stringify({
          url: url.trim(),
          events: wanted,
          allowInsecure,
        }),
      }),
    onSuccess: (made) => {
      setUrl("");
      setAllowInsecure(false);
      setSecret(made.secret);
      qc.invalidateQueries({ queryKey: ["link-webhooks"] });
    },
  });
  const drop = useMutation({
    mutationFn: (id: string) =>
      api(`/api/links/webhooks/${id}`, { method: "DELETE" }),
    onSuccess: () => {
      setShowLog(null);
      qc.invalidateQueries({ queryKey: ["link-webhooks"] });
    },
  });

  return (
    <Card className="flex flex-col gap-(--gap-stack)">
      <div>
        <SectionHeading level={3}>Telling your own systems</SectionHeading>
        <p className="text-sm" style={muted}>
          When a link is clicked or a conversion comes in, this instance can
          call an address of yours — signed with a secret it gives you, so your
          side can check the call really came from here. An address inside this
          server's own network is refused.
        </p>
      </div>
      {/* The endpoint and its ticks were typeable for a reader; a webhook
          posts on `links:["update"]` and `settings:["update"]`. */}
      <Writable needs={CONNECTS} className="flex flex-col gap-(--gap-stack)">
        <Toolbar>
          <Field label="Your endpoint">
            <Input
              value={url}
              // The placeholder is the shape of the thing being asked for,
              // and it was 17px wider than the box.
              className="w-72"
              placeholder="https://example.com/hooks/links"
              onChange={(e) => setUrl(e.target.value)}
            />
          </Field>
          {["click", "lead", "sale"].map((event) => (
            <label
              key={event}
              className="flex items-center gap-(--gap-tight) self-end text-sm"
            >
              <input
                type="checkbox"
                checked={wanted.includes(event)}
                onChange={(e) =>
                  setWanted((was) =>
                    e.target.checked
                      ? [...was, event]
                      : was.filter((kept) => kept !== event),
                  )
                }
              />
              {event === "click" ? "clicks" : `${event}s`}
            </label>
          ))}
          <Button
            needs={CONNECTS}
            disabled={add.isPending || !url.trim() || wanted.length === 0}
            onClick={() => add.mutate()}
          >
            Add it
          </Button>
        </Toolbar>
        {url.trim().startsWith("http://") ? (
          <label className="flex items-center gap-(--gap-tight) text-sm">
            <input
              type="checkbox"
              checked={allowInsecure}
              onChange={(e) => setAllowInsecure(e.target.checked)}
            />
            That address is plain http — anybody on the path can read what is
            sent to it, and I accept that.
          </label>
        ) : null}
      </Writable>
      {add.error ? <ErrorNote error={add.error} /> : null}
      {secret ? (
        <div>
          <p className="text-sm">
            Give this to whoever receives the calls — it is not shown again.
            Each call carries an <code>x-sentrello-signature</code> header:{" "}
            <code>t=&lt;unix seconds&gt;,v1=&lt;HMAC-SHA256 hex&gt;</code> over{" "}
            <code>&lt;t&gt;.&lt;body&gt;</code> with this secret.
          </p>
          <pre className="mt-1 overflow-x-auto rounded bg-(--surface-sunken) p-2 text-xs">
            {secret}
          </pre>
        </div>
      ) : null}

      {(hooks.data?.webhooks ?? []).map((hook) => (
        <div key={hook.id} className="border-line border-t pt-3 text-sm">
          <div className="flex flex-wrap items-center justify-between gap-(--gap-toolbar)">
            <span>
              {hook.url} <span style={muted}>{hook.events.join(", ")}</span>
            </span>
            <span className="space-x-3">
              <button
                type="button"
                className="text-xs link-muted"
                onClick={() =>
                  setShowLog((was) => (was === hook.id ? null : hook.id))
                }
              >
                {showLog === hook.id ? "hide deliveries" : "deliveries"}
              </button>
              {/*
                Asked, because the other end of this never finds out. Deliveries
                simply stop, and adding it back issues a new signing secret
                somebody then has to carry to the receiving system.
              */}
              <ConfirmButton
                needs={CONNECTS}
                danger
                className="text-xs"
                title="Remove this endpoint?"
                message="Deliveries stop at once and the log of what was already sent goes with it. Adding the endpoint back gives it a new signing secret, so whatever is listening has to be told."
                confirmLabel="Remove it"
                disabled={drop.isPending}
                onConfirm={() => drop.mutate(hook.id)}
              >
                remove
              </ConfirmButton>
            </span>
          </div>
          {showLog === hook.id ? <DeliveryLog hookId={hook.id} /> : null}
        </div>
      ))}
      {hooks.error ? <ErrorNote error={hooks.error} /> : null}
      {drop.error ? <ErrorNote error={drop.error} /> : null}
    </Card>
  );
}

/**
 * One endpoint's delivery log, on the shared list machinery.
 *
 * An audit feed, so its filters are a status and a date range rather than a
 * search box — "what was still failing last Tuesday" is the question a
 * missing row in the receiver's own data raises. Its own component, so
 * opening a different endpoint's log starts at page one. The counts above
 * the rows stay unfiltered: they describe the endpoint, not the slice.
 */
function DeliveryLog({ hookId }: { hookId: string }) {
  const state = useListState({ sort: "createdAt", order: "desc" });
  const { rows, total, paginated, isLoading, error, response } =
    listUi.useListQuery<Delivery>(`links/webhooks/${hookId}/deliveries`, state);
  const counts = response?.counts as
    | { delivered: number; pending: number; abandoned: number }
    | undefined;

  if (isLoading) return <Loading />;
  if (error) return <ErrorNote error={error} />;

  /*
   * The status code goes in the sentence, because it is the half that says
   * whose fault it is.
   *
   * This screen took `lastStatus` from the server and never drew it: a reader
   * saw "attempt 3 failed (no answer)" whether their endpoint had refused the
   * credentials, fallen over, or never answered at all. 401 and 500 send
   * somebody to two different places, and the identical screen in the CRM has
   * shown the code since it was written.
   */
  const why = (delivery: Delivery): string =>
    [
      delivery.lastStatus ? `HTTP ${delivery.lastStatus}` : null,
      delivery.lastError,
    ]
      .filter(Boolean)
      .join(" — ") || "no answer";

  const said = (delivery: Delivery): string =>
    delivery.status === "delivered"
      ? "delivered"
      : delivery.status === "abandoned"
        ? `given up after ${delivery.attempts} attempts — ${why(delivery)}`
        : `attempt ${delivery.attempts} failed (${why(
            delivery,
          )}), trying again ${formatDate(delivery.nextAttemptAt)}`;

  return (
    <div className="mt-2 flex flex-col gap-(--gap-toolbar)">
      <p className="text-xs" style={muted}>
        {counts?.delivered ?? 0} delivered · {counts?.pending ?? 0} retrying ·{" "}
        {counts?.abandoned ?? 0} given up
      </p>
      <Toolbar>
        <Select
          value={state.filters.status ?? ""}
          className="w-36"
          aria-label="Filter by outcome"
          onChange={(e) =>
            state.setFilter({ status: e.target.value || undefined })
          }
        >
          <option value="">Everything</option>
          <option value="delivered">Delivered</option>
          <option value="pending">Retrying</option>
          <option value="abandoned">Given up</option>
        </Select>
        <Input
          type="date"
          value={state.filters.from ?? ""}
          aria-label="From this day"
          onChange={(e) =>
            state.setFilter({ from: e.target.value || undefined })
          }
        />
        <Input
          type="date"
          value={state.filters.to ?? ""}
          aria-label="Up to this day"
          onChange={(e) => state.setFilter({ to: e.target.value || undefined })}
        />
      </Toolbar>
      {rows.length === 0 ? (
        <p className="text-sm" style={muted}>
          {state.hasFilters
            ? "Nothing in that slice."
            : "Nothing has fired yet."}
        </p>
      ) : (
        <Table headers={["When", "Event", "Status", "What happened"]}>
          {rows.map((delivery) => (
            <Row key={delivery.id}>
              <td className="py-2">{formatDate(delivery.createdAt)}</td>
              <td>{delivery.event}</td>
              <td>
                <StatusBadge status={delivery.status} />
              </td>
              <td className="text-xs" style={muted}>
                {said(delivery)}
              </td>
            </Row>
          ))}
        </Table>
      )}
      {paginated ? <Pagination state={state} total={total} /> : null}
    </div>
  );
}

registerScreen("links", Links);
registerScreen("links-list", Links);
registerScreen("links-analytics", Analytics);
registerScreen("links-settings", Settings);
