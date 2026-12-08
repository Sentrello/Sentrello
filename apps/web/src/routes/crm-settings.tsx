import { CRM_RESOURCE, WEBHOOK_ENTITIES } from "@sentrello/module-crm/entities";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { api, hasModule, may } from "../lib/api";
import type { CustomField } from "../lib/crm-settings";
import { CustomFieldEditor } from "../lib/custom-fields";
import { TAG_COLOURS } from "../lib/tags";

/** What a CRM field can be attached to, in the order they are offered. */
const CRM_SUBJECTS = [
  { value: "contact", label: "Contacts" },
  { value: "company", label: "Companies" },
  { value: "deal", label: "Deals" },
];

import {
  Button,
  Card,
  ConfirmButton,
  ErrorNote,
  Field,
  Input,
  Loading,
  muted,
  Page,
  REFUSED,
  SectionHeading,
  Toolbar,
} from "../lib/ui";

/** What the server asks of every change on this screen but a tag's. */
const CHANGES_SETTINGS = { crm: ["update"], settings: ["update"] };

/**
 * The CRM's own settings: the pipeline, and the labels the business uses.
 *
 * The deal stages were a five-item constant in this file's neighbour, which
 * meant every business ran a process somebody else picked. A roofer's pipeline
 * is quote → measured → scheduled; a consultancy's is nothing like it.
 */

interface Settings {
  dealStages: { id: string; label: string }[];
  taskTypes: string[];
  contactStatuses: { id: string; label: string; color: string }[];
  dealCategories: string[];
  companySectors: string[];
  /** Which stages mean the deal came off, and which mean it did not. */
  wonStages: string[];
  lostStages: string[];
  /** The fields this business added for itself. */
  customFields: CustomField[];
  usingDefaults: boolean;
}

interface Tag {
  id: string;
  name: string;
  color: string;
}

/** Muted enough to read against, distinct enough to scan by. */

export function CrmSettings() {
  const qc = useQueryClient();

  const settings = useQuery({
    queryKey: ["crm-settings"],
    queryFn: () => api<Settings>("/api/crm/settings"),
  });
  const tags = useQuery({
    queryKey: ["tags"],
    queryFn: () => api<{ tags: Tag[] }>("/api/tags"),
  });

  /**
   * Held locally while being edited, saved on a press.
   *
   * A pipeline is rearranged in several moves — rename one, add another, drag
   * a third — and saving each keystroke would mean a half-renamed stage
   * reaching the board somebody else is looking at.
   */
  const [stages, setStages] = useState<Settings["dealStages"] | null>(null);
  const [types, setTypes] = useState<string[] | null>(null);
  const [statuses, setStatuses] = useState<Settings["contactStatuses"] | null>(
    null,
  );
  const [categories, setCategories] = useState<string[] | null>(null);
  const [sectors, setSectors] = useState<string[] | null>(null);
  const [won, setWon] = useState<string[] | null>(null);
  const [lost, setLost] = useState<string[] | null>(null);
  const [fields, setFields] = useState<CustomField[] | null>(null);

  const [newTag, setNewTag] = useState("");

  const save = useMutation({
    mutationFn: async (
      body: Omit<Settings, "usingDefaults" | "customFields">,
    ) => {
      /*
       * The fields save first, through the route `pro-core` registers, and
       * the settings route does not write them. First, so a refused
       * definition stops the whole save while the screen still holds
       * everything typed.
       */
      const customFields =
        fields !== null
          ? (
              await api<{ customFields: CustomField[] }>(
                "/api/crm/custom-fields",
                {
                  method: "PUT",
                  body: JSON.stringify({ customFields: fields }),
                },
              )
            ).customFields
          : (settings.data?.customFields ?? []);
      const saved = await api<Settings>("/api/crm/settings", {
        method: "PUT",
        body: JSON.stringify(body),
      });
      return { ...saved, customFields };
    },
    onSuccess: (saved) => {
      setStages(null);
      setTypes(null);
      setStatuses(null);
      setCategories(null);
      setSectors(null);
      setWon(null);
      setLost(null);
      setFields(null);
      qc.setQueryData(["crm-settings"], saved);
      // The board, the lists and the filters all draw themselves from these.
      qc.invalidateQueries({ queryKey: ["deals"] });
      qc.invalidateQueries({ queryKey: ["contacts"] });
      qc.invalidateQueries({ queryKey: ["companies"] });
    },
  });

  const addTag = useMutation({
    mutationFn: (name: string) =>
      api("/api/tags", {
        method: "POST",
        body: JSON.stringify({
          name,
          color:
            TAG_COLOURS[(tags.data?.tags.length ?? 0) % TAG_COLOURS.length],
        }),
      }),
    onSuccess: () => {
      setNewTag("");
      qc.invalidateQueries({ queryKey: ["tags"] });
    },
  });

  const recolour = useMutation({
    mutationFn: ({ id, color }: { id: string; color: string }) =>
      api(`/api/tags/${id}`, {
        method: "PATCH",
        body: JSON.stringify({ color }),
      }),
    onSuccess: () => qc.invalidateQueries({ queryKey: ["tags"] }),
  });

  const removeTag = useMutation({
    mutationFn: (id: string) =>
      api<{ removedFrom: number }>(`/api/crm/tags/${id}`, { method: "DELETE" }),
    onSuccess: () => qc.invalidateQueries({ queryKey: ["tags"] }),
  });

  if (settings.isLoading) return <Loading />;
  if (settings.error) return <ErrorNote error={settings.error} />;
  if (!settings.data) return null;

  const current = stages ?? settings.data.dealStages;
  const currentTypes = types ?? settings.data.taskTypes;
  const currentStatuses = statuses ?? settings.data.contactStatuses;
  const currentCategories = categories ?? settings.data.dealCategories;
  const currentSectors = sectors ?? settings.data.companySectors;
  const currentWon = won ?? settings.data.wonStages;
  const currentLost = lost ?? settings.data.lostStages;
  const dirty =
    stages !== null ||
    types !== null ||
    statuses !== null ||
    categories !== null ||
    sectors !== null ||
    won !== null ||
    lost !== null ||
    fields !== null;

  /** Everything the screen is holding, as the server wants it. */
  const pending = {
    dealStages: current,
    taskTypes: currentTypes,
    contactStatuses: currentStatuses,
    dealCategories: currentCategories,
    companySectors: currentSectors,
    // A stage that has been renamed away cannot still be an outcome.
    wonStages: currentWon.filter((id) => current.some((s) => s.id === id)),
    lostStages: currentLost.filter((id) => current.some((s) => s.id === id)),
  };

  const move = (index: number, by: number) => {
    const next = [...current];
    const target = index + by;
    if (target < 0 || target >= next.length) return;
    const [row] = next.splice(index, 1);
    if (row) next.splice(target, 0, row);
    setStages(next);
  };

  /*
   * Everything Save writes needs both grants, and the boxes said nothing of
   * it: a member of staff renamed a stage, reordered the pipeline, and learned
   * at the Save button that none of it could be kept. Read-only from the
   * start instead. A disabled fieldset turns off every box and button inside
   * it, so a control added to these cards later is covered too.
   */
  const mayChange = may("crm", "update") && may("settings", "update");
  const mayTag = may("crm", "create") || may("crm", "update");

  return (
    <Page width="prose">
      {mayChange ? null : (
        <p className="text-sm" style={muted}>
          Your role can read these settings but not change them.
          {/*
           * Tags are the one card here the sentence is not true of. They are
           * CRM records under the CRM's own verbs, like the contacts they
           * sit on, so a member of staff who can add a contact can add a tag
           * — and was told at the top of the screen that they could not.
           */}
          {mayTag
            ? " Tags are the exception: yours to add and recolour."
            : null}
        </p>
      )}
      <fieldset
        disabled={!mayChange}
        className="m-0 flex min-w-0 flex-col gap-(--gap-stack) border-0 p-0"
      >
        <Card>
          <SectionHeading
            trailing={
              settings.data.usingDefaults && !dirty ? (
                <span className="text-xs" style={muted}>
                  using the defaults
                </span>
              ) : null
            }
          >
            Your pipeline
          </SectionHeading>
          <p className="mb-3 text-sm" style={muted}>
            The columns on the deals board, left to right. Rename them to match
            what you actually do — a stage keeps its deals when you rename it.
          </p>

          <ul className="flex flex-col gap-(--gap-toolbar)">
            {current.map((stage, index) => (
              <li
                key={stage.id}
                className="flex items-center gap-(--gap-toolbar)"
              >
                <Input
                  value={stage.label}
                  /*
                   * A row of identical boxes is unusable with a screen reader
                   * without this: every one announces as "edit text", and the
                   * only thing distinguishing them is a visual position.
                   */
                  aria-label={`Stage ${index + 1} name`}
                  onChange={(e) => {
                    const next = [...current];
                    next[index] = { ...stage, label: e.target.value };
                    setStages(next);
                  }}
                />
                <button
                  type="button"
                  className="px-1 text-sm link-muted"
                  aria-label={`Move ${stage.label || "this stage"} earlier`}
                  disabled={index === 0}
                  onClick={() => move(index, -1)}
                >
                  ↑
                </button>
                <button
                  type="button"
                  className="px-1 text-sm link-muted"
                  aria-label={`Move ${stage.label || "this stage"} later`}
                  disabled={index === current.length - 1}
                  onClick={() => move(index, 1)}
                >
                  ↓
                </button>
                <button
                  type="button"
                  className="px-1 text-sm link-muted"
                  aria-label={`Remove the ${stage.label || "unnamed"} stage`}
                  disabled={current.length === 1}
                  onClick={() =>
                    setStages(current.filter((_, i) => i !== index))
                  }
                >
                  Remove
                </button>
              </li>
            ))}
          </ul>

          <Toolbar className="mt-2">
            <Button
              variant="secondary"
              onClick={() =>
                setStages([...current, { id: "", label: "New stage" }])
              }
            >
              Add a stage
            </Button>
          </Toolbar>
        </Card>

        <Card>
          <SectionHeading>Task types</SectionHeading>
          <p className="mb-3 text-sm" style={muted}>
            What a task can be: a call, a site visit, whatever you log.
          </p>
          <Toolbar>
            {currentTypes.map((type, index) => (
              <span
                // By position, not by text: keyed by its own text, the row was
                // a new row after every keystroke and the box lost focus.
                // biome-ignore lint/suspicious/noArrayIndexKey: types are bare strings
                key={index}
                className="flex min-w-0 flex-wrap items-center gap-(--gap-tight)"
              >
                <Input
                  value={type}
                  // `max-w-full` as well as a width: at 320 the fixed 9rem plus
                  // the remove beside it came to more than the card, and a
                  // fixed width cannot give any of it back.
                  className="w-36 max-w-full"
                  // A row of identical boxes announces as "edit text" over and
                  // over; the position on screen is the only thing telling them
                  // apart, and that is what a screen reader user does not have.
                  aria-label={`Task type ${index + 1}`}
                  onChange={(e) => {
                    const next = [...currentTypes];
                    next[index] = e.target.value;
                    setTypes(next);
                  }}
                />
                {/*
                A cross is a picture, not a name. Twenty-four buttons on this
                screen were called "×" and nothing else — "times, button" to
                a screen reader, and unsayable to anybody driving by voice,
                who has to name the control they want.
              */}
                <button
                  type="button"
                  className="text-sm link-muted"
                  disabled={currentTypes.length === 1}
                  aria-label={`Remove the ${type || "unnamed"} task type`}
                  onClick={() =>
                    setTypes(currentTypes.filter((_, i) => i !== index))
                  }
                >
                  ×
                </button>
              </span>
            ))}
            <Button
              variant="secondary"
              aria-label="Add a task type"
              onClick={() => setTypes([...currentTypes, "visit"])}
            >
              Add
            </Button>
          </Toolbar>
        </Card>

        {/*
        Which stages mean the work came off.

        Data rather than a hard-coded "won": a business whose last stage is
        "Installed" still needs its dashboard to count that as money in, and
        the chart of won against lost is unanswerable without knowing which
        is which.
      */}
        <Card>
          <SectionHeading>What counts as won and lost</SectionHeading>
          <p className="mb-3 text-sm" style={muted}>
            The dashboard chart and the pipeline totals read these.
          </p>
          <div className="flex flex-col gap-(--gap-tight)">
            {current.map((stage) => (
              <div
                key={stage.id}
                className="flex items-center gap-(--gap-toolbar) text-sm"
              >
                <span className="w-40 truncate">{stage.label}</span>
                {(
                  [
                    ["Won", currentWon, setWon],
                    ["Lost", currentLost, setLost],
                  ] as const
                ).map(([label, list, set]) => (
                  <label
                    key={label}
                    className="flex items-center gap-(--gap-tight)"
                  >
                    {/* One pair per stage, so "Won" names five checkboxes
                      and so does "Lost". The stage is at the start of the
                      row for anybody looking. */}
                    <input
                      type="checkbox"
                      aria-label={`${stage.label || "This stage"} counts as ${label.toLowerCase()}`}
                      checked={list.includes(stage.id)}
                      onChange={(e) =>
                        // A stage cannot be both. Ticking one unticks the other,
                        // because "won and lost" is not a state a deal can be in
                        // and a chart built on it would double-count the money.
                        set(
                          e.target.checked
                            ? [...list, stage.id]
                            : list.filter((id) => id !== stage.id),
                        )
                      }
                    />
                    {label}
                  </label>
                ))}
              </div>
            ))}
          </div>
        </Card>

        <Card>
          <SectionHeading>Contact statuses</SectionHeading>
          <p className="mb-3 text-sm" style={muted}>
            How warm a relationship is, coldest first. The order here is the
            order the filter offers them in.
          </p>
          <div className="flex flex-col gap-(--gap-toolbar)">
            {currentStatuses.map((status, index) => (
              <div
                key={status.id}
                /*
                Wrapping, because three fixed widths in a row do not fit a
                narrow card: a colour swatch, a name field and the remove
                came to 270 pixels inside 170, and the remove hung off the
                edge of the page. The field gives what it can and the
                remove drops below when it must.
              */
                className="flex flex-wrap items-center gap-(--gap-toolbar)"
              >
                {/* A colour picker, because these are read as dots in a list of
                  two hundred contacts rather than read as words. */}
                <input
                  type="color"
                  value={status.color}
                  aria-label={`Color for ${status.label}`}
                  className="h-8 w-10 rounded border border-line"
                  onChange={(e) => {
                    const next = [...currentStatuses];
                    next[index] = { ...status, color: e.target.value };
                    setStatuses(next);
                  }}
                />
                <Input
                  value={status.label}
                  className="w-48"
                  aria-label={`Name for ${status.label}`}
                  onChange={(e) => {
                    const next = [...currentStatuses];
                    next[index] = { ...status, label: e.target.value };
                    setStatuses(next);
                  }}
                />
                <button
                  type="button"
                  className="text-sm link-muted"
                  disabled={currentStatuses.length === 1}
                  aria-label={`Remove the ${status.label || "unnamed"} status`}
                  onClick={() =>
                    setStatuses(currentStatuses.filter((_, i) => i !== index))
                  }
                >
                  ×
                </button>
              </div>
            ))}
            <Button
              variant="secondary"
              onClick={() =>
                setStatuses([
                  ...currentStatuses,
                  { id: "", label: "New status", color: "#94a3b8" },
                ])
              }
            >
              Add a status
            </Button>
          </div>
        </Card>

        <WordList
          title="Deal categories"
          hint="What kind of work a deal is. Offered on the board's filter."
          values={currentCategories}
          placeholder="Maintenance"
          onChange={setCategories}
        />

        <WordList
          title="Company sectors"
          hint="The industries you sell into. Offered on the companies filter."
          values={currentSectors}
          placeholder="Construction"
          onChange={setSectors}
        />
      </fieldset>

      {dirty ? (
        <Card>
          <Toolbar>
            <Button
              needs={CHANGES_SETTINGS}
              onClick={() => save.mutate(pending)}
              disabled={save.isPending}
            >
              {save.isPending ? "Saving…" : "Save changes"}
            </Button>
            <Button
              variant="secondary"
              onClick={() => {
                setStages(null);
                setTypes(null);
                setStatuses(null);
                setCategories(null);
                setSectors(null);
                setWon(null);
                setLost(null);
                setFields(null);
              }}
            >
              Discard
            </Button>
          </Toolbar>
          {save.error ? <ErrorNote error={save.error} /> : null}
        </Card>
      ) : null}

      <Card>
        <SectionHeading>Tags</SectionHeading>
        <p className="mb-3 text-sm" style={muted}>
          Labels you put on contacts. Deleting one takes it off everybody who
          has it.
        </p>

        {tags.error ? (
          /*
           * Above "No tags yet", where the empty branch would otherwise
           * answer for a list nobody managed to read. This is the screen
           * where tags are made, so somebody who believes that sentence
           * types the eight they already have in again.
           */
          <div className="mb-3">
            <ErrorNote error={tags.error} />
          </div>
        ) : tags.data?.tags.length ? (
          <ul className="mb-3 flex flex-col gap-(--gap-tight)">
            {tags.data.tags.map((tag) => (
              <li
                key={tag.id}
                /*
                  Wrapping, like the three rows above it. A dot, a name, a
                  row of eight colour swatches and a remove come to 460
                  pixels of fixed width, and only the name can give — so on
                  a phone the swatches and the remove went off the edge.
                */
                className="flex flex-wrap items-center gap-(--gap-toolbar) border-t py-2 first:border-0 border-line"
              >
                <span
                  aria-hidden="true"
                  className="size-3 shrink-0 rounded-full"
                  style={{ background: tag.color }}
                />
                <span className="flex-1 text-sm">{tag.name}</span>
                <span className="flex flex-wrap gap-(--gap-tight)">
                  {TAG_COLOURS.map((colour) => (
                    <button
                      key={colour}
                      type="button"
                      // Named per colour rather than per tag: eight buttons
                      // all announced "Colour Retainer" say nothing about
                      // which one you are on.
                      aria-label={`${colour} for ${tag.name}`}
                      aria-pressed={colour === tag.color}
                      /*
                       * The dot stays 16px and the target around it is 24.
                       *
                       * WCAG 2.2 asks 24px, and a 16px circle is something you
                       * can see and cannot reliably hit — which is most of the
                       * point for somebody whose hands are not steady. Making
                       * the dot itself bigger would have changed the design;
                       * this changes only what a finger has to find.
                       */
                      className="grid size-6 place-items-center rounded-full"
                      // A bare swatch with no kit primitive to hang `needs`
                      // on, so it asks directly — the same way the compliance
                      // screen's checkboxes do. It recolours a tag, which is
                      // a write, and it was open to anybody who could read.
                      disabled={!may("crm", "update")}
                      title={may("crm", "update") ? undefined : REFUSED}
                      onClick={() =>
                        recolour.mutate({ id: tag.id, color: colour })
                      }
                    >
                      <span
                        aria-hidden="true"
                        className="block size-4 rounded-full border"
                        style={{
                          background: colour,
                          borderColor:
                            colour === tag.color
                              ? "var(--text)"
                              : "transparent",
                        }}
                      />
                    </button>
                  ))}
                </span>
                {/* Named by tag: eight tags is eight controls saying
                    "Delete", and the swatch beside them says nothing to a
                    screen reader. */}
                <ConfirmButton
                  label={`Delete the ${tag.name} tag`}
                  title={`Delete the ${tag.name} tag?`}
                  message="It comes off every contact carrying it, and this screen is the only place it can be typed back in. Nobody's contacts are touched otherwise."
                  confirmLabel="Delete it"
                  danger
                  className="text-sm link-muted"
                  needs={{ crm: ["delete"] }}
                  onConfirm={() => removeTag.mutate(tag.id)}
                >
                  Delete
                </ConfirmButton>
              </li>
            ))}
          </ul>
        ) : (
          <p className="mb-3 text-sm" style={muted}>
            No tags yet.
          </p>
        )}

        <Field label="Add a tag">
          <Toolbar>
            <Input
              value={newTag}
              placeholder="Repeat customer"
              // And the box itself: live above a dead button, it took a
              // name nobody could keep.
              needs={{ crm: ["create"] }}
              onChange={(e) => setNewTag(e.target.value)}
              // The same question the button beside it asks. Enter was a way
              // round it: the button carried `needs` and the shortcut carried
              // nothing, so a policy that refused the press let the keystroke
              // through.
              onKeyDown={(e) => {
                if (!may("crm", "create")) return;
                if (e.key === "Enter" && newTag.trim()) {
                  e.preventDefault();
                  addTag.mutate(newTag.trim());
                }
              }}
            />
            <Button
              needs={{ crm: ["create"] }}
              aria-label="Add a tag"
              onClick={() => addTag.mutate(newTag.trim())}
              disabled={!newTag.trim() || addTag.isPending}
            >
              Add
            </Button>
          </Toolbar>
        </Field>
        {addTag.error ? <ErrorNote error={addTag.error} /> : null}
        {recolour.error ? <ErrorNote error={recolour.error} /> : null}
        {removeTag.error ? <ErrorNote error={removeTag.error} /> : null}
      </Card>

      {/* The editor saves through `pro-core`. Without it, whatever a business
          already defined stays on screen and stays readable, but the editor
          is not offered: a form that cannot save is worse than one that is
          not there. */}
      {hasModule("pro-core") ? (
        <CustomFieldEditor
          needs={CHANGES_SETTINGS}
          subjects={CRM_SUBJECTS}
          fields={fields ?? settings.data.customFields ?? []}
          onChange={setFields}
        />
      ) : (settings.data.customFields ?? []).length > 0 ? (
        <Card>
          <SectionHeading>Custom fields</SectionHeading>
          <ul className="text-sm" style={muted}>
            {(settings.data.customFields ?? []).map((f) => (
              <li key={f.id}>
                {f.label} — {f.type}, on {f.appliesTo}s
              </li>
            ))}
          </ul>
          <p className="mt-2 text-sm" style={muted}>
            These are still in use and still readable. You can't change them or
            add another right now, because the module that edits them isn't
            running.
          </p>
        </Card>
      ) : null}

      {/* Both send the business's records somewhere, or let somewhere write
          into them: an administrator's call, and the server refuses anyone
          else, so they are not offered to anyone else. */}
      {may("settings", "update") ? (
        <>
          <EmailCapture />
          <Webhooks />
        </>
      ) : null}
    </Page>
  );
}

/**
 * Telling the business's own systems when a record changes.
 *
 * An endpoint is a URL somebody types, a choice of which records it hears
 * about, and a signing secret shown exactly once — the receiver keeps it to
 * verify our signature, so it is never shown again. The delivery log lives
 * here too, because a webhook a business cannot see failing is one they
 * discover from their own missing data.
 */
function Webhooks() {
  const qc = useQueryClient();
  const [url, setUrl] = useState("");
  const [entities, setEntities] = useState<string[]>([
    "contact",
    "company",
    "deal",
  ]);
  const [allowInsecure, setAllowInsecure] = useState(false);
  const [issued, setIssued] = useState<string | null>(null);
  const [showingLog, setShowingLog] = useState<string | null>(null);

  interface Webhook {
    id: string;
    url: string;
    entities: string[];
    createdAt: string;
  }

  const hooks = useQuery({
    queryKey: ["crm-webhooks"],
    queryFn: () => api<{ webhooks: Webhook[] }>("/api/crm/webhooks"),
  });

  const create = useMutation({
    mutationFn: () =>
      api<{ webhook: Webhook; secret: string }>("/api/crm/webhooks", {
        method: "POST",
        body: JSON.stringify({ url, entities, allowInsecure }),
      }),
    onSuccess: (made) => {
      setUrl("");
      setAllowInsecure(false);
      setIssued(made.secret);
      qc.invalidateQueries({ queryKey: ["crm-webhooks"] });
    },
  });

  const remove = useMutation({
    mutationFn: (id: string) =>
      api(`/api/crm/webhooks/${id}`, { method: "DELETE" }),
    onSuccess: () => qc.invalidateQueries({ queryKey: ["crm-webhooks"] }),
  });

  const toggleEntity = (entity: string, on: boolean) =>
    setEntities((current) =>
      on ? [...current, entity] : current.filter((e) => e !== entity),
    );

  return (
    <Card>
      <SectionHeading>Webhooks</SectionHeading>
      <p className="mb-3 text-sm" style={muted}>
        Your own systems can be told when a contact, company or deal changes.
        Each call is signed, so the receiver can prove it came from here.
      </p>

      {(hooks.data?.webhooks ?? []).map((hook) => (
        <div
          key={hook.id}
          className="mb-2 rounded border border-line px-3 py-2"
        >
          <Toolbar className="text-sm">
            <span className="min-w-0 flex-1 truncate font-mono">
              {hook.url}
            </span>
            <span className="text-xs" style={muted}>
              {hook.entities.join(", ")}
            </span>
            <button
              type="button"
              className="text-xs link-muted"
              aria-label={`Deliveries to ${hook.url}`}
              onClick={() =>
                setShowingLog((v) => (v === hook.id ? null : hook.id))
              }
            >
              Deliveries
            </button>
            <ConfirmButton
              title="Remove this webhook?"
              message="Nothing more will be sent to it, and its delivery log goes with it."
              confirmLabel="Remove it"
              label={`Remove the webhook to ${hook.url}`}
              danger
              needs={CHANGES_SETTINGS}
              onConfirm={() => remove.mutate(hook.id)}
            >
              Remove
            </ConfirmButton>
          </Toolbar>
          {showingLog === hook.id ? <DeliveryLog webhookId={hook.id} /> : null}
        </div>
      ))}

      {issued ? (
        <div
          className="mb-3 rounded border border-line px-3 py-2 text-sm"
          style={{ background: "var(--surface)" }}
        >
          {/* Not a SectionHeading: this is a notice that appears once and
              goes, and an <h2> inside it would stand in the page's outline
              as a peer of the sections that are always there. */}
          <p className="mb-1 font-medium">Signing secret — shown once</p>
          <p className="mb-1 select-all break-all font-mono text-xs">
            {issued}
          </p>
          <p className="text-xs" style={muted}>
            Give it to whatever receives the calls; it verifies the
            x-sentrello-signature header. If it is lost, remove the endpoint and
            add it again.
          </p>
          <button
            type="button"
            className="mt-1 text-xs link-muted"
            onClick={() => setIssued(null)}
          >
            I have stored it
          </button>
        </div>
      ) : null}

      <form
        className="flex flex-col gap-(--gap-toolbar)"
        onSubmit={(e) => {
          e.preventDefault();
          if (url.trim() && entities.length) create.mutate();
        }}
      >
        <Field
          label="Endpoint URL"
          hint="https, unless you say otherwise below."
        >
          <Input
            value={url}
            onChange={(e) => setUrl(e.target.value)}
            placeholder="https://example.com/hooks/sentrello"
          />
        </Field>
        <Toolbar className="text-sm">
          {WEBHOOK_ENTITIES.map((entity) => (
            <label key={entity} className="flex items-center gap-(--gap-tight)">
              <input
                type="checkbox"
                checked={entities.includes(entity)}
                onChange={(e) => toggleEntity(entity, e.target.checked)}
              />
              {CRM_RESOURCE[entity]}
            </label>
          ))}
          <label className="flex items-center gap-(--gap-tight)" style={muted}>
            <input
              type="checkbox"
              checked={allowInsecure}
              onChange={(e) => setAllowInsecure(e.target.checked)}
            />
            Allow plain http — anything sent can be read on the way
          </label>
        </Toolbar>
        <Button
          type="submit"
          needs={CHANGES_SETTINGS}
          disabled={!url.trim() || !entities.length || create.isPending}
        >
          {create.isPending ? "Checking…" : "Add webhook"}
        </Button>
        {create.error ? <ErrorNote error={create.error} /> : null}
      </form>
      {remove.error ? <ErrorNote error={remove.error} /> : null}
    </Card>
  );
}

/** What fired, what happened, and what is being retried — per endpoint. */
function DeliveryLog({ webhookId }: { webhookId: string }) {
  const { data, isLoading } = useQuery({
    queryKey: ["crm-webhook-deliveries", webhookId],
    queryFn: () =>
      api<{
        deliveries: {
          id: string;
          event: string;
          status: string;
          attempts: number;
          lastStatus: number | null;
          lastError: string | null;
          createdAt: string;
        }[];
        counts: { delivered: number; pending: number; abandoned: number };
      }>(`/api/crm/webhooks/${webhookId}/deliveries`),
  });

  if (isLoading) return <Loading />;
  if (!data) return null;
  return (
    <div className="mt-2 border-t border-line pt-2 text-xs">
      <p className="mb-1" style={muted}>
        {data.counts.delivered} delivered · {data.counts.pending} pending ·{" "}
        {data.counts.abandoned} abandoned
      </p>
      <ul className="flex max-h-48 flex-col gap-(--gap-tight) overflow-y-auto">
        {data.deliveries.map((d) => (
          <li key={d.id} className="flex items-center gap-(--gap-toolbar)">
            <span className="font-mono">{d.event}</span>
            <span style={muted}>
              {d.status}
              {d.lastStatus ? ` (${d.lastStatus})` : ""}
              {d.attempts > 1 ? `, ${d.attempts} attempts` : ""}
            </span>
            {d.lastError ? (
              <span className="truncate" style={muted}>
                {d.lastError}
              </span>
            ) : null}
          </li>
        ))}
        {data.deliveries.length === 0 ? (
          <li style={muted}>Nothing has fired yet.</li>
        ) : null}
      </ul>
    </div>
  );
}

/**
 * Email that files itself.
 *
 * A business CCs one address on the mail it already sends, and the message
 * lands on the customer's record. The setup is the part everybody gets wrong:
 * this shows the address to give the mail provider, and the URL to point it
 * at, rather than asking somebody to edit a file on a server.
 */
function EmailCapture() {
  const qc = useQueryClient();
  const [address, setAddress] = useState("");
  const [copied, setCopied] = useState(false);

  const { data, isLoading } = useQuery({
    queryKey: ["crm-inbound"],
    queryFn: () =>
      api<{
        enabled: boolean;
        address: string | null;
        webhookUrl: string | null;
      }>("/api/crm/inbound"),
  });

  const refresh = () => qc.invalidateQueries({ queryKey: ["crm-inbound"] });

  const turnOn = useMutation({
    mutationFn: () =>
      api("/api/crm/inbound", {
        method: "POST",
        body: JSON.stringify({ address: address || data?.address }),
      }),
    onSuccess: () => {
      setCopied(false);
      refresh();
    },
  });

  const turnOff = useMutation({
    mutationFn: () => api("/api/crm/inbound", { method: "DELETE" }),
    onSuccess: refresh,
  });

  if (isLoading) return <Loading />;

  return (
    <Card>
      <SectionHeading>Capture email</SectionHeading>
      <p className="mb-3 text-sm" style={muted}>
        CC one address on the mail you already send, and it lands on that
        customer's record as a note. Mail from an address nobody here has is
        dropped rather than filed against a guess.
      </p>

      <Field
        label="The address you CC"
        hint="Whatever your mail provider forwards to Sentrello."
      >
        <Input
          value={address || (data?.address ?? "")}
          placeholder="crm@yourbusiness.com"
          onChange={(e) => setAddress(e.target.value)}
        />
      </Field>

      {data?.enabled && data.webhookUrl ? (
        <div className="mt-3">
          <SectionHeading level={3}>Point your provider here</SectionHeading>
          <p className="text-xs" style={muted}>
            This URL is the credential. Anybody holding it can write notes onto
            your contacts, so treat it like a password — and rotate it below if
            it goes anywhere it should not.
          </p>
          <Toolbar className="mt-1">
            {/*
              Named, because a box with no label is a box a screen reader calls
              nothing at all — axe rates that critical, and it is the one
              control on this card. The sentence above it is a paragraph, which
              explains the field to somebody who can see it and is attached to
              nothing.
            */}
            <Input
              readOnly
              aria-label="The address to point your provider at"
              value={data.webhookUrl}
              className="font-mono w-full text-xs"
            />
            <Button
              variant="secondary"
              onClick={() => {
                navigator.clipboard?.writeText(data.webhookUrl ?? "");
                setCopied(true);
              }}
            >
              {copied ? "Copied" : "Copy"}
            </Button>
          </Toolbar>
        </div>
      ) : null}

      <Toolbar className="mt-4">
        <Button
          needs={CHANGES_SETTINGS}
          onClick={() => turnOn.mutate()}
          disabled={turnOn.isPending}
        >
          {data?.enabled ? "Rotate the URL" : "Turn it on"}
        </Button>
        {data?.enabled ? (
          <Button
            variant="secondary"
            needs={CHANGES_SETTINGS}
            onClick={() => turnOff.mutate()}
            disabled={turnOff.isPending}
          >
            Turn it off
          </Button>
        ) : null}
      </Toolbar>

      {turnOn.error ? <ErrorNote error={turnOn.error} /> : null}
      {turnOff.error ? <ErrorNote error={turnOff.error} /> : null}
    </Card>
  );
}

/**
 * A plain list of short labels, edited in place.
 *
 * Deal categories and company sectors are the same shape and the same
 * interaction; one component rather than two near-identical blocks.
 */
function WordList({
  title,
  hint,
  values,
  placeholder,
  onChange,
}: {
  title: string;
  hint: string;
  values: string[];
  placeholder: string;
  onChange: (next: string[]) => void;
}) {
  return (
    <Card>
      <SectionHeading>{title}</SectionHeading>
      <p className="mb-3 text-sm" style={muted}>
        {hint}
      </p>
      <Toolbar>
        {values.map((value, index) => (
          // No stable id: these are the labels themselves, and two blank rows
          // while somebody is typing are legitimately equal.
          <span
            // biome-ignore lint/suspicious/noArrayIndexKey: the value is the identity and it changes as you type
            key={index}
            className="flex min-w-0 flex-wrap items-center gap-(--gap-tight)"
          >
            <Input
              value={value}
              className="w-40"
              aria-label={`${title} ${index + 1}`}
              onChange={(e) => {
                const next = [...values];
                next[index] = e.target.value;
                onChange(next);
              }}
            />
            <button
              type="button"
              className="text-sm link-muted"
              // The list's own name too: deal categories and company sectors
              // are both drawn by this, and both of them have an "Other".
              aria-label={`Remove ${value || "the empty entry"} from ${title.toLowerCase()}`}
              onClick={() => onChange(values.filter((_, i) => i !== index))}
            >
              ×
            </button>
          </span>
        ))}
        <Button
          variant="secondary"
          aria-label={`Add to ${title.toLowerCase()}`}
          onClick={() => onChange([...values, placeholder])}
        >
          Add
        </Button>
      </Toolbar>
    </Card>
  );
}

/**
 * The fields a business adds for itself.
 *
 * A plumber keeps "boiler model" against a contact; a builder keeps "site
 * access" against a deal. Neither is worth a release, and a CRM that cannot
 * hold the one thing they actually look up is a CRM with a spreadsheet beside
 * it.
 *
 * Saved with the rest of the settings, on the same press: a field defined but
 * not saved is a form that changes shape when nobody asked it to.
 */
