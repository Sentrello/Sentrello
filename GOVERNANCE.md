# Governance

## Today

James Conway ([@jamesconwaydev](https://github.com/jamesconwaydev)) leads
Sentrello and makes the final call on decisions while the project is small.
Decisions happen in public, in issues, Discussions and pull requests.

## Commitments that don't change

- **Sentrello stays open source.** It's licensed under the GNU Affero
  General Public License v3.0, and that license will not change.
- **No CLA, no copyright assignment.** Contributors keep the copyright to
  their work and sign off under the Developer Certificate of Origin. Because
  copyright stays with everyone who contributed, no single person or company
  can relicense the project.
- **Every module is in the open source project.** There's no paid tier and
  no feature held back for people who pay. Sponsors get their name on the
  project and, on request, a version without the "Powered by Sentrello"
  line. They don't get features anyone else can't have.

## Who does what

| Role              | Who                                                                 | How                                                                                                                                                                                                                                                    |
| ----------------- | ------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Final decisions   | James Conway ([@jamesconwaydev](https://github.com/jamesconwaydev)) | In public, in issues, Discussions and pull requests                                                                                                                                                                                                    |
| Security response | James Conway                                                        | Reports through [private vulnerability reporting](https://github.com/Sentrello/Sentrello/security/advisories/new) or security@sentrello.com, as [SECURITY.md](SECURITY.md) describes                                                                   |
| Releases          | James Conway                                                        | Tagged from `main` and published by the release workflow                                                                                                                                                                                               |
| Backup maintainer | [@foothillsdigital](https://github.com/foothillsdigital)            | Reviews pull requests, and is asked by [CODEOWNERS](.github/CODEOWNERS) to review the code that signs people in, moves money or builds releases. The review is requested, not required to merge. Steps in as described under [Continuity](#continuity) |

## Continuity

If James can't be reached for 7 days, the backup maintainer acts in his
place until he's back. Before that, the backup leaves the project's
decisions to him.

The backup has maintain access, which is enough to keep Sentrello moving
without anyone's password: triage issues and Discussions, merge pull
requests through the same required checks, and run the release workflow,
which builds, signs and publishes a release from `main`.

One thing doesn't carry over. Private vulnerability reports reach only
repository admins, so the backup can't read them. If you've reported one
and heard nothing for 7 days, open an issue that says so, without the
details, and the backup will pick it up with you.

## Maintainers

Anyone who contributes steadily and reviews other people's work can be
invited to become a maintainer. With two or more maintainers:

- every pull request asks a maintainer other than the author for a review.
  It's required for the code that signs people in, moves money or builds
  releases ([CODEOWNERS](.github/CODEOWNERS)); elsewhere a change can merge
  once CI passes, and we aim to have most of them reviewed
- decisions are made by consensus, falling back to a majority vote of
  maintainers

The current list is in [MAINTAINERS.md](MAINTAINERS.md).
