/**
 * The page a shared link opens.
 *
 * Plain HTML, served by the instance itself. The person opening it has no
 * account and never will — an accountant asking for the insurance certificate,
 * a site office checking a licence — so nothing here may depend on the
 * application's JavaScript, its session, or its styling bundle.
 */

function html(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function size(bytes: number | null): string {
  if (!bytes) return "";
  if (bytes < 1024) return `${bytes} bytes`;
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} KB`;
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}

import { type Credit, creditFooter } from "@sentrello/db/credit";

export function sharePage(share: {
  token: string;
  name: string;
  sizeBytes: number | null;
  needsPassword: boolean;
  wrongPassword?: boolean;
  /** What the button offers: "Download", or "View" for a view-only link. */
  verb?: string;
  /** The business's credit line, from `creditFor`; none when left out. */
  credit?: Credit | null;
}): string {
  const action = `/documents/shared/${html(share.token)}`;
  const verb = html(share.verb ?? "Download");

  const body = share.needsPassword
    ? `<p>This file is protected. Enter the password you were given.</p>
      ${share.wrongPassword ? '<p class="error">That password is not right.</p>' : ""}
      <form method="post" action="${action}">
        <label for="password">Password</label>
        <input id="password" name="password" type="password" autocomplete="off" required>
        <button type="submit">${verb}</button>
      </form>`
    : `<form method="post" action="${action}">
        <button type="submit">${verb}</button>
      </form>`;

  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<!-- A shared file is not something to find in a search engine. -->
<meta name="robots" content="noindex, nofollow">
<title>${html(share.name)}</title>
<style>
  :root { color-scheme: light dark; }
  body {
    font: 16px/1.5 system-ui, -apple-system, "Segoe UI", sans-serif;
    margin: 0; min-height: 100vh; display: grid; place-items: center;
    background: Canvas; color: CanvasText;
  }
  main { max-width: 26rem; padding: 2rem; }
  h1 { font-size: 1.25rem; margin: 0 0 .25rem; overflow-wrap: anywhere; }
  .muted { opacity: .65; font-size: .875rem; }
  .credit { margin-top: 2rem; opacity: .65; font-size: .8125rem; }
  .credit a { color: inherit; }
  .error { color: light-dark(#b3261e, #ef8377); font-size: .875rem; }
  form { margin-top: 1.5rem; display: grid; gap: .5rem; }
  label { font-size: .875rem; }
  input { padding: .5rem; font: inherit; border: 1px solid; border-radius: .375rem; }
  button {
    padding: .625rem 1rem; font: inherit; border: 0; border-radius: .375rem;
    background: CanvasText; color: Canvas; cursor: pointer;
  }
</style>
</head>
<body>
<main>
  <h1>${html(share.name)}</h1>
  <p class="muted">${html(size(share.sizeBytes))}</p>
  ${body}
  ${creditFooter(share.credit ?? null)}
</main>
</body>
</html>`;
}

/**
 * The page an upload link opens: somewhere for a stranger to put a file in.
 *
 * Same discipline as the share page — plain HTML, no application JavaScript,
 * no session — plus one more: nothing about what the business already holds
 * appears here. The holder of this link can add, and that is the whole of
 * what they can do; the page shows the link's own name and how much room it
 * has left, never a listing.
 */
export function uploadPage(link: {
  token: string;
  label: string;
  filesLeft: number;
  bytesLeft: number;
  /** Something to tell the visitor: files taken, or why they were not. */
  notice?: { kind: "ok" | "error"; text: string };
  credit?: Credit | null;
}): string {
  const action = `/documents/upload/${html(link.token)}`;
  const room =
    link.filesLeft > 0
      ? `Room for ${link.filesLeft} more file${link.filesLeft === 1 ? "" : "s"}, up to ${html(size(link.bytesLeft) || "0 bytes")} in total.`
      : "This link has taken all the files it was made for.";

  const notice = link.notice
    ? `<p class="${link.notice.kind === "ok" ? "done" : "error"}">${html(link.notice.text)}</p>`
    : "";

  const form =
    link.filesLeft > 0
      ? `<form method="post" action="${action}" enctype="multipart/form-data">
        <label for="file">Choose files to send</label>
        <input id="file" name="file" type="file" multiple required>
        <button type="submit">Send</button>
      </form>`
      : "";

  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<!-- A drop-off point is not something to find in a search engine. -->
<meta name="robots" content="noindex, nofollow">
<title>${html(link.label)}</title>
<style>
  :root { color-scheme: light dark; }
  body {
    font: 16px/1.5 system-ui, -apple-system, "Segoe UI", sans-serif;
    margin: 0; min-height: 100vh; display: grid; place-items: center;
    background: Canvas; color: CanvasText;
  }
  main { max-width: 26rem; padding: 2rem; }
  h1 { font-size: 1.25rem; margin: 0 0 .25rem; overflow-wrap: anywhere; }
  .muted { opacity: .65; font-size: .875rem; }
  .credit { margin-top: 2rem; opacity: .65; font-size: .8125rem; }
  .credit a { color: inherit; }
  .error { color: light-dark(#b3261e, #ef8377); font-size: .875rem; }
  .done { color: light-dark(#1b6e2a, #7fd08c); font-size: .875rem; }
  form { margin-top: 1.5rem; display: grid; gap: .5rem; }
  label { font-size: .875rem; }
  input { padding: .5rem; font: inherit; }
  button {
    padding: .625rem 1rem; font: inherit; border: 0; border-radius: .375rem;
    background: CanvasText; color: Canvas; cursor: pointer;
  }
</style>
</head>
<body>
<main>
  <h1>${html(link.label)}</h1>
  <p class="muted">${room}</p>
  ${notice}
  ${form}
  ${creditFooter(link.credit ?? null)}
</main>
</body>
</html>`;
}
