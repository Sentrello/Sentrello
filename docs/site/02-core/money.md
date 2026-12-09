---
title: How money is handled
sidebar_position: 8
description: Integer cents and double-entry, and why neither is negotiable.
tags: [money, accounting, invoicing]
---

# How money is handled

Two rules the codebase does not bend on. Get either wrong and a business's
books corrupt quietly, and quietly is the problem. A rounding fault never
announces itself. It shows up as a balance sheet out by four pounds, with
nobody able to say since when.

## Money is integer cents

Every amount is stored as a whole number of the smallest unit, cents or pence,
and never as a floating-point number. `10.00` is stored as `1000`.

Floating point cannot represent most decimal fractions exactly. `0.1 + 0.2` is
famously not `0.3`. A ledger adding thousands of such numbers drifts, by
fractions of a penny at a time: small enough that nobody notices for a year,
large enough that the books no longer balance when somebody finally does.

**Tax rates are millionths.** `99750` is 9.975%, which is Quebec's QST, a real
rate carrying three decimal places and stored exactly. Same reasoning. A rate
is an exact number, so it is kept as one, and the arithmetic stays in whole
integers the whole way through. Tax is applied **per line** rather than to the
invoice total, because a bill with two lines at different rates has two answers
and only one of them is right.

## What you type is what is read

A box that takes an amount, a percentage, a quantity or an exchange rate reads
exactly what you typed, or does not save. That holds on an invoice line, a
journal entry, an expense, a refund, a price in the shop and the cash counted
at a till alike.

- Figures, one decimal separator, and no more decimals than the box keeps: two
  for money, three for a quantity, up to four for a percentage.
- A comma or a point is read the way your country writes numbers. `1.500` is
  fifteen hundred on German books and one and a half on American ones.
- Quebec is read the way Quebec writes: a space for thousands and a comma for
  the decimal, so `1 234,56` is an amount and `9,975` in a rate box is the QST.
  Set the province under Settings and the boxes follow it. The rest of Canada
  keeps `1,234.56`.
- Where the comma is your decimal, a comma and exactly three figures in an
  amount is refused, because `1,500` could be fifteen hundred or one and a
  half. The box says how to write each: `1 500` or `1500`, or `1,50`. In a
  quantity or a rate, which keep three decimals or more, it is the decimal.
- The other mark is taken as a decimal only where it can be nothing else.
  `1,50` on American books is one and a half, because no thousands group is
  two figures long. `1,500` is fifteen hundred.
- A thousands separator has to group in threes. `1,234.56` is read; `12,34.5`
  is not.
- A percentage may end in a percent sign. `12,5 %` is twelve and a half.

Anything else is refused: a letter, a currency sign, `1e2`, a third decimal on
an amount. The reason appears under the box, with an example written the way
your country writes it, and the button stays shut until the box reads. Nothing
is rounded, trimmed or guessed on the way in.

A figure that reads can still be one the box has no use for, and that is said
under the box too, before you press anything:

- **Under nought.** A price, a cost, a quantity, a tax rate, a discount, a tip,
  a service charge and either side of a journal line refuse a minus. An invoice
  line's price takes one, because that is how a deduction is written, as long
  as the invoice has a line for it to come off.
- **Over the top.** A percentage stops at 100. A fixed discount stops at the
  subtotal it comes off. Neither is capped for you: a discount typed as 150 is
  refused, where it used to be saved as everything.
- **Left blank.** A line on an invoice needs its quantity and its price, and a
  new tax rate needs its rate. For nothing, type `0`.

A quantity prints with the decimals it has, up to three: `1.234`, `1.5`, `2`.

## Bookkeeping is double-entry

Every financial event posts a **balanced journal entry**, or it throws. No path
writes an unbalanced one. Issuing an invoice, recording a payment, raising a
bill, a sale at the counter: all of it goes through one posting function, and
that function refuses anything whose debits and credits disagree.

**The ledger is the source of truth.** Profit and loss, the balance sheet, the
tax summary, the takings on the dashboard: computed from journal entries, never
summed off the invoice table. That is what makes the cash basis and the accrual
basis two readings of one set of books, rather than two sets of numbers somebody
has to reconcile. And it means a report cannot disagree with the journal behind
it. If a figure looks wrong, the entries that produce it are on screen and can
be read.

**What is owed to you is read off the documents instead**, and has to be. Money
owed, what is overdue, and the age of each of them come from the invoices
themselves, because the ledger carries the debt as one balance and cannot say
which invoice, to whom, or how many days late. Those are the questions the figure
exists to answer.

So the two agree on the total and are not the same reading. Accounts Receivable
in the books is what you are owed; the receivables list is the same money, named
and dated. If they ever disagree, something has happened to a document that did
not happen to its entry — which is worth knowing, and is why neither is derived
from the other.

## Why it is written down here

These are not implementation details you can take or leave. They are why the
books can be trusted, and they are why some things the software could otherwise
do without effort are refused instead. A nicer-looking shortcut that writes
half an entry buys you a corrupted ledger with a pleasant interface.

See [Accounting](/core/accounting) for the screens, and
[Invoicing](/core/invoicing) for what posts to the ledger and when.
