import "./index.css";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { api, listUi, registerScreen, ui } from "./runtime";

const {
  Button,
  Card,
  ConfirmButton,
  MenuItem,
  Empty,
  ErrorNote,
  Field,
  Input,
  Loading,
  Page,
  Row,
  SectionHeading,
  Select,
  Table,
  Toolbar,
  Writable,
  formatDate,
  muted,
} = ui;

const { useListState, Pagination, SortMenu, useColumns, ColumnsMenu } = listUi;

/**
 * Documentation, from the business's side.
 *
 * Two screens, because there are two jobs: connect a repository, and see what
 * came out of it. The writing happens in the repository — that is the whole
 * premise — so there is no editor here, and adding one would invite somebody
 * to make a change that the next sync silently discards.
 */

interface Connection {
  repository: string | null;
  branch: string;
  path: string;
  hasToken: boolean;
  autoSync: boolean;
  lastSyncAt: string | null;
  lastSyncStatus: string | null;
  lastSyncMessage: string | null;
  lastSyncProblems: string[];
}

interface Version {
  id: string;
  label: string;
  slug: string;
  banner: string;
  isDefault: boolean;
  /** The one being written, which the old-version banner points readers at. */
  isCurrent: boolean;
  /** The folder and branch its pages come from. Null means the site's own. */
  repositoryPath: string | null;
  repositoryBranch: string | null;
}

interface Locale {
  id: string;
  code: string;
  label: string;
  direction: string;
  isDefault: boolean;
  /** The folder its pages sit in, under the version's. */
  repositoryPath: string | null;
}

/** A link in the navbar; `items` makes it a dropdown. */
interface NavItem {
  label: string;
  href: string;
  position?: string;
}

interface FooterColumn {
  title: string;
  items: { label: string; href: string }[];
}

interface Site {
  title: string;
  tagline: string | null;
  logoUrl: string | null;
  faviconUrl: string | null;
  hostname: string | null;
  basePath: string;
  editUrlTemplate: string | null;
  sidebarAutoCollapse: boolean;
  primaryColor: string;
  fontFamily: string | null;
  defaultColorMode: string;
  colorModeSwitch: boolean;
  respectPrefersColorScheme: boolean;
  indexable: boolean;
  sidebarHideable: boolean;
  showBreadcrumbs: boolean;
  showLastUpdated: boolean;
  navbar: NavItem[];
  footer: FooterColumn[];
  footerCopyright: string | null;
  footerStyle: string;
  announcement: { id: string; content: string; closeable: boolean } | null;
}

interface Page {
  id: string;
  slug: string;
  title: string;
  sidebarLabel: string | null;
  description: string | null;
  body: string;
  categoryId: string | null;
  locale: string;
  tags: string[];
  keywords: string[];
  draft: boolean;
  unlisted: boolean;
  updatedAt: string;
}

/** A section in the sidebar, built from a directory in the repository. */
interface Category {
  id: string;
  label: string;
}

interface TestResult {
  ok: boolean;
  error?: string;
  account?: string | null;
  private?: boolean;
  defaultBranch?: string;
  files?: number;
}

/** Saving the repository stores its token, which the server gates on settings too. */
const CONNECTS = { docs: ["update"], settings: ["update"] };

function Settings() {
  const queryClient = useQueryClient();
  const { data, isLoading, error } = useQuery({
    queryKey: ["docs-connection"],
    queryFn: () =>
      api<{ connection: Connection | null }>("/api/docs/connection"),
  });

  const [repository, setRepository] = useState<string | null>(null);
  const [branch, setBranch] = useState<string | null>(null);
  const [path, setPath] = useState<string | null>(null);
  const [token, setToken] = useState("");
  const [test, setTest] = useState<TestResult | null>(null);

  const connection = data?.connection;
  // Null means "not edited yet", so the saved value shows until somebody
  // types. Defaulting the state to the saved value would freeze it at whatever
  // the first render happened to see.
  const repositoryValue = repository ?? connection?.repository ?? "";
  const branchValue = branch ?? connection?.branch ?? "main";
  const pathValue = path ?? connection?.path ?? "docs";

  const save = useMutation({
    mutationFn: () =>
      api("/api/docs/connection", {
        method: "PUT",
        body: JSON.stringify({
          repository: repositoryValue,
          branch: branchValue,
          path: pathValue,
          // Only sent when somebody typed one. An empty box means "leave the
          // token alone", never "remove it" — the screen cannot show the token
          // back, so it must not be able to erase it by accident either.
          ...(token.trim() === "" ? {} : { token: token.trim() }),
        }),
      }),
    onSuccess: () => {
      setToken("");
      setTest(null);
      queryClient.invalidateQueries({ queryKey: ["docs-connection"] });
    },
  });

  const runTest = useMutation({
    mutationFn: () =>
      api<TestResult>("/api/docs/connection/test", { method: "POST" }),
    onSuccess: (result) => setTest(result),
  });

  const sync = useMutation({
    mutationFn: () =>
      api<{ ok: boolean; error?: string; pages?: number; removed?: number }>(
        "/api/docs/sync",
        { method: "POST" },
      ),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ["docs-connection"] });
      queryClient.invalidateQueries({ queryKey: ["docs/pages"] });
      // A sync builds categories from the repository's directories too, and
      // the host caches queries for half a minute: without this, a page filed
      // in a brand-new section shows no section until the cache times out.
      queryClient.invalidateQueries({ queryKey: ["docs-categories"] });
    },
  });

  const removeToken = useMutation({
    mutationFn: () =>
      api("/api/docs/connection", {
        method: "PUT",
        body: JSON.stringify({
          repository: repositoryValue,
          branch: branchValue,
          path: pathValue,
          removeToken: true,
        }),
      }),
    onSuccess: () =>
      queryClient.invalidateQueries({ queryKey: ["docs-connection"] }),
  });

  if (isLoading) return <Loading />;
  if (error) return <ErrorNote error={error} />;

  return (
    <Page width="prose">
      <Card>
        <SectionHeading>Where your documentation lives</SectionHeading>
        <p style={muted}>
          Your pages are markdown files in your own repository, public or
          private. Write them there; this keeps the published site in step.
        </p>

        {/* The repository, branch, folder and token were typeable for a
            reader; they are saved on `docs:["update"]` and, because the
            token is a credential, `settings:["update"]`. */}
        <Writable needs={CONNECTS}>
          <Field
            label="Repository"
            hint="For example acme/handbook, or paste the GitHub URL."
          >
            <Input
              value={repositoryValue}
              placeholder="owner/name"
              onChange={(e) => setRepository(e.currentTarget.value)}
            />
          </Field>

          <Field label="Branch">
            <Input
              value={branchValue}
              onChange={(e) => setBranch(e.currentTarget.value)}
            />
          </Field>

          <Field
            label="Folder"
            hint="The directory the pages are in. Leave empty to use the whole repository."
          >
            <Input
              value={pathValue}
              placeholder="docs"
              onChange={(e) => setPath(e.currentTarget.value)}
            />
          </Field>

          <Field
            label="Access token"
            hint={
              connection?.hasToken
                ? "A token is saved. Leave this empty to keep it, or enter a new one to replace it."
                : "Only needed for a private repository. A fine-grained token with read access to contents is enough."
            }
          >
            <Input
              type="password"
              value={token}
              placeholder={connection?.hasToken ? "••••••••" : "ghp_…"}
              onChange={(e) => setToken(e.currentTarget.value)}
            />
          </Field>
        </Writable>

        <Toolbar>
          <Button
            needs={CONNECTS}
            onClick={() => save.mutate()}
            disabled={save.isPending}
          >
            {save.isPending ? "Saving…" : "Save"}
          </Button>
          <Button
            needs={{ docs: ["update"] }}
            variant="secondary"
            onClick={() => runTest.mutate()}
            disabled={runTest.isPending || !connection?.repository}
          >
            {runTest.isPending ? "Testing…" : "Test connection"}
          </Button>
          {connection?.hasToken ? (
            /*
              Asked, because the token is write-only from here on. It is shown
              as dots and GitHub shows it once, so nobody removing it has a
              copy to put back — and a private repository stops syncing the
              moment it goes.
            */
            <ConfirmButton
              needs={CONNECTS}
              variant="secondary"
              danger
              title="Remove the saved token?"
              message="A private repository stops syncing until a new token is saved, and this one cannot be shown again — you would generate a fresh one on GitHub."
              confirmLabel="Remove it"
              disabled={removeToken.isPending}
              onConfirm={() => removeToken.mutate()}
            >
              Remove token
            </ConfirmButton>
          ) : null}
        </Toolbar>
        {save.error ? <ErrorNote error={save.error} /> : null}
        {runTest.error ? <ErrorNote error={runTest.error} /> : null}
        {removeToken.error ? <ErrorNote error={removeToken.error} /> : null}
      </Card>

      {test ? (
        <Card>
          <SectionHeading level={3}>
            {test.ok ? "Connected" : "Not connected"}
          </SectionHeading>
          {test.ok ? (
            <p style={muted}>
              {test.private ? "Private" : "Public"} repository
              {test.account ? ` belonging to ${test.account}` : ""}. Default
              branch <code>{test.defaultBranch}</code>. Found{" "}
              <strong>{test.files}</strong> documentation{" "}
              {test.files === 1 ? "file" : "files"} at that folder.
            </p>
          ) : (
            <p>{test.error}</p>
          )}
        </Card>
      ) : null}

      <Card>
        <SectionHeading level={3}>Publishing</SectionHeading>
        <p style={muted}>
          {connection?.lastSyncAt
            ? `Last synced ${formatDate(connection.lastSyncAt)} — ${connection.lastSyncMessage ?? ""}`
            : "Not synced yet."}
        </p>
        <Toolbar>
          <Button
            needs={{ docs: ["update"] }}
            onClick={() => sync.mutate()}
            disabled={sync.isPending || !connection?.repository}
          >
            {sync.isPending ? "Syncing…" : "Sync now"}
          </Button>
        </Toolbar>
        {sync.error ? <ErrorNote error={sync.error} /> : null}
        {sync.data && !sync.data.ok ? <p>{sync.data.error}</p> : null}
        {sync.data?.ok ? (
          <p style={muted}>
            {sync.data.pages} pages published
            {sync.data.removed ? `, ${sync.data.removed} removed` : ""}.
          </p>
        ) : null}

        {connection?.lastSyncProblems?.length ? (
          <div className="mt-(--gap-stack)">
            <strong>Some files could not be used:</strong>
            <ul>
              {connection.lastSyncProblems.map((problem) => (
                <li key={problem} style={muted}>
                  {problem}
                </li>
              ))}
            </ul>
          </div>
        ) : null}
      </Card>
    </Page>
  );
}

/** What actually got published, which is the question after every sync. */
/**
 * What the sync made of the repository.
 *
 * There is deliberately no editor: the writing happens in the repository, and
 * a change made here would be discarded by the next sync without saying so.
 * What a writer needs instead is to see what their frontmatter produced —
 * which category a page landed in, whether it came through as a draft, what
 * the description will say in a search result — without opening the published
 * site and hunting for it.
 */
function Pages() {
  const [openId, setOpenId] = useState<string | null>(null);

  const site = useQuery({
    queryKey: ["docs-site"],
    queryFn: () =>
      api<{ site: Site | null; versions: Version[]; locales: Locale[] }>(
        "/api/docs/site",
      ),
  });

  /**
   * The shared list machinery: search and the version filter are decided by
   * the endpoint now, and the default order stays the sidebar's own —
   * "did my page land where I put it" is the question this screen answers.
   */
  const state = useListState({ sort: "position", order: "asc" });
  const {
    rows: pages,
    total,
    paginated,
    isLoading,
    error,
  } = listUi.useListQuery<Page>("docs/pages", state);

  /*
   * The title is fixed — it is the link into the page, and a list of pages
   * with no way into one is a report. The rest is somebody's own call: a site
   * with one section has a Section column that says the same thing on every
   * row, and a writer who publishes everything never reads State.
   */
  const columns = useColumns("docs-pages", [
    { field: "title", label: "Page", fixed: true },
    { field: "slug", label: "Address" },
    { field: "category", label: "Section" },
    { field: "state", label: "State" },
    { field: "updatedAt", label: "Updated" },
  ]);

  const categories = useQuery({
    queryKey: ["docs-categories"],
    queryFn: () => api<{ categories: Category[] }>("/api/docs/categories"),
  });

  if (isLoading) return <Loading />;
  if (error) return <ErrorNote error={error} />;

  if (total === 0 && !state.q && !state.hasFilters) {
    return (
      <Empty title="Nothing published yet">
        Connect a repository on the{" "}
        <a className="link" href="/docs-settings">
          Settings
        </a>{" "}
        page, then sync.
      </Empty>
    );
  }

  const categoryName = (id: string | null) =>
    categories.data?.categories.find((c) => c.id === id)?.label ?? null;

  const open = pages.find((page) => page.id === openId);
  if (open) {
    return (
      <PageDetail
        page={open}
        category={categoryName(open.categoryId)}
        onClose={() => setOpenId(null)}
      />
    );
  }

  const versions = site.data?.versions ?? [];

  return (
    <Page>
      <Toolbar>
        <Input
          value={state.q}
          placeholder="Search pages"
          aria-label="Search pages"
          onChange={(e) => state.setQ(e.currentTarget.value)}
        />
        {/* Only when there is a choice to make. A site with one version does
            not need a menu that always says the same thing. */}
        {versions.length > 1 ? (
          <Select
            value={state.filters.versionId ?? ""}
            aria-label="Version"
            onChange={(e) =>
              state.setFilter({ versionId: e.currentTarget.value || undefined })
            }
          >
            <option value="">Every version</option>
            {versions.map((version) => (
              <option key={version.id} value={version.id}>
                {version.label}
              </option>
            ))}
          </Select>
        ) : null}
        <SortMenu
          state={state}
          fields={[
            { field: "position", label: "Sidebar order", order: "asc" },
            { field: "title", label: "Title", order: "asc" },
            { field: "updatedAt", label: "Recently updated", order: "desc" },
          ]}
        />
        <ColumnsMenu state={columns} />
        <span style={muted}>
          {total} {total === 1 ? "page" : "pages"}
        </span>
      </Toolbar>

      {pages.length === 0 ? (
        <Empty title="Nothing matches">
          Try part of a page's title or its address.
        </Empty>
      ) : (
        <Table
          headers={[
            "Page",
            ...(columns.shown("slug") ? ["Address"] : []),
            ...(columns.shown("category") ? ["Section"] : []),
            ...(columns.shown("state") ? ["State"] : []),
            ...(columns.shown("updatedAt") ? ["Updated"] : []),
          ]}
        >
          {pages.map((page) => (
            <Row key={page.id}>
              <td>
                <button
                  type="button"
                  className="link text-left"
                  onClick={() => setOpenId(page.id)}
                >
                  {page.title}
                </button>
                {page.description ? (
                  <div className="text-xs" style={muted}>
                    {page.description}
                  </div>
                ) : null}
              </td>
              {columns.shown("slug") ? (
                <td>
                  <code>/{page.slug}</code>
                </td>
              ) : null}
              {columns.shown("category") ? (
                <td style={muted}>{categoryName(page.categoryId) ?? "—"}</td>
              ) : null}
              {columns.shown("state") ? (
                <td>
                  {page.draft
                    ? "Draft"
                    : page.unlisted
                      ? "Unlisted"
                      : "Published"}
                </td>
              ) : null}
              {columns.shown("updatedAt") ? (
                <td style={muted}>{formatDate(page.updatedAt)}</td>
              ) : null}
            </Row>
          ))}
        </Table>
      )}
      {paginated ? <Pagination state={state} total={total} /> : null}
    </Page>
  );
}

/**
 * One page, as the sync understood it.
 *
 * Everything here came out of the file's frontmatter, so this screen answers
 * the question a writer actually has — "did my frontmatter do what I meant" —
 * without publishing and looking. The body is rendered by the same code the
 * site uses, in a sandboxed frame: it is the customer's own content, but it is
 * being shown inside their admin session and nothing in it needs to run.
 */
function PageDetail({
  page,
  category,
  onClose,
}: {
  page: Page;
  category: string | null;
  onClose: () => void;
}) {
  const preview = useQuery({
    queryKey: ["docs-preview", page.id],
    queryFn: () =>
      api<{ html: string; usesMath: boolean; usesMermaid: boolean }>(
        "/api/docs/preview",
        { method: "POST", body: JSON.stringify({ body: page.body ?? "" }) },
      ),
  });

  const facts: [string, string | null][] = [
    ["Address", `/${page.slug}`],
    ["Section", category],
    ["Sidebar label", page.sidebarLabel],
    ["Description", page.description],
    ["Tags", page.tags?.length ? page.tags.join(", ") : null],
    ["Keywords", page.keywords?.length ? page.keywords.join(", ") : null],
    ["Language", page.locale],
    [
      "State",
      page.draft
        ? "Draft — not published"
        : page.unlisted
          ? "Unlisted — reachable, not in the sidebar"
          : "Published",
    ],
  ];

  return (
    <Page>
      <Card>
        <SectionHeading
          trailing={<Button onClick={onClose}>Back to pages</Button>}
        >
          {page.title}
        </SectionHeading>
        <Table headers={["From the frontmatter", "Value"]}>
          {facts
            .filter(([, value]) => value)
            .map(([label, value]) => (
              <Row key={label}>
                <td style={muted}>{label}</td>
                <td>{value}</td>
              </Row>
            ))}
        </Table>
      </Card>

      <Card>
        <SectionHeading level={3}>How it reads</SectionHeading>
        {preview.isLoading ? (
          <Loading />
        ) : preview.error ? (
          <ErrorNote error={preview.error} />
        ) : (
          <iframe
            title={`Preview of ${page.title}`}
            // No scripts, no forms, no navigation: this is rendered content
            // being shown inside somebody's admin session.
            sandbox=""
            className="h-[60vh] w-full rounded-md border border-line"
            /*
              The one style that is not a token and should not become one. The
              published site is light whatever the admin theme is, and this
              frame shows that site rather than this screen — inheriting the
              dark ground here would be a preview of a page nobody will see.
            */
            style={{ background: "#fff" }}
            srcDoc={preview.data?.html ?? ""}
          />
        )}
        {preview.data?.usesMermaid ? (
          <p style={muted}>
            This page draws a diagram, which the published site renders and this
            preview does not.
          </p>
        ) : null}
      </Card>
    </Page>
  );
}

/**
 * The site itself, and the versions and languages it is published in.
 *
 * All of this was database-only: somebody who set the module up could publish
 * their repository and then had no way to name the site, colour it, or add a
 * second version. The rules that keep a site readable — one default version,
 * one default language, neither able to reach zero — are enforced on the
 * server; this screen only has to say what happened when they bite.
 */
function Appearance() {
  const queryClient = useQueryClient();
  const { data, isLoading, error } = useQuery({
    queryKey: ["docs-site"],
    queryFn: () =>
      api<{ site: Site | null; versions: Version[]; locales: Locale[] }>(
        "/api/docs/site",
      ),
  });

  const [draft, setDraft] = useState<Partial<Site>>({});
  const [newVersion, setNewVersion] = useState({
    label: "",
    slug: "",
    repositoryPath: "",
  });
  const [newLocale, setNewLocale] = useState({
    code: "",
    label: "",
    repositoryPath: "",
  });

  const site = data?.site;
  const value = <K extends keyof Site>(key: K): Site[K] | undefined =>
    (draft[key] ?? site?.[key]) as Site[K] | undefined;

  const refresh = () => {
    queryClient.invalidateQueries({ queryKey: ["docs-site"] });
    setDraft({});
  };

  /** A row of checkboxes, since four cards want the same one. */
  const toggles = (rows: [keyof Site, string][]) => (
    <div className="mt-(--gap-toolbar) grid gap-(--gap-tight)">
      {rows.map(([key, label]) => (
        <label
          key={String(key)}
          className="flex items-center gap-(--gap-toolbar)"
        >
          <input
            type="checkbox"
            checked={Boolean(value(key))}
            onChange={(e) =>
              setDraft({ ...draft, [key]: e.currentTarget.checked })
            }
          />
          <span>{label}</span>
        </label>
      ))}
    </div>
  );

  /*
   * The navbar and the footer are lists inside one JSON column, so editing one
   * entry means writing the whole array back. Kept in the draft like every
   * other field, so one Save covers the lot and a half-finished link is not
   * live on somebody's documentation while they think about the next one.
   */
  const setNavbar = (at: number, patch: Partial<NavItem>) =>
    setDraft({
      ...draft,
      navbar: (value("navbar") ?? []).map((item, i) =>
        i === at ? { ...item, ...patch } : item,
      ),
    });

  const setFooter = (at: number, patch: Partial<FooterColumn>) =>
    setDraft({
      ...draft,
      footer: (value("footer") ?? []).map((column, i) =>
        i === at ? { ...column, ...patch } : column,
      ),
    });

  const setFooterItem = (
    column: number,
    at: number,
    patch: Partial<{ label: string; href: string }>,
  ) =>
    setFooter(column, {
      items: (value("footer") ?? [])[column]?.items.map((item, i) =>
        i === at ? { ...item, ...patch } : item,
      ),
    });

  const save = useMutation({
    mutationFn: () =>
      api("/api/docs/site", { method: "PUT", body: JSON.stringify(draft) }),
    onSuccess: refresh,
  });

  /*
   * The same door as `save`, because naming a site is what creates it. A
   * separate endpoint would be a second place deciding what a new site looks
   * like, and the two would drift.
   */
  const create = useMutation({
    mutationFn: () =>
      api("/api/docs/site", {
        method: "PUT",
        body: JSON.stringify({ title: "Documentation" }),
      }),
    onSuccess: refresh,
  });

  const addVersion = useMutation({
    mutationFn: () =>
      api("/api/docs/versions", {
        method: "POST",
        body: JSON.stringify(newVersion),
      }),
    onSuccess: () => {
      setNewVersion({ label: "", slug: "", repositoryPath: "" });
      refresh();
    },
  });

  const versionAction = useMutation({
    mutationFn: (input: { id: string; body?: Record<string, unknown> }) =>
      api(`/api/docs/versions/${input.id}`, {
        method: input.body ? "PATCH" : "DELETE",
        ...(input.body ? { body: JSON.stringify(input.body) } : {}),
      }),
    onSuccess: refresh,
  });

  const addLocale = useMutation({
    mutationFn: () =>
      api("/api/docs/locales", {
        method: "POST",
        body: JSON.stringify(newLocale),
      }),
    onSuccess: () => {
      setNewLocale({ code: "", label: "", repositoryPath: "" });
      refresh();
    },
  });

  const localeAction = useMutation({
    mutationFn: (input: { id: string; body?: Record<string, unknown> }) =>
      api(`/api/docs/locales/${input.id}`, {
        method: input.body ? "PATCH" : "DELETE",
        ...(input.body ? { body: JSON.stringify(input.body) } : {}),
      }),
    onSuccess: refresh,
  });

  if (isLoading) return <Loading />;
  if (error) return <ErrorNote error={error} />;
  if (!site) {
    /*
     * A button, not an instruction.
     *
     * This said "Connect a repository on the Settings page and sync once" — and
     * that screen refused, because every door into this module needed a site row
     * that nothing created. A business that turned the module on had all of its
     * screens and no way to begin. Naming the site is what makes it, so the
     * screen that names it is the one that offers to.
     */
    return (
      <Empty title="No documentation site yet">
        <p>
          A site holds everything you publish. Make one, then connect the
          repository your pages are written in.
        </p>
        <Button
          onClick={() => create.mutate()}
          disabled={create.isPending}
          needs={{ docs: ["update"] }}
        >
          {create.isPending ? "Creating…" : "Create a documentation site"}
        </Button>
        <ErrorNote error={create.error} />
      </Empty>
    );
  }

  return (
    <Page width="prose">
      {/* Every box on this screen was typeable for a reader; each change is
          saved on `docs:["update"]`, and the delete buttons keep their own. */}
      <Writable
        needs={{ docs: ["update"] }}
        className="flex flex-col gap-(--gap-stack)"
      >
        <Card>
          <SectionHeading>What the site is called</SectionHeading>
          <Field
            label="Title"
            hint="Shown in the navbar and in the browser tab."
          >
            <Input
              value={value("title") ?? ""}
              onChange={(e) =>
                setDraft({ ...draft, title: e.currentTarget.value })
              }
            />
          </Field>
          <Field
            label="Tagline"
            hint="One line under the title, and what a search result shows."
          >
            <Input
              value={value("tagline") ?? ""}
              onChange={(e) =>
                setDraft({ ...draft, tagline: e.currentTarget.value })
              }
            />
          </Field>
          <Field
            label="Logo"
            hint="A URL. Left empty, the title is shown as words."
          >
            <Input
              value={value("logoUrl") ?? ""}
              placeholder="https://example.com/logo.svg"
              onChange={(e) =>
                setDraft({ ...draft, logoUrl: e.currentTarget.value })
              }
            />
          </Field>
          <Field label="Favicon" hint="The small icon in a browser tab.">
            <Input
              value={value("faviconUrl") ?? ""}
              placeholder="https://example.com/favicon.ico"
              onChange={(e) =>
                setDraft({ ...draft, faviconUrl: e.currentTarget.value })
              }
            />
          </Field>
          <Field
            label="Font"
            hint="A font family already on the reader's device, e.g. Georgia, serif. Left empty, the system's own font is used. Never a URL — nothing is fetched to show this."
          >
            <Input
              value={value("fontFamily") ?? ""}
              placeholder="Georgia, serif"
              onChange={(e) =>
                setDraft({ ...draft, fontFamily: e.currentTarget.value })
              }
            />
          </Field>
          <Field
            label="Hostname"
            hint="Where the site answers, e.g. docs.example.com. Leave empty to serve it under this instance's own address."
          >
            <Input
              value={value("hostname") ?? ""}
              placeholder="docs.example.com"
              onChange={(e) =>
                setDraft({ ...draft, hostname: e.currentTarget.value })
              }
            />
          </Field>
          <Field
            label="Path"
            hint="The part of the address the site lives under. Every link on it is built from this."
          >
            <Input
              value={value("basePath") ?? ""}
              placeholder="/docs"
              onChange={(e) =>
                setDraft({ ...draft, basePath: e.currentTarget.value })
              }
            />
          </Field>
        </Card>

        <Card>
          <SectionHeading level={3}>Color</SectionHeading>
          <Field
            label="Accent color"
            hint="The whole theme is built from it — links, buttons, the sidebar's current page."
          >
            <div className="flex items-center gap-(--gap-toolbar)">
              <input
                type="color"
                className="h-9 w-12"
                aria-label="Accent color"
                value={value("primaryColor") ?? "#2e8555"}
                onChange={(e) =>
                  setDraft({ ...draft, primaryColor: e.currentTarget.value })
                }
              />
              <Input
                value={value("primaryColor") ?? ""}
                placeholder="#2e8555"
                aria-label="Accent color, as a hex code"
                onChange={(e) =>
                  setDraft({ ...draft, primaryColor: e.currentTarget.value })
                }
              />
            </div>
          </Field>
          <Field
            label="Opens in"
            hint="What a reader sees before they have chosen anything."
          >
            <Select
              value={value("defaultColorMode") ?? "light"}
              onChange={(e) =>
                setDraft({ ...draft, defaultColorMode: e.currentTarget.value })
              }
            >
              <option value="light">Light</option>
              <option value="dark">Dark</option>
            </Select>
          </Field>
          {toggles([
            ["colorModeSwitch", "Readers can switch between light and dark"],
            [
              "respectPrefersColorScheme",
              "Follow the reader's own system setting first",
            ],
          ])}
        </Card>

        <Card>
          <SectionHeading level={3}>Reading</SectionHeading>
          {toggles([
            ["sidebarHideable", "Readers can collapse the sidebar"],
            ["sidebarAutoCollapse", "Close other sections when one is opened"],
            ["showBreadcrumbs", "Show the trail above each page"],
            ["showLastUpdated", "Show when each page was last updated"],
            ["indexable", "Let search engines index it"],
          ])}

          <Field
            label="Edit this page"
            hint="A link at the foot of every page, for readers who can fix a typo. Use {path} where the page's address goes; empty means no link. https only."
          >
            <Input
              value={value("editUrlTemplate") ?? ""}
              placeholder="https://github.com/you/docs/edit/main/{path}.md"
              onChange={(e) =>
                setDraft({ ...draft, editUrlTemplate: e.currentTarget.value })
              }
            />
          </Field>
        </Card>

        <Card>
          <SectionHeading level={3}>Navbar</SectionHeading>
          <p style={muted}>
            The links across the top. Anything can be a path on this site —
            <code> /guides/start</code> — or a full address somewhere else.
          </p>
          <Table headers={["Label", "Link", "Side", ""]}>
            {(value("navbar") ?? []).map((item, i) => (
              // The list is the identity here: these rows have nothing else to
              // be keyed by, and a row moves only when somebody removes one.
              // biome-ignore lint/suspicious/noArrayIndexKey: position is the id
              <Row key={`nav-${i}`}>
                <td>
                  <Input
                    value={item.label}
                    aria-label={`Label of navbar link ${i + 1}`}
                    onChange={(e) =>
                      setNavbar(i, { label: e.currentTarget.value })
                    }
                  />
                </td>
                <td>
                  <Input
                    value={item.href}
                    aria-label={`Link of navbar item ${i + 1}`}
                    onChange={(e) =>
                      setNavbar(i, { href: e.currentTarget.value })
                    }
                  />
                </td>
                <td>
                  <Select
                    value={item.position ?? "left"}
                    aria-label={`Side of navbar item ${i + 1}`}
                    onChange={(e) =>
                      setNavbar(i, { position: e.currentTarget.value })
                    }
                  >
                    <option value="left">Left</option>
                    <option value="right">Right</option>
                  </Select>
                </td>
                <td>
                  <button
                    type="button"
                    className="link-danger"
                    onClick={() =>
                      setDraft({
                        ...draft,
                        navbar: (value("navbar") ?? []).filter(
                          (_, at) => at !== i,
                        ),
                      })
                    }
                  >
                    Remove
                  </button>
                </td>
              </Row>
            ))}
          </Table>
          <Toolbar>
            <Button
              onClick={() =>
                setDraft({
                  ...draft,
                  navbar: [
                    ...(value("navbar") ?? []),
                    { label: "", href: "", position: "left" },
                  ],
                })
              }
            >
              Add a link
            </Button>
          </Toolbar>
        </Card>

        <Card>
          <SectionHeading level={3}>Footer</SectionHeading>
          <Field label="Copyright" hint="The line at the bottom of every page.">
            <Input
              value={value("footerCopyright") ?? ""}
              placeholder={`© ${new Date().getFullYear()} Your business`}
              onChange={(e) =>
                setDraft({ ...draft, footerCopyright: e.currentTarget.value })
              }
            />
          </Field>
          <Field label="Style">
            <Select
              value={value("footerStyle") ?? "dark"}
              onChange={(e) =>
                setDraft({ ...draft, footerStyle: e.currentTarget.value })
              }
            >
              <option value="dark">Dark</option>
              <option value="light">Light</option>
            </Select>
          </Field>

          <p style={muted}>
            Columns of links, the way a documentation footer is usually built —
            one for the product, one for the community, one for everything else.
          </p>
          {(value("footer") ?? []).map((column, c) => (
            // biome-ignore lint/suspicious/noArrayIndexKey: position is the id
            <div key={`col-${c}`} className="mb-(--gap-stack)">
              <Field label={`Column ${c + 1}`}>
                <div className="flex gap-(--gap-toolbar)">
                  <Input
                    value={column.title}
                    aria-label={`Title of footer column ${c + 1}`}
                    onChange={(e) =>
                      setFooter(c, { title: e.currentTarget.value })
                    }
                  />
                  <button
                    type="button"
                    className="link-danger"
                    onClick={() =>
                      setDraft({
                        ...draft,
                        footer: (value("footer") ?? []).filter(
                          (_, at) => at !== c,
                        ),
                      })
                    }
                  >
                    Remove
                  </button>
                </div>
              </Field>
              {column.items.map((item, i) => (
                <div
                  // biome-ignore lint/suspicious/noArrayIndexKey: position is the id
                  key={`col-${c}-item-${i}`}
                  className="mt-(--gap-tight) flex gap-(--gap-toolbar)"
                >
                  <Input
                    value={item.label}
                    aria-label={`Label of link ${i + 1} in column ${c + 1}`}
                    onChange={(e) =>
                      setFooterItem(c, i, { label: e.currentTarget.value })
                    }
                  />
                  <Input
                    value={item.href}
                    aria-label={`Link ${i + 1} in column ${c + 1}`}
                    onChange={(e) =>
                      setFooterItem(c, i, { href: e.currentTarget.value })
                    }
                  />
                  <button
                    type="button"
                    className="link-danger"
                    onClick={() =>
                      setFooter(c, {
                        items: column.items.filter((_, at) => at !== i),
                      })
                    }
                  >
                    Remove
                  </button>
                </div>
              ))}
              <Toolbar>
                <Button
                  onClick={() =>
                    setFooter(c, {
                      items: [...column.items, { label: "", href: "" }],
                    })
                  }
                >
                  Add a link
                </Button>
              </Toolbar>
            </div>
          ))}
          <Toolbar>
            <Button
              onClick={() =>
                setDraft({
                  ...draft,
                  footer: [
                    ...(value("footer") ?? []),
                    { title: "", items: [] },
                  ],
                })
              }
            >
              Add a column
            </Button>
          </Toolbar>
        </Card>

        <Card>
          <SectionHeading level={3}>Announcement</SectionHeading>
          <p style={muted}>
            A strip across the top of every page. Use it for the thing everybody
            arriving needs to know — a release, an outage, a version that is no
            longer current — and take it down afterwards, because a banner that
            is always there is a banner nobody reads.
          </p>
          <Field label="Message" hint="Plain words. Leave empty for no banner.">
            <Input
              value={value("announcement")?.content ?? ""}
              onChange={(e) => {
                const content = e.currentTarget.value;
                setDraft({
                  ...draft,
                  announcement: content
                    ? {
                        // The id is what a reader's browser remembers having
                        // dismissed, so changing the words has to change it —
                        // otherwise the new message stays hidden from everybody
                        // who closed the old one.
                        id: `a-${content.length}-${content.slice(0, 12)}`,
                        content,
                        closeable: value("announcement")?.closeable ?? true,
                      }
                    : null,
                });
              }}
            />
          </Field>
          <label className="flex items-center gap-(--gap-toolbar)">
            <input
              type="checkbox"
              checked={value("announcement")?.closeable ?? true}
              disabled={!value("announcement")?.content}
              onChange={(e) => {
                const current = value("announcement");
                if (!current) return;
                setDraft({
                  ...draft,
                  announcement: {
                    ...current,
                    closeable: e.currentTarget.checked,
                  },
                });
              }}
            />
            <span>Readers can dismiss it</span>
          </label>
        </Card>

        <Card>
          <Toolbar>
            <Button
              needs={{ docs: ["update"] }}
              onClick={() => save.mutate()}
              disabled={save.isPending || Object.keys(draft).length === 0}
            >
              {save.isPending ? "Saving…" : "Save"}
            </Button>
          </Toolbar>
          {save.error ? <ErrorNote error={save.error} /> : null}
        </Card>

        <Card>
          <SectionHeading level={3}>Versions</SectionHeading>
          <p style={muted}>
            One is the default and is served at the root. An older one can carry
            a banner telling readers they are not looking at the current
            documentation, which is the whole reason to have versions at all.
          </p>
          <p style={muted}>
            The banner sends them to whichever version is marked{" "}
            <em>current</em>. That is usually the default, and is not when a
            project holds its default at a supported release while writing the
            next one.
          </p>
          <Table headers={["Version", "Address", "Source", "Banner", ""]}>
            {(data?.versions ?? []).map((version) => (
              <Row key={version.id}>
                <td>
                  {version.label}
                  {version.isDefault ? (
                    <span className="ml-(--gap-toolbar)" style={muted}>
                      default
                    </span>
                  ) : null}
                  {version.isCurrent ? (
                    <span className="ml-(--gap-toolbar)" style={muted}>
                      current
                    </span>
                  ) : null}
                </td>
                <td>
                  <code>/{version.slug || ""}</code>
                </td>
                {/*
                 * Which folder in the repository fills this version.
                 *
                 * Empty means the site's own, which is right for the only
                 * version a site has. A second version left empty would read
                 * the same files and become the same pages under a different
                 * label, so the placeholder asks for one.
                 */}
                <td>
                  <Input
                    className="w-40"
                    needs={{ docs: ["update"] }}
                    aria-label={`Source folder for ${version.label}`}
                    defaultValue={version.repositoryPath ?? ""}
                    placeholder={
                      version.isDefault ? "the site's own" : "docs/v1"
                    }
                    onBlur={(e) => {
                      const next = e.currentTarget.value.trim();
                      if (next === (version.repositoryPath ?? "")) return;
                      versionAction.mutate({
                        id: version.id,
                        body: { repositoryPath: next },
                      });
                    }}
                  />
                </td>
                <td>{version.banner === "none" ? "—" : version.banner}</td>
                <td className="text-right">
                  {version.isCurrent ? null : (
                    <>
                      <button
                        type="button"
                        className="link-muted"
                        onClick={() =>
                          versionAction.mutate({
                            id: version.id,
                            body: { isCurrent: true },
                          })
                        }
                      >
                        Mark current
                      </button>{" "}
                    </>
                  )}
                  {version.isDefault ? null : (
                    <>
                      <button
                        type="button"
                        className="link-muted"
                        onClick={() =>
                          versionAction.mutate({
                            id: version.id,
                            body: { isDefault: true },
                          })
                        }
                      >
                        Make default
                      </button>{" "}
                      <button
                        type="button"
                        className="link-danger"
                        onClick={() => versionAction.mutate({ id: version.id })}
                      >
                        Delete
                      </button>
                    </>
                  )}
                </td>
              </Row>
            ))}
          </Table>
          <Toolbar>
            <Input
              value={newVersion.label}
              className="w-32"
              placeholder="2.0"
              aria-label="Name of the new version"
              onChange={(e) =>
                setNewVersion({ ...newVersion, label: e.currentTarget.value })
              }
            />
            <Input
              value={newVersion.slug}
              className="w-48"
              placeholder="address, e.g. 2.0"
              aria-label="Address of the new version"
              onChange={(e) =>
                setNewVersion({ ...newVersion, slug: e.currentTarget.value })
              }
            />
            <Input
              value={newVersion.repositoryPath}
              className="w-48"
              placeholder="folder, e.g. docs/v2"
              aria-label="Source folder for the new version"
              onChange={(e) =>
                setNewVersion({
                  ...newVersion,
                  repositoryPath: e.currentTarget.value,
                })
              }
            />
            <Button
              needs={{ docs: ["update"] }}
              onClick={() => addVersion.mutate()}
              disabled={!newVersion.label.trim() || addVersion.isPending}
            >
              Add version
            </Button>
          </Toolbar>
          {addVersion.error ? <ErrorNote error={addVersion.error} /> : null}
          {versionAction.error ? (
            <ErrorNote error={versionAction.error} />
          ) : null}
        </Card>

        <Card>
          <SectionHeading level={3}>Languages</SectionHeading>
          <p style={muted}>
            A page belongs to a language. Point one at a folder in the
            repository and the sync fills it from there; it does not translate
            anything by itself.
          </p>
          <Table headers={["Language", "Code", "Folder", "Reads", ""]}>
            {(data?.locales ?? []).map((locale) => (
              <Row key={locale.id}>
                <td>
                  {locale.label}
                  {locale.isDefault ? (
                    <span className="ml-(--gap-toolbar)" style={muted}>
                      default
                    </span>
                  ) : null}
                </td>
                <td>
                  <code>{locale.code}</code>
                </td>
                {/*
                 * The folder this language's pages sit in, under the version's.
                 *
                 * Empty means the top of it, which is where the language the
                 * repository is written in lives. A second language left empty
                 * reads the same files as the first, so the placeholder asks.
                 */}
                <td>
                  <Input
                    className="w-32"
                    needs={{ docs: ["update"] }}
                    aria-label={`Source folder for ${locale.label}`}
                    defaultValue={locale.repositoryPath ?? ""}
                    placeholder={locale.isDefault ? "the top" : locale.code}
                    onBlur={(e) => {
                      const next = e.currentTarget.value.trim();
                      if (next === (locale.repositoryPath ?? "")) return;
                      localeAction.mutate({
                        id: locale.id,
                        body: { repositoryPath: next },
                      });
                    }}
                  />
                </td>
                <td>
                  {/* Arabic, Hebrew, Persian and Urdu run the other way, and a
                    page served the wrong way round is unreadable rather than
                    untidy. */}
                  <Select
                    needs={{ docs: ["update"] }}
                    aria-label={`Which way ${locale.label} reads`}
                    value={locale.direction === "rtl" ? "rtl" : "ltr"}
                    onChange={(e) =>
                      localeAction.mutate({
                        id: locale.id,
                        body: { direction: e.currentTarget.value },
                      })
                    }
                  >
                    <option value="ltr">Left to right</option>
                    <option value="rtl">Right to left</option>
                  </Select>
                </td>
                <td className="text-right">
                  {locale.isDefault ? null : (
                    <>
                      {/*
                      One mutation, two routes: with a body it patches and
                      asks for `update`, without one it deletes and asks for
                      `delete`. So each control says its own, rather than
                      both taking the stricter of the two and locking an
                      editor out of a setting they may change.
                    */}
                      <MenuItem
                        needs={{ docs: ["update"] }}
                        className="link-muted"
                        onClick={() =>
                          localeAction.mutate({
                            id: locale.id,
                            body: { isDefault: true },
                          })
                        }
                      >
                        Make default
                      </MenuItem>{" "}
                      <ConfirmButton
                        title="Delete this language?"
                        message={`Every page translated into ${locale.code} goes with it. The pages in the default language are untouched.`}
                        confirmLabel="Delete it"
                        danger
                        needs={{ docs: ["delete"] }}
                        className="link-danger"
                        onConfirm={() => localeAction.mutate({ id: locale.id })}
                      >
                        Delete
                      </ConfirmButton>
                    </>
                  )}
                </td>
              </Row>
            ))}
          </Table>
          <Toolbar>
            <Input
              value={newLocale.code}
              className="w-32"
              placeholder="pt-br"
              aria-label="Code of the new language"
              onChange={(e) =>
                setNewLocale({ ...newLocale, code: e.currentTarget.value })
              }
            />
            <Input
              value={newLocale.label}
              className="w-48"
              placeholder="Português"
              aria-label="Name of the new language"
              onChange={(e) =>
                setNewLocale({ ...newLocale, label: e.currentTarget.value })
              }
            />
            <Input
              value={newLocale.repositoryPath}
              className="w-32"
              placeholder="folder, e.g. pt-br"
              aria-label="Source folder for the new language"
              onChange={(e) =>
                setNewLocale({
                  ...newLocale,
                  repositoryPath: e.currentTarget.value,
                })
              }
            />
            <Button
              needs={{ docs: ["update"] }}
              onClick={() => addLocale.mutate()}
              disabled={!newLocale.code.trim() || addLocale.isPending}
            >
              Add language
            </Button>
          </Toolbar>
          {addLocale.error ? <ErrorNote error={addLocale.error} /> : null}
          {localeAction.error ? <ErrorNote error={localeAction.error} /> : null}
        </Card>
      </Writable>
    </Page>
  );
}

registerScreen("documentation", Pages);
registerScreen("docs-site", Appearance);
registerScreen("docs-pages", Pages);
registerScreen("docs-settings", Settings);
