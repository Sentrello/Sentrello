import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useRef, useState } from "react";
import { api, may, ui } from "./runtime";
import { typedNumber } from "./typed-number";

const {
  Button,
  Card,
  ConfirmButton,
  ErrorNote,
  Field,
  Input,
  Loading,
  Page,
  REFUSED,
  SectionHeading,
  Select,
  Toolbar,
  Warning,
  muted,
} = ui;

/**
 * The room: a plan of the floor, drawn once and tapped all day.
 *
 * **Why this is ours rather than a service.** The tools that draw seating for
 * theatres, stadiums and aircraft exist to sell numbered seats to the public at
 * scale, which is a different problem from a server finding table six. Buying
 * one would also put a second vendor between a café and its own floor plan, and
 * a till that has to keep selling through an outage cannot fetch the room over
 * the network.
 *
 * **Coordinates are ten-thousandths of the plan.** A room drawn on a manager's
 * laptop is used on a tablet held sideways, so nothing here is in pixels: every
 * position is a fraction of the plan's own box, and the box keeps the
 * background picture's proportions when there is one. That is also what lets
 * the same component be the editor and the service view.
 */

const SPAN = 10_000;

/**
 * Which till this is.
 *
 * The name is kept on the terminal itself, because that is what it describes:
 * the same business has two of them and they are not interchangeable. Every
 * one of them used to call itself "T1", so two tills minted the same ticket
 * numbers, a variance belonged to neither of them, and the second insert of a
 * colliding number came back as an error nobody could explain.
 *
 * Here rather than in the till's own file so the room reads the same key: it
 * read "pos.terminal", which nothing writes, so every sale started from the
 * room was named for T1.
 */
export const TERMINAL_KEY = "sentrello.pos.terminal";

export function terminalName(): string {
  try {
    return window.localStorage.getItem(TERMINAL_KEY)?.trim() || "T1";
  } catch {
    // Private browsing, a locked-down kiosk. A till that refused to open a
    // sale over a storage permission would be worse than one called T1.
    return "T1";
  }
}

interface Sale {
  ticketId: string;
  number: string;
  label: string | null;
  guests: number | null;
  openedAt: string;
  /**
   * Whose table it is, and therefore whose tips.
   *
   * A shift ends while its tables are still eating, and the sale stays with
   * whoever opened it — so a server walking the floor has to be able to see
   * that it is still somebody else's before they pick it up.
   */
  serverId: string | null;
  serverName: string | null;
  /** Whether it is already the asker's own. Decided where the session is. */
  yours: boolean;
}

export interface TableShape {
  id: string;
  name: string;
  seats: number | null;
  x: number;
  y: number;
  width: number;
  height: number;
  rotation: number;
  shape: string;
  active: boolean;
  sale: Sale | null;
}

interface FloorShape {
  id: string;
  name: string;
  position: number;
  backgroundPath: string | null;
  backgroundWidth: number | null;
  backgroundHeight: number | null;
  active: boolean;
  tables: TableShape[];
}

/** How long a sale has been sitting there, in the words somebody would use. */
function sittingFor(since: string): string {
  const minutes = Math.max(
    0,
    Math.round((Date.now() - Date.parse(since)) / 60000),
  );
  if (minutes < 1) return "just now";
  if (minutes < 60) return `${minutes} min`;
  const hours = Math.floor(minutes / 60);
  return `${hours}h ${minutes % 60}m`;
}

/**
 * One table, drawn where it sits.
 *
 * A button rather than a div: a table is tapped, and the thing somebody taps on
 * a touch screen has to be reachable by a keyboard and announced by a screen
 * reader too. Everything about it is a percentage, so it lands in the same
 * place on a phone and on a till.
 */
function TableMark({
  table,
  selected,
  editing,
  onPick,
  onDragStart,
  onKeyDown,
}: {
  table: TableShape;
  selected: boolean;
  editing: boolean;
  onPick: () => void;
  onDragStart?: (event: React.PointerEvent) => void;
  onKeyDown?: (event: React.KeyboardEvent) => void;
}) {
  const taken = table.sale !== null;
  return (
    <button
      type="button"
      aria-label={
        taken
          ? `${table.name}, ${table.sale?.label ?? table.sale?.number}, sitting ${sittingFor(table.sale?.openedAt ?? "")}`
          : `${table.name}, free`
      }
      aria-pressed={selected}
      onClick={onPick}
      onPointerDown={onDragStart}
      onKeyDown={onKeyDown}
      className="absolute flex flex-col items-center justify-center overflow-hidden border text-center"
      style={{
        left: `${(table.x / SPAN) * 100}%`,
        top: `${(table.y / SPAN) * 100}%`,
        width: `${(table.width / SPAN) * 100}%`,
        height: `${(table.height / SPAN) * 100}%`,
        rotate: `${table.rotation}deg`,
        // A circle is a radius, not a different element: the same box with its
        // corners taken off, so dragging and resizing need know nothing about
        // which shape they are moving.
        borderRadius:
          table.shape === "circle" ? "50%" : "var(--radius-md, 8px)",
        borderColor: selected ? "var(--accent)" : "var(--line)",
        borderWidth: selected ? 2 : 1,
        background: taken ? "var(--surface-raised)" : "var(--surface)",
        opacity: table.active ? 1 : 0.45,
        cursor: editing ? "grab" : "pointer",
        // Rotating the box would rotate the words with it, and a name nobody
        // can read is a table nobody can find.
        touchAction: editing ? "none" : undefined,
      }}
    >
      <span style={{ rotate: `${-table.rotation}deg` }}>
        <strong className="text-sm">{table.name}</strong>
        {taken ? (
          <span className="block text-xs">
            {table.sale?.label ?? table.sale?.number}
          </span>
        ) : null}
        {taken ? (
          <span className="block text-xs" style={muted}>
            {sittingFor(table.sale?.openedAt ?? "")}
          </span>
        ) : null}
        {!taken && table.seats ? (
          <span className="block text-xs" style={muted}>
            {table.seats}
          </span>
        ) : null}
      </span>
    </button>
  );
}

/**
 * The plan itself, in both of its jobs.
 *
 * `editing` is the only difference between the manager drawing the room and a
 * server using it. One component, because two would be two things to keep in
 * step — and the one somebody uses in a rush would be the one nobody had
 * practised on, which is the argument this module already makes against a
 * separate offline screen.
 */
export function FloorPlan({
  floor,
  editing,
  selectedId,
  onSelect,
  onMove,
}: {
  floor: FloorShape;
  editing: boolean;
  selectedId: string | null;
  onSelect: (table: TableShape | null) => void;
  onMove?: (id: string, x: number, y: number) => void;
}) {
  const box = useRef<HTMLDivElement>(null);
  const drag = useRef<{ id: string; dx: number; dy: number } | null>(null);

  /*
   * Pointer events, not mouse events. The same handlers serve a finger on a
   * till, a stylus and a mouse — and `setPointerCapture` is what keeps a drag
   * alive when the finger leaves the table it started on, which on a small
   * plan is most drags.
   */
  useEffect(() => {
    if (!editing) return;
    const move = (event: PointerEvent) => {
      const held = drag.current;
      const area = box.current;
      if (!held || !area || !onMove) return;
      const rect = area.getBoundingClientRect();
      const x = ((event.clientX - rect.left) / rect.width) * SPAN - held.dx;
      const y = ((event.clientY - rect.top) / rect.height) * SPAN - held.dy;
      onMove(
        held.id,
        Math.round(Math.min(SPAN, Math.max(0, x))),
        Math.round(Math.min(SPAN, Math.max(0, y))),
      );
    };
    const up = () => {
      drag.current = null;
    };
    window.addEventListener("pointermove", move);
    window.addEventListener("pointerup", up);
    window.addEventListener("pointercancel", up);
    return () => {
      window.removeEventListener("pointermove", move);
      window.removeEventListener("pointerup", up);
      window.removeEventListener("pointercancel", up);
    };
  }, [editing, onMove]);

  /**
   * The plan keeps the background picture's proportions, or falls back to
   * three by two — a room is wider than it is tall, and a square plan wastes
   * half a tablet.
   */
  const ratio =
    floor.backgroundWidth && floor.backgroundHeight
      ? floor.backgroundHeight / floor.backgroundWidth
      : 2 / 3;

  return (
    <div
      ref={box}
      className="relative w-full overflow-hidden rounded-lg border border-line bg-surface-sunk"
      style={{
        aspectRatio: `${1 / ratio}`,
        backgroundImage: floor.backgroundPath
          ? `url(/api/pos/floors/${floor.id}/background)`
          : undefined,
        backgroundSize: "cover",
        backgroundPosition: "center",
      }}
      onPointerDown={(event) => {
        // Tapping the empty floor clears the selection, which is how somebody
        // gets out of a properties panel without hunting for a close button.
        if (event.target === box.current) onSelect(null);
      }}
    >
      {/* A faint grid when there is no picture, so a room drawn from nothing
          still has something to line tables up against. */}
      {!floor.backgroundPath ? (
        <div
          aria-hidden="true"
          className="pointer-events-none absolute inset-0 opacity-40"
          style={{
            backgroundImage:
              "linear-gradient(to right, var(--line) 1px, transparent 1px), linear-gradient(to bottom, var(--line) 1px, transparent 1px)",
            backgroundSize: "10% 10%",
          }}
        />
      ) : null}

      {floor.tables.map((table) => (
        <TableMark
          key={table.id}
          table={table}
          editing={editing}
          selected={table.id === selectedId}
          onPick={() => onSelect(table)}
          /*
            The arrow keys move a table too, one step at a time and a grid
            square with Shift held, through the same unsaved move a drag
            makes. Dragging was the only way, so the room could not be
            arranged without a pointer.
          */
          onKeyDown={
            editing && onMove
              ? (event) => {
                  const step = event.shiftKey ? 1000 : 100;
                  const arrows: Record<string, [number, number]> = {
                    ArrowLeft: [-step, 0],
                    ArrowRight: [step, 0],
                    ArrowUp: [0, -step],
                    ArrowDown: [0, step],
                  };
                  const by = arrows[event.key];
                  if (!by) return;
                  const [dx, dy] = by;
                  event.preventDefault();
                  onSelect(table);
                  onMove(
                    table.id,
                    Math.min(SPAN, Math.max(0, table.x + dx)),
                    Math.min(SPAN, Math.max(0, table.y + dy)),
                  );
                }
              : undefined
          }
          onDragStart={
            editing
              ? (event) => {
                  const area = box.current;
                  if (!area) return;
                  const rect = area.getBoundingClientRect();
                  (event.target as HTMLElement).setPointerCapture?.(
                    event.pointerId,
                  );
                  drag.current = {
                    id: table.id,
                    // Where in the table the finger landed, so it does not
                    // jump to put its own corner under the fingertip.
                    dx:
                      ((event.clientX - rect.left) / rect.width) * SPAN -
                      table.x,
                    dy:
                      ((event.clientY - rect.top) / rect.height) * SPAN -
                      table.y,
                  };
                }
              : undefined
          }
        />
      ))}

      {floor.tables.length === 0 ? (
        <p
          className="absolute inset-0 flex items-center justify-center text-sm"
          style={muted}
        >
          {editing ? "Add a table to start the room." : "No tables here yet."}
        </p>
      ) : null}
    </div>
  );
}

/** Everything the two screens below read. */
function useRoom() {
  return useQuery({
    queryKey: ["pos", "floors"],
    queryFn: () => api<{ floors: FloorShape[] }>("/api/pos/floors"),
    // The room changes when somebody seats a party, which is often and is not
    // this device doing it. Short enough to be useful, long enough not to be a
    // request per second on every till in the shop.
    refetchInterval: 15_000,
  });
}

/**
 * Drawing the room. A manager's screen.
 *
 * The arrangement is held here and sent when somebody stops moving things:
 * saving per pixel is a save that fights the drag, and twenty tables dragged
 * into place would be hundreds of requests.
 */
export function RoomEditor() {
  const client = useQueryClient();
  const room = useRoom();
  const mayManage = may("pos", "manage");

  const [floorId, setFloorId] = useState<string | null>(null);
  const [selected, setSelected] = useState<string | null>(null);
  /** Where tables are right now, including moves not yet sent. */
  const [moved, setMoved] = useState<Record<string, { x: number; y: number }>>(
    {},
  );
  const [tableName, setTableName] = useState("");
  const [floorName, setFloorName] = useState("");

  const floors = room.data?.floors ?? [];
  const floor = floors.find((f) => f.id === floorId) ?? floors[0];

  const refresh = () => {
    setMoved({});
    client.invalidateQueries({ queryKey: ["pos", "floors"] });
  };

  const addFloor = useMutation({
    mutationFn: (name: string) =>
      api("/api/pos/floors", {
        method: "POST",
        body: JSON.stringify({ name }),
      }),
    onSuccess: () => {
      setFloorName("");
      refresh();
    },
  });
  const addTable = useMutation({
    mutationFn: (name: string) =>
      api("/api/pos/tables", {
        method: "POST",
        body: JSON.stringify({ name, floorId: floor?.id }),
      }),
    onSuccess: () => {
      setTableName("");
      refresh();
    },
  });
  const saveLayout = useMutation({
    mutationFn: (tables: TableShape[]) =>
      api("/api/pos/tables/positions", {
        method: "PUT",
        body: JSON.stringify({
          tables: tables.map((t) => ({
            id: t.id,
            x: t.x,
            y: t.y,
            width: t.width,
            height: t.height,
            rotation: t.rotation,
            shape: t.shape,
          })),
        }),
      }),
    onSuccess: refresh,
  });
  const changeTable = useMutation({
    mutationFn: ({ id, ...patch }: { id: string } & Record<string, unknown>) =>
      api(`/api/pos/tables/${id}`, {
        method: "PATCH",
        body: JSON.stringify(patch),
      }),
    onSuccess: refresh,
  });
  const changeFloor = useMutation({
    mutationFn: ({ id, ...patch }: { id: string } & Record<string, unknown>) =>
      api(`/api/pos/floors/${id}`, {
        method: "PATCH",
        body: JSON.stringify(patch),
      }),
    onSuccess: refresh,
  });
  const uploadPlan = useMutation({
    mutationFn: async (file: File) => {
      const form = new FormData();
      form.set("image", file);
      return api(`/api/pos/floors/${floor?.id}/background`, {
        method: "POST",
        body: form,
      });
    },
    onSuccess: refresh,
  });

  if (room.isLoading) return <Loading />;
  if (room.error) return <ErrorNote error={room.error} />;
  if (!floor) return <Warning>No floors yet.</Warning>;

  /** The floor as it looks right now, with unsent moves applied. */
  const shown: FloorShape = {
    ...floor,
    tables: floor.tables.map((table) =>
      moved[table.id] ? { ...table, ...moved[table.id] } : table,
    ),
  };
  const table = shown.tables.find((t) => t.id === selected) ?? null;
  const unsaved = Object.keys(moved).length > 0;

  return (
    <Page className="till">
      <div className="grid grid-cols-1 gap-(--gap-stack) lg:grid-cols-[minmax(0,2fr)_minmax(0,1fr)]">
        <Card>
          <Toolbar>
            <Field label="Floor">
              <Select
                value={floor.id}
                onChange={(event) => {
                  setFloorId(event.target.value);
                  setSelected(null);
                }}
              >
                {floors.map((f) => (
                  <option key={f.id} value={f.id}>
                    {f.name}
                  </option>
                ))}
              </Select>
            </Field>
            {/*
              Shown only when there is something to lose. A save button that is
              always there is a button somebody presses out of doubt.
            */}
            {unsaved ? (
              <Button
                needs={{ pos: ["manage"] }}
                disabled={saveLayout.isPending}
                onClick={() => saveLayout.mutate(shown.tables)}
              >
                Save the room
              </Button>
            ) : null}
          </Toolbar>

          <FloorPlan
            floor={shown}
            editing={mayManage}
            selectedId={selected}
            onSelect={(picked) => setSelected(picked?.id ?? null)}
            onMove={(id, x, y) =>
              setMoved((was) => ({ ...was, [id]: { x, y } }))
            }
          />
          {saveLayout.error ? <ErrorNote error={saveLayout.error} /> : null}
          {unsaved ? (
            <p className="mt-2 text-sm" style={muted}>
              Moved but not saved yet.
            </p>
          ) : null}
        </Card>

        <div className="flex flex-col gap-(--gap-stack)">
          <Card>
            <SectionHeading>Add</SectionHeading>
            <Toolbar>
              <Field label="A table">
                <Input
                  value={tableName}
                  placeholder="6"
                  disabled={!mayManage}
                  title={mayManage ? undefined : REFUSED}
                  onChange={(event) => setTableName(event.target.value)}
                />
              </Field>
              {/* Two buttons on this screen say "Add" — one adds a table and
                  one adds a floor, and the field beside each is what tells
                  them apart on screen. The name says it outright. */}
              <Button
                needs={{ pos: ["manage"] }}
                aria-label="Add a table"
                disabled={!tableName.trim() || addTable.isPending}
                onClick={() => addTable.mutate(tableName.trim())}
              >
                Add
              </Button>
            </Toolbar>
            {addTable.error ? <ErrorNote error={addTable.error} /> : null}

            <Toolbar>
              <Field label="Rename this floor">
                <Input
                  key={floor.id}
                  defaultValue={floor.name}
                  disabled={!mayManage}
                  title={mayManage ? undefined : REFUSED}
                  onBlur={(event) =>
                    changeFloor.mutate({
                      id: floor.id,
                      name: event.target.value,
                    })
                  }
                />
              </Field>
              {changeFloor.error ? (
                <ErrorNote error={changeFloor.error} />
              ) : null}

              <Field label="A floor">
                <Input
                  value={floorName}
                  placeholder="Garden"
                  disabled={!mayManage}
                  title={mayManage ? undefined : REFUSED}
                  onChange={(event) => setFloorName(event.target.value)}
                />
              </Field>
              <Button
                needs={{ pos: ["manage"] }}
                aria-label="Add a floor"
                disabled={!floorName.trim() || addFloor.isPending}
                onClick={() => addFloor.mutate(floorName.trim())}
              >
                Add
              </Button>
            </Toolbar>
            {addFloor.error ? <ErrorNote error={addFloor.error} /> : null}

            {/*
              A picture of the real floor. Optional — a grid is enough for most
              counters — and it is what turns a diagram into somewhere staff
              recognise.
            */}
            <Field label="A picture of this floor" hint="Optional.">
              <input
                type="file"
                accept="image/*"
                disabled={!mayManage || uploadPlan.isPending}
                className="min-w-0 max-w-full text-sm"
                title={mayManage ? undefined : REFUSED}
                onChange={(event) => {
                  const file = event.target.files?.[0];
                  if (file) uploadPlan.mutate(file);
                }}
              />
            </Field>
            {uploadPlan.error ? <ErrorNote error={uploadPlan.error} /> : null}
          </Card>

          {table ? (
            <Card>
              <SectionHeading>{table.name}</SectionHeading>
              {mayManage ? (
                <p className="text-sm" style={muted}>
                  Drag it, or move it with the arrow keys (Shift for bigger
                  steps), then save the room.
                </p>
              ) : null}
              {/*
                Keyed by the table. These boxes hold their own text, and
                without a key React kept the same box when another table was
                picked — showing the last table's name and seats, and saving
                them onto this one the moment the box lost focus.
              */}
              <Field label="Name">
                <Input
                  key={`name-${table.id}`}
                  defaultValue={table.name}
                  disabled={!mayManage}
                  title={mayManage ? undefined : REFUSED}
                  onBlur={(event) => {
                    if (event.target.value === table.name) return;
                    changeTable.mutate({
                      id: table.id,
                      name: event.target.value,
                    });
                  }}
                />
              </Field>
              <Field label="Seats">
                <Input
                  key={`seats-${table.id}`}
                  inputMode="numeric"
                  defaultValue={table.seats ?? ""}
                  disabled={!mayManage}
                  title={mayManage ? undefined : REFUSED}
                  onBlur={(event) => {
                    const seats = event.target.value
                      ? typedNumber(event.target.value)
                      : null;
                    if (seats === (table.seats ?? null)) return;
                    changeTable.mutate({ id: table.id, seats });
                  }}
                />
              </Field>
              <Toolbar>
                <Button
                  needs={{ pos: ["manage"] }}
                  variant="secondary"
                  onClick={() =>
                    saveLayout.mutate(
                      shown.tables.map((t) =>
                        t.id === table.id
                          ? {
                              ...t,
                              shape: t.shape === "rect" ? "circle" : "rect",
                            }
                          : t,
                      ),
                    )
                  }
                >
                  {table.shape === "rect" ? "Make it round" : "Make it square"}
                </Button>
                <Button
                  needs={{ pos: ["manage"] }}
                  variant="secondary"
                  onClick={() =>
                    saveLayout.mutate(
                      shown.tables.map((t) =>
                        t.id === table.id
                          ? { ...t, rotation: (t.rotation + 15) % 360 }
                          : t,
                      ),
                    )
                  }
                >
                  Turn it
                </Button>
              </Toolbar>
              {/*
                Off rather than gone: a table taken out of service keeps every
                sale that ever sat at it.
              */}
              <Button
                needs={{ pos: ["manage"] }}
                variant="secondary"
                onClick={() =>
                  changeTable.mutate({ id: table.id, active: !table.active })
                }
              >
                {table.active ? "Take it out of service" : "Put it back"}
              </Button>
              {changeTable.error ? (
                <ErrorNote error={changeTable.error} />
              ) : null}
            </Card>
          ) : (
            <Card>
              <p className="text-sm" style={muted}>
                Tap a table to change it, or drag one to move it. The arrow keys
                move a table too.
              </p>
            </Card>
          )}
        </div>
      </div>
    </Page>
  );
}

/**
 * Using the room. A counter shift's screen, and the one open all day.
 *
 * Read-only about the layout on purpose: a server cannot drag the furniture,
 * because the one thing worse than a wrong floor plan is one that moves while
 * somebody is working from it. Tapping a table opens the sale sitting there,
 * or starts one.
 */
export function Room() {
  const client = useQueryClient();
  const room = useRoom();
  const [floorId, setFloorId] = useState<string | null>(null);
  const [picked, setPicked] = useState<TableShape | null>(null);

  /**
   * Who works here, so a table can be given to one of them.
   *
   * Asked only by somebody who may give one: the list is a manager's, and a
   * server's room sent it and was refused on every visit. What a server needs
   * to read — whose table this is — comes with the sections, by name.
   */
  const mayAssign = may("pos", "manage");
  const staff = useQuery({
    queryKey: ["pos", "staff"],
    enabled: mayAssign,
    queryFn: () =>
      api<{ members: { userId: string; name: string | null }[] }>(
        "/api/pos/staff",
      ),
  });

  /** Who is on which table now. */
  const sections = useQuery({
    queryKey: ["pos", "sections"],
    queryFn: () =>
      api<{
        sections: { tableId: string; userId: string; name: string | null }[];
      }>("/api/pos/sections"),
  });
  const onTable = (tableId: string) =>
    sections.data?.sections.find((s) => s.tableId === tableId)?.userId ?? null;

  /**
   * Give one table to somebody, or take it back.
   *
   * The route takes a server's whole section, because that is how a floor
   * manager thinks about it and a set replacing a set needs no reconciling. One
   * table at a time is what the room screen has in front of it, so this reads
   * the section, changes the one table, and sends it back whole.
   */
  const assign = useMutation({
    mutationFn: async (input: { tableId: string; userId: string | null }) => {
      const was = onTable(input.tableId);
      const all = sections.data?.sections ?? [];
      if (input.userId) {
        const theirs = all
          .filter((s) => s.userId === input.userId)
          .map((s) => s.tableId);
        await api(`/api/pos/sections/${input.userId}`, {
          method: "PUT",
          body: JSON.stringify({
            tableIds: [...new Set([...theirs, input.tableId])],
          }),
        });
      }
      /*
       * And off whoever had it, when it has moved or been given back.
       *
       * Assigning already moves the table — the route takes it from whoever had
       * it — but the previous owner's section has to be sent too, or their list
       * on screen keeps a table that is no longer theirs until a reload.
       */
      if (was && was !== input.userId) {
        const rest = all
          .filter((s) => s.userId === was && s.tableId !== input.tableId)
          .map((s) => s.tableId);
        await api(`/api/pos/sections/${was}`, {
          method: "PUT",
          body: JSON.stringify({ tableIds: rest }),
        });
      }
    },
    onSuccess: () => {
      client.invalidateQueries({ queryKey: ["pos", "sections"] });
    },
  });

  const floors = room.data?.floors ?? [];
  const floor = floors.find((f) => f.id === floorId) ?? floors[0];

  /** Taking a table over at a shift change. */
  const takeOver = useMutation({
    mutationFn: (ticketId: string) =>
      api(`/api/pos/tickets/${ticketId}/server`, {
        method: "POST",
        // No body: taking it is the ordinary case, and the server reads who is
        // asking rather than trusting a screen to say.
        body: JSON.stringify({}),
      }),
    onSuccess: () => {
      setPicked(null);
      client.invalidateQueries({ queryKey: ["pos", "floors"] });
    },
  });

  /*
   * The way a sale started at a table is served: the first one that asks which
   * table. It opened under the business's usual way before, which on most
   * counters is Counter — so a party seated from the room was rung as a
   * takeaway queue, sent nothing to the kitchen and was asked for money first.
   */
  const ways = useQuery({
    queryKey: ["pos", "order-types"],
    queryFn: () =>
      api<{
        orderTypes: {
          id: string;
          active: boolean;
          showsTableSelection: boolean;
        }[];
      }>("/api/pos/order-types"),
  });
  const seated = ways.data?.orderTypes.find(
    (t) => t.active && t.showsTableSelection,
  );

  const seat = useMutation({
    mutationFn: async (table: TableShape) =>
      // One request: opened on the table, so the table is never a second step
      // that can fail after the sale exists.
      api<{ ticket: { id: string } }>("/api/pos/tickets", {
        method: "POST",
        body: JSON.stringify({
          terminalId: terminalName(),
          orderType: seated?.id,
          tableIds: [table.id],
        }),
      }),
    onSuccess: () => {
      setPicked(null);
      client.invalidateQueries({ queryKey: ["pos", "floors"] });
      client.invalidateQueries({ queryKey: ["pos", "open"] });
    },
  });

  if (room.isLoading) return <Loading />;
  if (room.error) return <ErrorNote error={room.error} />;
  if (!floor) return <Warning>No floors yet.</Warning>;

  const taken = floor.tables.filter((t) => t.sale).length;

  return (
    <Page className="till">
      <Card>
        <Toolbar>
          {/* Buttons rather than a dropdown: on a till a floor is tapped, and
              a select on a tablet is two taps and a scroll. */}
          {floors.map((f) => (
            <Button
              key={f.id}
              variant={f.id === floor.id ? "primary" : "secondary"}
              aria-pressed={f.id === floor.id}
              onClick={() => {
                setFloorId(f.id);
                setPicked(null);
              }}
            >
              {f.name}
            </Button>
          ))}
          <span className="text-sm" style={muted}>
            {taken} of {floor.tables.length} in use
          </span>
        </Toolbar>

        <FloorPlan
          floor={floor}
          editing={false}
          selectedId={picked?.id ?? null}
          onSelect={setPicked}
        />
      </Card>

      {picked ? (
        <Card>
          <SectionHeading>{picked.name}</SectionHeading>

          {/*
            Whose table this is, and giving it to somebody.

            A section, in the restaurant sense: a server is given a handful of
            tables and a bill opened on one of them is theirs without anybody
            choosing from a list. Assigning moves it, because covering a
            colleague's section is exactly that — one server per table at a
            time.

            A floor manager's control, which is why it asks for `pos:manage`
            while taking a single bill over does not: handing out the room is a
            different decision from picking up one table.
          */}
          <Field label="Looked after by">
            <Select
              needs={{ pos: ["manage"] }}
              value={onTable(picked.id) ?? ""}
              onChange={(e) =>
                assign.mutate({
                  tableId: picked.id,
                  userId: e.target.value || null,
                })
              }
            >
              <option value="">Nobody yet</option>
              {/*
                The people to choose from, or — for somebody who cannot choose
                — the one person it is. Without the list a select has no
                option matching its value, draws its first one, and told a
                server that a table given to Sue was looked after by nobody.
              */}
              {(
                staff.data?.members ??
                (sections.data?.sections ?? [])
                  .filter((s) => s.tableId === picked.id)
                  .map((s) => ({ userId: s.userId, name: s.name }))
              ).map((person) => (
                <option key={person.userId} value={person.userId}>
                  {person.name ?? "Somebody"}
                </option>
              ))}
            </Select>
          </Field>
          {assign.error ? <ErrorNote error={assign.error} /> : null}
          {picked.sale ? (
            <>
              <p className="text-sm">
                {picked.sale.label ?? picked.sale.number} · sitting{" "}
                {sittingFor(picked.sale.openedAt)}
                {picked.sale.guests ? ` · ${picked.sale.guests} people` : ""}
                {picked.sale.serverName ? ` · ${picked.sale.serverName}` : ""}
              </p>
              <Button
                needs={{ pos: ["sell"] }}
                onClick={() => {
                  // The till is where a sale is worked on; this screen is for
                  // finding it. Sending the id rather than copying the basket
                  // keeps one place that knows how to ring something up.
                  window.location.hash = `#pos?ticket=${picked.sale?.ticketId}`;
                }}
              >
                Open the sale
              </Button>
              {/*
                Taking a table over, which is what a shift change is.

                Drawn only when it is somebody else's, because a button that
                says "take this from yourself" is a button that teaches people
                to stop reading buttons. Never gated on owning it — the
                reference made that decision and the reasoning holds: a server
                covering a colleague's section should not be blocked, and
                accountability comes from attribution rather than from hiding
                sales between people who share a till.

                Tips already taken do not move. They belong to whoever earned
                them, so this changes who the *next* one goes to and rewrites
                nothing — which is the sentence worth having on the screen,
                because a handover that reassigned somebody's evening is a
                handover nobody would use.
              */}
              {picked.sale.serverId && !picked.sale.yours ? (
                <ConfirmButton
                  variant="secondary"
                  needs={{ pos: ["sell"] }}
                  title="Take this table"
                  message={`${picked.sale.serverName ?? "Somebody else"} has this table. Taking it means the next tip on it goes to you; tips already taken stay theirs.`}
                  confirmLabel="Take it"
                  onConfirm={() => takeOver.mutate(picked.sale?.ticketId ?? "")}
                >
                  Take this table
                </ConfirmButton>
              ) : null}
              {takeOver.error ? <ErrorNote error={takeOver.error} /> : null}
            </>
          ) : (
            <>
              <p className="text-sm" style={muted}>
                Nobody is sitting here.
                {picked.seats ? ` Seats ${picked.seats}.` : ""}
              </p>
              <Button
                needs={{ pos: ["sell"] }}
                disabled={!picked.active || seat.isPending}
                onClick={() => seat.mutate(picked)}
              >
                Start a sale here
              </Button>
              {!picked.active ? (
                <p className="text-sm" style={muted}>
                  This table is out of service.
                </p>
              ) : null}
            </>
          )}
          {seat.error ? <ErrorNote error={seat.error} /> : null}
        </Card>
      ) : null}
    </Page>
  );
}
