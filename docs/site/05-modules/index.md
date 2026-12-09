---
title: Modules
sidebar_position: 0
description: Optional applications, each a working product on its own.
---

# Modules

Each of these is a complete application in its own right. What separates them
from ten separate products is that every one of them knows about the rest of
Sentrello. Every one ships with every instance. Turn on the ones your business
needs and leave the rest switched off.

| Module | What it does |
|---|---|
| [Booking](/modules/booking) | A booking page customers use themselves, and a diary that stays honest |
| [Storage](/modules/storage) | The business's files, and warnings before one expires |
| [Shop](/modules/shop) | Sell online, with orders and money landing in the same books |
| [POS](/modules/pos) | Sell face to face, on the same products, prices and books. An add-on to Shop, and needs it turned on first |
| [Projects](/modules/projects) | The work you have promised — tasks, time and budgets, and the invoice the hours become |
| [Subscriptions](/modules/subscriptions) | Sell the same thing every month, and let a customer manage their own |
| [Shop on your own website](/modules/shop-frontend) | Put the shop on a site built with anything |
| [Newsletter](/modules/newsletter) | Mailing lists and campaigns, done lawfully |
| [Documentation](/modules/docs) | Publish documentation from your own repository |
| [Links](/modules/links) | Short links on your own domain, and what became of the people who followed them |
| [SEO](/modules/seo) | Be found, and know whether you are |

They are built to combine. A booking creates a contact. A shop order posts to
the ledger, and a document attaches to the customer it belongs to. Two modules
sharing one set of records is what stops you typing anything twice.

## Adding one, and stopping one

Every module is listed under Settings → Modules. Press **Set up** when you are
ready for one; nothing is lost by leaving it until then, and
putting one away hides it without deleting anything — switch the diary off for
the winter and it is where you left it in the spring.

Putting one away shuts its front door as well as hiding its screens. A shop
switched off stops selling, a diary stops taking appointments, a signup form
stops collecting addresses — otherwise the orders keep arriving somewhere you
can no longer see. Links you have already sent out are untouched: a receipt
still opens, a booking can still be canceled, and an unsubscribe link still
works. Moving a booking is the exception, since a new time is a new
appointment.

Off means off for your own staff and scripts as well. A module that is put
away, or that nobody has set up yet, answers none of its API: a request to it
gets a 404 saying the module is switched off, whoever sends it and whatever
their role. Turn the module on and the same request goes through. One
exception follows from how the till is built: POS rings up Shop's products, so
while POS is on, Shop's catalogue keeps answering even with the web shop off.

What you have already sold carries on, too. Put Subscriptions away and every
subscription still bills on its date, and subscribers can still pause or
cancel from their own page. To stop the billing, end or pause the
subscriptions first.

**Your records stay in your database.** A module you put away keeps its data.
It is still in your backups, still in an export you take, and the day you turn
the module back on it is where you left it.
