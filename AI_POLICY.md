# Using AI tools

You can use AI tools to help you contribute to Sentrello: to write code,
tests or docs. We don't ban them anywhere. What we care about is that a
person stands behind everything that lands, so the rules are about checking,
not about tools.

## Pull requests

You're responsible for every line in your PR, however it was written.

- Understand it. If a reviewer asks why a line is there, you should be able
  to answer without asking the tool.
- Run it. `bun run verify` passes on your machine, and anything the PR says
  works, you've seen work.
- Sign it off. Your `Signed-off-by` line is the
  [DCO](https://developercertificate.org): you're saying you have the right
  to submit the change under the project's license. That holds when a
  tool helped too, so don't submit output from a tool whose terms don't
  let you.
- Keep it small and on topic, like any other PR. A tool makes it easy to
  change forty files; a reviewer still has to read them.
- Leave the tool out of the commit. No co-author lines for a tool and no
  "generated with" footers: a ruleset on `main` refuses them, because the
  person who signs off is the author.

PRs that were clearly generated and never run, the kind that touch code
nobody asked about or fail CI on the first push, get closed with a link to
this page. Fix it up and open it again; that's welcome.

## Money and personal data

Sentrello keeps a business's books and its customers' details. Code that
touches either gets read line by line, whoever wrote it. Amounts are
integer cents, every financial event is a balanced journal entry, and every
business query is scoped to an organization. A change that breaks one of
those won't merge, however good the rest of it is.

## Security reports

A report to security@sentrello.com or through private vulnerability
reporting needs a person who has reproduced the problem. Please don't paste
a scanner's or a chatbot's findings without checking them first: show us
the steps, and the version you ran them on. See [SECURITY.md](SECURITY.md).

## Issues, discussions and reviews

- Write in your own words, or check every word you didn't write.
- Commands, configs and error messages you post should be ones you actually
  ran or saw.
- When you answer someone's question with a tool's help, make sure the
  answer is right for Sentrello, not for business software in general.

## Disclosure

You don't have to say you used a tool. If it helps a reviewer, for example
"the importer was drafted with an assistant and I rewrote the error
handling", feel free to.
