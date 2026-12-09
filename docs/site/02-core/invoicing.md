---
title: Invoicing
sidebar_position: 3
description: Quotes, invoices, payments, and getting paid on time.
tags: [core, money]
---

# Invoicing

A quote becomes an invoice, an invoice becomes a journal entry, and nothing
is retyped on the way.

```mermaid
flowchart LR
  classDef screen fill:#eef4ff,stroke:#3b6fd4,color:#16305e
  classDef own fill:#eefaf1,stroke:#219653,color:#10442a
  classDef out fill:#f4f0fb,stroke:#6b47c4,color:#31205e
  classDef pub fill:#fff4ec,stroke:#c4470f,color:#5a2207
  subgraph OWN[" Invoicing "]
    QU["Quotes"]:::own
    IN["Invoices"]:::own
    CN["Credit notes"]:::own
    PM["Payments"]:::own
  end
  C["A contact or company<br/><small>CRM</small>"]:::out
  PAY(["Stripe<br/><small>their page, not your server</small>"]):::pub
  LED["postJournalEntry<br/><small>Accounting</small>"]:::out

  C --> QU -->|"accepted"| IN
  IN --> PAY --> PM
  IN --> LED
  PM --> LED
  CN --> LED
  style OWN fill:#fbfdfc,stroke:#cfe4d8,color:#10442a
```

## Quotes

A quote is a priced offer with an expiry date. Send it as a PDF, or as a link
the customer can accept online. An accepted quote converts to an invoice with
its lines, tax and customer intact.

![The quotes list, showing what is out for decision, until when, and what each is worth](https://raw.githubusercontent.com/Sentrello/Sentrello/main/docs/images/quotes.png)

Press a quote's number on the list to read it: who it is for, with their
company and its address, the dates, the lines, each tax and the total, as the
customer's copy shows them. Nothing on that screen can be typed into. Beside
the document is what you can do next: **Edit**, **Send it** while it is a
draft, **Copy a link**, and **Turn into an invoice**. Once you have shared a
quote, **Print or save as PDF** opens the customer's page, which prints.

**Send it** and **Turn into an invoice** ask before they act, here and in the
list's row menu. Sending names the quote, its total and the email address it
is about to go to, and can't be confirmed for a customer with no address on
file. Turning a quote into an invoice names the customer and the amount, and
says the invoice is issued and posted to your books at once. You can still
convert a quote after its valid until date: the question then says the day it
expired, so billing it late is a decision.

Sending a quote also puts its own page up, the same page **Copy a link**
gives you. The email takes your customer to their page with you, where the
quote is listed with an **Accept** button, and the quote's number there opens
the quote itself, lines and taxes included. So a quote you have sent reads
**Not opened yet** until they open it, then **Opened** with the date, and
**Print or save as PDF** is there from the moment it goes. A quote emailed
before version 2.0.10 reads **Sent by email**: press **Copy a link** once to
put its page up. **Stop sharing** takes the page down again, and the number
on the customer's page goes back to plain text.

On a phone, a quote's or an invoice's lines are two columns: the description
and the amount, with the quantity and unit price under the description as
"6 × $349.00". Large amounts fit that way, and nothing scrolls sideways.

You can edit a quote until it becomes an invoice. After that the quote shows
**Invoiced as** with the invoice's number, which opens the invoice, and Edit
is no longer offered. A quote reads **Expired** from the day after its valid
until date, in your business's time zone. A button your role does not allow
is dimmed and says so.

A quote can also be split into **installments**, a deposit and two stages, say.
That produces several invoices scheduled across the work rather than one large
one at the end.

## Invoices

An invoice has lines, each with a quantity, a unit price and a tax rate. Money
is held in whole cents, so the total always equals the sum of the lines.

Every invoice carries **the date it was issued** as well as the date it falls
due. That distinction earns its keep the week you enter work you did last
month.

Three letterhead layouts to choose from. Payment terms and units are managed
lists, so they read the same on every document.

:::info[An invoice posts to the books when you issue it]
It creates a balanced journal entry: income, and the amount owed to you. There
is no separate bookkeeping to do, and the two cannot disagree.
:::

### Sending an invoice

Open an invoice and press **Send it**, or pick it from the row's menu in the
list. It asks before it acts: the question names the invoice, its total and
the email address it is about to go to, and can't be confirmed for a customer
with no address on file. Sending needs an instance that can send email, and a
void invoice or a credit note is not offered it. A draft can't be sent: the
button is dimmed and says to issue it first, because the email asks your
customer to pay and a draft is not yet in your books.

An invoice with nothing left to pay can still be sent, as a record. The email
then asks for nothing: it says **Paid in full**, or **Credited in full** when
credit notes took the whole of it off, and its link reads *View this invoice*.

The email takes your customer to their page with you, where the invoice is
listed with what is owed, and a **Pay** button once a card processor is
connected. Sending also puts the invoice's own page up, the same page **Copy a
link** gives you, so the number on the customer's page opens the invoice
itself, lines and taxes included. From then on the invoice reads **Not opened
yet** until they open it, the button reads **Send again**, and **Print or
save as PDF** opens the page, which prints. **Stop sharing** takes the page
down, and the number on the customer's page goes back to plain text.

A button your role does not allow is dimmed and says so.

The **More** menu on a row of the invoices or quotes list works from the
keyboard. Up and down move through it and wrap, Home and End go to the first
and last item, a letter goes to the next item that starts with it, and Esc
closes it and puts you back on the row.

## Correcting an invoice

Once an invoice is issued it is in the books, and it cannot be edited. That is
what makes it an invoice. What you can do instead depends on whether money has
moved.

- **Void it** cancels an invoice nothing has been paid against. Its entry in
  the books is reversed line by line, and its number stays used, so the
  sequence still accounts for it.
- **Credit note** undoes an issued invoice, and is the only way once money has
  been paid against it. It is a second document, numbered in the same series as your invoices, that takes the
  sale back out of income and the tax back out of what you owe. Pressing it
  asks first: it names the invoice, the customer and the amount, and has a box
  for a smaller amount if you are crediting only part. Leave the box empty to
  credit everything that is left. Several part credits can stand against one
  invoice, up to its total and no further. The tax comes back off the accounts
  the invoice put it on, whatever you have changed on the tax rate since, and
  an invoice credited in parts gives back the tax it charged to the cent. Type
  more than is left, or zero or less, and the dialog says so and won't raise
  it. The amount is read exactly as you typed it, or not at all: figures, one
  decimal separator, at most two decimals. `1,234.56` and `1,50` are both
  read, the second as one and a half, because a comma followed by two figures
  can't be a thousands separator. Anything that could be read two ways, has
  three decimals or has a letter in it is refused, with the reason and an
  example in the way your country writes numbers. The **Record a payment** box
  reads amounts the same way, and so does every other box that takes a figure:
  see [how typed figures are read](./money.md#what-you-type-is-what-is-read). If the server refuses a credit note, for a closed
  period for instance, the reason appears in the dialog and your amount stays
  where you typed it; the dialog rereads the invoice, so "credit all" shows
  what is left now, and the reason goes once you change the amount.
  Once an invoice is credited in full the button is dimmed and says why.
- **Duplicate** copies an invoice into a new draft, with a new number and
  today's date. It is the quick way to bill the same work again, or to reissue
  one you voided with the mistake fixed.
- **Merge into one** joins several drafts for the same customer into a single
  invoice. Tick them on the Invoices list. They have to share a currency and be
  priced the same way, with or without tax. Each line remembers which draft it
  came from, and the drafts you merged move to the **Deleted** tab.

## Payments

Record a payment in full or in part. A part-paid invoice shows what is
outstanding, and the ledger shows the money received.

**A payment belongs to the day the money arrived**, not the day you got round
to entering it. That is what keeps a month's figures right when you catch up on
a Friday.

**Paid too much?** By default a payment bigger than what is owed is refused,
so you can check the figure. If overpayments happen to you often, change **If
a payment is more than what's owed** under **Money → Settings → Invoice
settings** to hold the excess as credit. The invoice is then paid, the extra
sits on the customer's account, and their next invoice offers to **Apply it**.

**Paid early?** An invoice can offer a discount for paying within so many
days: set **Pay early, pay less** on the invoice. The customer's page shows the
offer and the date it ends. When you record a payment that arrived in time,
tick the box that takes the saving off, and it posts to the books as a sales
discount.

Connect a card processor and an invoice can carry a payment link, then
reconcile itself the moment the customer pays. The processor is Stripe; PayPal
serves the Shop and Subscriptions, never an invoice. Until a processor is
connected, the shareable page still shows the document and your payment
instructions, and offers no button, which is better than one that cannot take
money.

## Chasing

Overdue invoices are listed on the dashboard, and they can be chased on a
schedule you set: how many days before or after the due date, and what each
reminder says.

The rules live under **Money → Settings → Invoice settings**, in **Chasing**.
Each one has a name, a number of days from the due date (negative sends it
before), a subject and a message, which can carry the invoice number, the
amount, the due date and the link. A rule chases a given invoice once at most.
With no rules at all, an overdue invoice is chased once a week.

**Late fees** sit on the same screen, and are off until you set them: a
percentage of what is still owed, or a fixed amount, after however many days
late you choose. The fee is added to the invoice once, never more than the
balance, and posts to the books as other income.

Both need an instance that can send email. Without it nothing is chased and no
fee is charged, rather than invoices being marked as chased when nobody was.

**An invoice due today is not late today.** Your customer has the whole of the
day the invoice names; it turns overdue the morning after, and the days counted
in your chase rules are counted the same way — on a calendar, in the timezone
under Settings → Your business.

Reminders carry a small "Sent by Sentrello" line at the foot, like every email
an instance sends.

A reminder's link opens your customer's page, which lists the invoice by number
and what is owed. If the invoice has never been shared, the reminder puts its
own page up as it goes, and the number on the customer's page opens the invoice
itself, lines and taxes included. An invoice you took down with **Stop
sharing** stays down: a reminder never shares again what you withdrew.

**Before you chase, look at whether they opened it.** Every invoice says so on
its own page: when it was first opened, how many times, and when they last
opened it. "I never received it" is the most common sentence on that call, and
*opened three times, the last one yesterday* is a different conversation from
*opened three times, all on the day it was sent* — which is a different
conversation again from *not opened yet*, where the thing to check is the
address rather than the customer. Only your customer's opens are counted:
opening the page yourself while signed in to Sentrello, to check it or to
print it, adds nothing.

## Invoices that repeat

**Money → Getting paid → Recurring** bills a customer on a schedule. Pick the
invoice to repeat, then set **How often**: weekly, monthly, quarterly or
yearly, and every *n* of those, so a bill every second week or every third
month is a schedule rather than a workaround. **First one** is the date it starts, and **Stop
after** ends it; leave that empty to run until you stop it.

Each new invoice is raised and posted to the books by itself. Tick **Send it as
well** and it is emailed to the customer too, if the instance can send mail and
the customer has an email address.

A schedule raises one invoice for each period. You can move its next run to
any day it has not billed; set it back to a day it has already raised an
invoice for and the change is refused, with the reason. Copy that invoice if
you need a second one.

An invoice emailed this way has its own page put up with it, the same page
**Copy a link** gives you. The email takes your customer to their page with
you, and the invoice's number there opens the invoice itself. On your side it
reads **Not opened yet** until they open it, then **Opened** with the date. An
invoice a schedule emailed before version 2.0.10 reads **Sent by email**, with
**Its own page is not shared** beneath it: press **Copy a link** once to put
its page up.

## Customer statements

A statement lists everything one customer owes across a period, as a single
document you can send them, instead of one invoice at a time. Open it from
**Statement of account** beside their name on any invoice. It is addressed the
way their invoices are: the contact, then their company and its address.

## US sales tax

The United States has no national sales tax. Each state sets its own, and
counties, cities and special districts add their share on top. Sentrello
handles that with **named rates that know their jurisdiction**: give a rate a
jurisdiction like `US-TX` or `US-TX-Austin` and it becomes US sales tax,
charged on sales, never reclaimed on purchases, and tracked to its own
liability account so that what you owe Texas never gets mixed up with what you
owe the city.

Several rates can sit on one line. A sale in Austin carries the state rate and
the city rate together, each worked out and rounded on its own, exactly the
way the two filings will want them. Sell in one town and none of this machinery
ever appears: set your combined local rate as the default and carry on.
**Clear the default** beside the tick takes it off again, and new lines start
with no tax.

**Where you owe tax.** You owe a state's sales tax where you have a presence.
You also owe it once your sales into that state pass its *economic nexus*
threshold, which is around $100,000 a year in most of them. Sentrello watches
your out-of-state sales against each state's threshold and warns you on the
invoicing dashboard **before** you cross a line, while there is still time to
talk to your accountant. It never decides for you. Registering is a judgement
call that belongs to you and them.

**Exempt customers.** Resellers, non-profits and government bodies hand you an
exemption certificate and are charged no tax. Record the certificate (number,
state, reason, expiry) and pick it when you invoice them. The sale is then
charged at nothing, and the invoice keeps a reference back to the certificate,
which is exactly the evidence an audit asks for. An expired or revoked
certificate stops working immediately and says so on the screen. Quietly
under-collecting is the mistake that costs you the tax plus penalties later.

**Filing.** For any period, the filing report shows taxable sales and tax
collected per jurisdiction, with the same figure read back from the ledger
beside it so you can watch the two agree. Your exempt sales by state are on it
too. Those are the numbers a state return asks for, and you type them into the
state's portal yourself, once you have checked them.

A rate with the **Jurisdiction** box left empty has no line on the report,
because the jurisdiction is how a line is found. When you charge such a rate
beside another one, a city rate you typed in beside your state rate for
example, the report lists what it collected under the figures, by the rate's
name and to the cent, net of credit notes. That tax is in none of the lines
above it. Give the rate its jurisdiction on its row in Invoice settings,
`US-TX-Austin` for instance, and everything it has collected moves onto that
line, past periods included: the money was always on that rate's own account.
A rate with no jurisdiction that is the only tax on an invoice is counted
instead in the report's warning about tax collected against no state, and you
add it to the right state by hand. That stays true after you give the rate its
jurisdiction: the invoice posted to the shared account, and a posted entry is
never rewritten. So that tax is on no line, in either column, and the warning
names it instead: how much came from invoices whose only tax was that rate,
and the line it belongs on. If you file in Canada as well, tax on the shared
account from an invoice whose rate is now Canadian is not in this warning: it
is in the Canadian screen's note, and in the amount this report gives for
that screen. What no rate can claim, a till sale with no state for instance,
stays in the warning on both screens, and each says the other shows it too. An invoice raised after the rate has its
jurisdiction goes onto the line like any other. A credit note follows its
invoice, whenever you raise it: credit one of those earlier invoices and the
warning's figure falls, while the line stays as it was.

Every cent is on the report once. The lines, the rates with no jurisdiction
and the warning's figure add up to the sales tax in your books for the period.

If you also charge Canadian tax, or VAT, that tax is on its own screen and on
no line here. The report says so in one line under the figures: the amount,
which screen it is on, and the total on your sales tax accounts for the
period, which the figures here and that amount add up to. A rate with no
jurisdiction and no regime could belong to either country, so both screens
list it. Each says the other does: it is one amount, and you file it once.

Figures are in the currency your books are kept in. A state's threshold in
the table above the report is always in US dollars. So when your books are in
another currency the table doesn't say whether you are over or under: it shows
your sales in your currency, heads the column **Threshold, in US dollars**,
and reads **Convert to compare**. Convert your sales into US dollars and
compare them yourself.

Rates are yours to maintain, which is workable while you collect in one or two
states. Locality-accurate rates across many states need a data provider.
Sentrello is built so that one can be connected on your own account from
settings, the same way a card processor is.

## Canadian sales tax

Canada charges GST everywhere, HST instead in the harmonised provinces, and in
British Columbia, Saskatchewan, Manitoba and Quebec a provincial tax **beside**
GST, on the same sale. The same jurisdiction idea covers it. Give a rate `CA`
for GST, `CA-ON` for Ontario's HST, `CA-QC` for QST, `CA-BC` for BC's PST, and
Sentrello knows what it is looking at. Two taxes sit on one line where the
province stacks them, each worked out on its own and tracked to its own
liability account, and Quebec's 9.975% is charged as exactly 9.975%.

What makes this worth being careful about is that these are **different taxes
filed to different governments**. GST and HST go to the CRA on one federal
return. QST goes to Revenu Québec, on the same combined form as your GST, but
a separate tax with a separate net. A PST province's tax goes to that
province, separately again. The taxes also behave differently on your own
purchases. GST, HST and QST you pay your suppliers **comes back** as input tax
credits on the return. PST does not; it is part of what the thing cost, and no
figure here will ever net it against what you collected.

**Which province's tax?** Where the sale is delivered decides. Goods take the
province they are shipped to, services generally take the customer's address.
Not where you sit. So when you pick a customer, a new invoice or quote puts
their province's rates on every line you haven't set yourself: HST 13% for
Ontario, GST and QST for Quebec, GST alone for Alberta, and your zero-rated
rate for a customer outside Canada. It reads the province off the customer's
company and the rates off your own list. Change any line and it stays as you
left it.

If the province charges a rate you haven't added, those lines are left with no
tax at all, your GST included, and a note under them names the missing rate,
QST 9.975% for example. Your default rate isn't used in its place, because GST
alone on a Quebec sale looks finished and is short. The note has a button,
**Add QST 9.975%**, that puts the rate on your list with the right jurisdiction
and fills the lines in.

The button reuses a rate you already have before it adds one. If you typed the
rate in yourself with no jurisdiction, "TVQ 9,975 %" for instance, the note
says the rate is on file with no jurisdiction set, and the button gives that
rate its jurisdiction. That comes first, even when you also have a retired rate for
the same tax: the rate you are using is the one put right, the retired one
stays retired, and you end up with one QST to pick rather than two. With no
such rate, a retired one comes back. Only then is a new rate added.
You can also choose a tax on each line yourself. With no customer chosen, or a
customer whose company has no country, a line still starts at your default
rate.

Adding one by hand, under **Money → Settings → Invoice settings**, works too,
and the **Jurisdiction** box is the part that matters: `CA` for GST, and the
province for its own tax, `CA-QC` for QST or `CA-ON` for Ontario's HST. A
Canadian rate with the box left empty is a rate no province is matched to, so
it is never suggested. The note names the jurisdiction it is waiting for.
Each rate's jurisdiction is on its row in the list, in a box you can type in:
fill it in there and the change is saved when you leave the box.

**A rate you retired** is not gone. On Invoice settings, tick **Show retired
ones** and press **Bring back** on its row. Money → Settings → Tax and currency
lists retired rates under the ones in use, with the same button, and **Add
these rates** there brings back any of a regime's rates you had retired as
well as adding the ones you never had.

On the document, the federal tax prints first and the provincial one under it:
GST, then QST. That holds for an invoice or quote saved before 2.0.6 as well,
which used to list them by rate: the order is decided when the document is
read, and nothing saved on it changes. A quote opened to be read lists them
the same way. A rate typed in with no jurisdiction is placed by its name, in
English or French: one called GST, TPS, HST or TVH prints first, so "TPS 5 %"
sits above "TVQ 9,975 %". Opening one of those in the editor shows each line's taxes the
same way, GST in the first box, and saving it keeps the same taxes and the
same total.

**Filing.** Money → Tax → Canadian tax shows, for any period, one card per
government you collect for: the CRA's return with its own line numbers, the QST
return, each province's PST. Each card puts the ledger's figure and your
documents' figure side by side, so you can see them agree before you type
anything into NETFILE or a provincial portal. A credited sale has already come
back off the right return. Till and shop sales count on the documents side
too, because a counter sale raises no invoice and is its own record. Charge tax
in one province and that one card is all you will ever see: a province's
return turns up once you have used one of its rates, not because the rate
exists. The federal card is there from your first Canadian rate, used or not.
With no Canadian rate at all the screen shows no return and says how to add
one.

Tax collected under a rate with no jurisdiction can't be put on a return,
because the jurisdiction is how a return is found. The screen lists it under
the returns, by the rate's name and to the cent, and it is in none of the
figures above it. Give the rate its jurisdiction on Invoice settings and
what it collected beside your other rates moves onto the right return, past
periods included: that money was always on the rate's own account. On an
invoice where it was the only tax, its tax went to the shared account instead,
and stays in the screen's "no named tax" note. It is in neither column of the
rate's row, so the two columns still agree, and the note says how much of its
figure came from those invoices, which rate they carried and the line it
belongs on, line 205 of the QST return for a Quebec rate. Add that amount
there by hand. A credit note against one of those invoices comes off the
note's figure too, not off the rate's row, even when you raise it after the
rate has its jurisdiction. Tax on the shared account from an invoice whose
rate is now a US one is not in the note at all: it is on the US sales tax
screen, and in the amount this screen gives for it. What no rate can claim
stays in the note on both screens, and each says the other shows it too: one
amount, filed once. A rate still waiting for its jurisdiction is listed
with the line it would go on where its name says which tax it is: "TVQ 9,975 %"
reads "Line 205 of the QST return, if it is QST."

These amounts are said once, above **Before you file**. The list under that
heading covers what the returns can't know: installments, rebates,
self-assessed tax, the provinces' commissions.

The same note holds till and shop sales whose tax could not be named. One kind
is worth knowing: a sale at the Canada-wide 5% made before version 2.0.8
posted there, and it is GST. If that is what the amount is, it belongs on line
105. Entries already in the books are not moved; sales since 2.0.8 land on the
federal return themselves.

The returns, the rates with no jurisdiction and the note's figure add up to
the sales tax in your books for the period, each cent once. Figures are in the
currency your books are kept in.

If you also charge US sales tax, that tax is on the US sales tax screen and
in no return here. One line under the returns says so: the amount, the screen
it is on, and the total on your sales tax accounts for the period, which the
figures here and that amount add up to. A rate with no jurisdiction and no
regime is listed on both screens, and each says the other lists it too. It is
one amount: give the rate its jurisdiction and file it once.

**Your numbers on the invoice.** Put your GST/HST number in **GST/HST number**
on the **Your business** settings page. Registered for QST as well? Once your country is
Canada, a **QST number** box sits under it. Both print, each named, on every
invoice, quote, statement, customer page and till receipt. Once saved, the
settings page shows only the last four characters of each. Type a new number to
replace one; leave it alone to keep it.

## UK VAT

A UK VAT return is nine boxes, filed to HMRC through Making Tax Digital
software. **Money → Tax → VAT return** works those nine boxes out from the
ledger and files them.

Only VAT goes in them. If you also sell into the US or Canada, the tax you
collect under a rate placed in a state or a province is kept on that rate's own
account and left out of boxes 1 to 5; it belongs to another return. The sale
itself still counts toward your turnover in box 6.

Start with **Your VAT scheme** and set it to what you agreed with HMRC:
**Standard** or **Flat Rate Scheme** (with your sector's flat rate), and
whether VAT counts when the invoice is raised or when the money moves, which is
cash accounting. Flat rate and cash accounting can be combined.

Then connect: enter your VAT number, **Sign in at HMRC**, copy the code HMRC shows you back into the
screen, and press **Connect**. From there:

1. **What is due?** asks HMRC which periods are open.
2. **Prepare it** shows the nine boxes for the period HMRC named, worked out
   from the books at that moment. Boxes 6 to 9 are whole pounds, rounded down,
   because that is HMRC's rule. The figures are your books' own and nothing
   converts them, so the screen shows them in the currency your books are
   kept in.
   HMRC takes a return in pounds. If your books are kept in another currency,
   the screen still works the boxes out and says which currency they are in,
   but **File this return** is switched off and says why: convert each box to
   pounds and enter it in HMRC's own online service. Those boxes are shown to
   the cent, 6 to 9 included. Whole pounds is a rule about pounds, so round
   those four once you have converted them.
3. Read the declaration, tick it, and **File this return**. The figures are
   worked out again as it is sent, so what HMRC receives is the books as they
   stand, and the screen shows HMRC's receipt number.

You don't have to connect to see your return. Until you do, **Your VAT
return** sits under the connection: pick the dates and it shows the nine boxes
to copy into HMRC's online service by hand. Books kept in another currency
keep that card after connecting, since their return is never filed from here.

Reverse charge, margin schemes and partial exemption are not modelled. If any
of them applies to you, check the figures against your own records before
filing.

:::note[Filing needs HMRC credentials on the server]
HMRC issues software credentials to whoever runs the instance. Set
`HMRC_CLIENT_ID` and `HMRC_CLIENT_SECRET` in the server's environment, and
`SENTRELLO_PUBLIC_IP`, which HMRC requires on every submission. Returns go to
HMRC's sandbox, under a **Test mode** banner, until `HMRC_LIVE=true` is set as
well. Without credentials the screen shows **Your VAT return** instead: pick
the period, and the nine boxes are worked out from your books, ready to copy
into HMRC's own online service.
:::

## EU VAT and the One Stop Shop

Sell to a consumer in another EU member state and, at first, you charge your
own country's VAT. That holds until your cross-border sales to consumers pass
**€10,000 across the whole union in a calendar year**, either the current one
or the one before it. After that, VAT is due at the rate of your *customer's*
country, on every such sale.

Sentrello watches that line for you, reading it off your issued invoices:
cross-border, unregistered customers, net of VAT, with credit notes
subtracting. Which side of it you are on shows on the invoicing dashboard.
Registering is your decision and your accountant's. What matters here is that
you hear about the threshold rather than discover it.

**Which sales count.** Sales to customers in other member states whose company
record carries no VAT number. A customer with a valid VAT number accounts for
the tax themselves, and a sale at home belongs to your ordinary domestic
return. Neither of those is distance selling.

**The return.** Rather than registering in every country you sell into, you
file one quarterly *One Stop Shop* return through your own member state, and it
covers all of them. **Money → Tax → EU OSS return** shows exactly what that return
asks for, for any quarter: for each member state, at each rate you applied, the
taxable amount and the VAT due, in euro, with the total and the date it has to
be in by, which is the last day of the month after the quarter ends. Save it as
a file for your records. The paperwork behind an OSS return has to be
produceable for ten years.

The screen appears once you tell Sentrello you operate in the EU, under
Settings → Your business.

**If your books are not in euro.** The return is filed in euro, and the rate is
not yours to choose. It is the European Central Bank's rate for the last day of
the quarter, or the next day it published. Record that rate on
Money → Settings → Tax and currency, and the figures convert
exactly, with the screen saying it used the prescribed one.

With no euro rate recorded at all, no figures are shown — a return that is
plausible and wrong is worse than one that is late. With an older rate on file
and none for the quarter's end, the figures are converted at the most recent
one and the screen says so, in as many words, so what you are looking at is
an estimate you can act on rather than a blank page. Record the right rate and
it stops being an estimate.

**Corrections.** A return you have filed cannot be amended. So a credit note
raised against an earlier quarter's invoice appears in the *corrections* panel
of the current return instead, naming the quarter it relates to, which is how
the scheme handles it. Corrections are accepted for three years from the date
the original return was due. One that falls outside that window is flagged
rather than quietly included.

**It computes; it does not file.** Nothing is sent anywhere. You submit the
return through your own member state's portal, and the deadline is yours.

## Structured e-invoices, and sending them

In much of the EU a PDF is no longer an invoice. Italy, France, Germany and
Poland require a structured format, and ViDA extends that across the union —
so a business in Milan cannot legally issue from a system that only produces
a document to look at.

Sentrello builds the structured document itself: EN 16931 as UBL, in three
profiles. The bare European norm, Peppol BIS Billing 3.0 for the network most
reception mandates mean in practice, and XRechnung for German public bodies.
Each is offered on the invoice only when it would actually validate, and when
it would not, the screen says what is missing in plain words rather than
letting you download something that will be rejected two weeks later.

**If your business is in the United States or Canada, none of this appears**,
and that is deliberate rather than unfinished. EN 16931 is a VAT document from
end to end — there is nowhere in it to put an EIN or a GST number without
declaring it to be a VAT registration, and neither country asks anybody for
one. Your customers get the PDF, which is what they are expecting.

### Sending it over Peppol

Peppol is a network you join through an access point. **The account is
yours.** You sign up with a provider, they bill you per document, and your
invoices travel in your name — Sentrello holds no account with anybody and
ships no keys.

Connect one under **Invoice settings → Sending over Peppol**:

1. Open an account with an access point. Storecove is supported today, and
   the interface behind this is deliberately replaceable. Ask them for a
   sandbox key while you are setting the account up — a test account is
   issued to the business holding the contract, which is you.
2. Paste the API key and the legal entity id from their dashboard. The key is
   encrypted before it is stored, and is never shown again — only its last
   few characters, so you can tell which key it is.
3. Leave **This is a sandbox key** ticked while you try it. The tick is a
   label rather than a barrier: it is how the screen tells you which key is in
   there, and it changes no address — your access point's own sandbox key is
   what cannot reach the live network, and that is their rule, not ours. Walk
   the whole path on it, then come back and untick.
4. Press **Test the connection**. It answers with the registered name of the
   business the key belongs to, which is also how you know the key and the
   entity id are the pair you meant.

A **Send over Peppol** button then appears on any invoice the network would
accept. Every attempt is recorded against the invoice — including the ones
that were refused, with the access point's own reason — because "we never
received it" is a conversation that needs an answer with a reference in it.

Your customer needs an electronic address for this to go anywhere. Most EU
businesses are addressed by their VAT number, which Sentrello uses when no
explicit Peppol identifier is set.

:::warning[Walk it with a sandbox key before you rely on it]
Every part of this is built and tested, and the connection has been proved
against a real access point — an invalid key comes back refused, from their
servers, not ours. **What nobody has done yet is watch an invoice travel the
live network.**

That gap will not close here, and the reason is the same one that makes the
account yours. A sandbox is issued by an access point to the business holding
the contract with them; Sentrello holds no such contract and does not intend
to, so we asked for one and were told exactly that. It is yours to request,
and providers set them up routinely.

So if a mandate is the reason you are here, do step 3 properly: connect with a
sandbox key, send one, and read what comes back, before the first real invoice
depends on it. If something goes wrong there, tell us — that is a conversation
we would rather have with you than not have at all.
:::

## The catalog

Products and services you invoice for repeatedly live in a price list, each with
a code, a description and a kind. Add one to an invoice and the rest fills
itself in.

## What your documents look like

Your invoices and quotes carry a **letterhead**, set under **Money → Settings →
Invoice settings**. Press **Start from this** on one of the three shapes
(Classic, Modern or Compact) or **New letterhead**, then give it:

- a color for the headings and rules,
- the paper, Letter or A4,
- text **Above the lines** and **Below the totals**, which is where bank
  details and terms usually go,
- and, once it is saved, your logo.

**Use this one** makes a letterhead the default. Keep more than one and the
invoice form lets you pick which a document wears.

There is no template language to learn, and nothing a customer typed can run
as code on the page. When your customer opens the link, **Save as PDF** prints
the page through their browser, at the paper size you chose. Sentrello does not
make the PDF itself, so it looks the same as the page they are reading.

## Deleting

Documents go to a trash you can restore from, the **Deleted** tab, rather than
disappearing. An
invoice that has posted to the ledger cannot vanish at all, since the books
would stop balancing. It is credited instead, which is what an accountant
expects to see.
