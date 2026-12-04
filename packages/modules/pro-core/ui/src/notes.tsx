import { Fragment } from "react";
import { api, listUi, open, registerScreen, ui } from "./runtime";

const {
  Card,
  Empty,
  ErrorNote,
  Loading,
  Page,
  PageSubtitle,
  formatDate,
  muted,
} = ui;
const { useListState, useListQuery, FilterPanel, Pagination } = listUi;

/**
 * Everything the business has written down, in one place, read as it was
 * written.
 *
 * Notes are the only thing in a CRM typed in sentences, and until this page
 * they could only be read by first remembering which record they were filed
 * under — which is exactly backwards from how somebody remembers a note. "The
 * one about the boiler" is the question; a search box over every note is the
 * answer.
 *
 * **Nothing is written here.** A note is still written on the record it is
 * about, by the same box as always. This page reads.
 */

interface Span {
  text: string;
  bold?: boolean;
  italic?: boolean;
  href?: string;
}

type Block =
  | { kind: "text"; spans: Span[] }
  | { kind: "bullets"; items: Span[][] }
  | { kind: "numbers"; items: Span[][] };

interface Note {
  id: string;
  entityType: string;
  entityId: string;
  entityName: string | null;
  opens: string | null;
  createdAt: string;
  blocks: Block[];
}

/**
 * The formatting, drawn.
 *
 * Every piece of text below is a text node in a React element, which means
 * React escapes it — there is no HTML string anywhere in this feature for
 * anything to be smuggled into, and so nothing for a sanitiser to miss. A
 * link's address is the one thing that is not text, and the server has already
 * refused any scheme but `http`, `https` and `mailto`; `rel` and `target` are
 * set because a note can point anywhere and the page it opens is not ours.
 */
function Written({ spans }: { spans: Span[] }) {
  return (
    <>
      {spans.map((span, i) => {
        const inner = span.bold ? (
          <strong>{span.text}</strong>
        ) : span.italic ? (
          <em>{span.text}</em>
        ) : (
          span.text
        );
        return (
          // Spans have no identity of their own; their position in the note is
          // the only thing that distinguishes them, and the list never reorders.
          // biome-ignore lint/suspicious/noArrayIndexKey: position is the identity
          <Fragment key={i}>
            {span.href ? (
              <a
                className="link"
                href={span.href}
                target="_blank"
                rel="noreferrer noopener"
              >
                {inner}
              </a>
            ) : (
              inner
            )}
          </Fragment>
        );
      })}
    </>
  );
}

function Body({ blocks }: { blocks: Block[] }) {
  return (
    <>
      {blocks.map((block, i) => {
        // A block has no identity of its own; its position in the note is the
        // only thing that distinguishes it, and a note never reorders.
        const key = i;
        if (block.kind === "text") {
          return (
            <p key={key} className="whitespace-pre-wrap text-sm">
              <Written spans={block.spans} />
            </p>
          );
        }
        const items = block.items.map((spans, j) => (
          // biome-ignore lint/suspicious/noArrayIndexKey: position is the identity
          <li key={j}>
            <Written spans={spans} />
          </li>
        ));
        return block.kind === "bullets" ? (
          <ul key={key} className="ml-5 list-disc text-sm">
            {items}
          </ul>
        ) : (
          <ol key={key} className="ml-5 list-decimal text-sm">
            {items}
          </ol>
        );
      })}
    </>
  );
}

function Notes() {
  const state = useListState({ sort: "createdAt", order: "desc" });
  const { rows, total, paginated, isLoading, error } = useListQuery<Note>(
    "crm/notes",
    state,
  );

  if (isLoading) return <Loading />;
  if (error) return <ErrorNote error={error} />;

  return (
    <Page>
      <PageSubtitle>
        Every note on every contact, company and deal. Bold, italics, lists and
        links are read as formatting; notes are still written on the record they
        are about.
      </PageSubtitle>

      <FilterPanel state={state} placeholder="Search every note">
        {null}
      </FilterPanel>

      {rows.length === 0 ? (
        <Empty title="No notes match that">
          Notes are written on the contact, company or deal they are about.
        </Empty>
      ) : (
        <div className="flex flex-col gap-(--gap-toolbar)">
          {rows.map((note) => (
            <Card key={note.id}>
              <div className="mb-(--gap-tight) flex items-baseline gap-(--gap-tight) text-sm">
                {note.opens && note.entityName ? (
                  <button
                    type="button"
                    className="link font-medium"
                    onClick={() =>
                      open({
                        moduleId: note.opens as string,
                        recordId: note.entityId,
                        title: note.entityName as string,
                      })
                    }
                  >
                    {note.entityName}
                  </button>
                ) : (
                  <span className="font-medium" style={muted}>
                    {note.entityName ?? "a record that has gone"}
                  </span>
                )}
                <span className="text-xs" style={muted}>
                  {note.entityType} · {formatDate(note.createdAt)}
                </span>
              </div>
              <div className="flex flex-col gap-(--gap-tight)">
                <Body blocks={note.blocks} />
              </div>
            </Card>
          ))}
        </div>
      )}

      {paginated ? <Pagination state={state} total={total} /> : null}
    </Page>
  );
}

registerScreen("crm-notes", Notes);
