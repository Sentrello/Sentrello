import { expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { Setup } from "./setup";

/**
 * A server with no setup token refuses every claim, and the claim screen is
 * the only place the person standing in front of it will look. So it says
 * which setting is missing before the form is filled in, and the button that
 * could only fail is not offered.
 */
test("a server with no setup token says which setting to set", () => {
  const html = renderToStaticMarkup(
    <Setup onDone={() => {}} tokenRequired={false} tokenMissing />,
  );
  expect(html).toContain("SENTRELLO_SETUP_TOKEN");
  expect(html).toMatch(/<button[^>]*type="submit"[^>]*disabled=""/);
});

test("a server that has one asks for it and lets the claim go ahead", () => {
  const html = renderToStaticMarkup(<Setup onDone={() => {}} tokenRequired />);
  expect(html).toContain("Setup token");
  expect(html).not.toMatch(/<button[^>]*type="submit"[^>]*disabled=""/);
});
