---
id: store-builder
title: Store Builder (eCommerce)
sidebar_label: Store Builder
---

# Store Builder (eCommerce)

> **Status: early.** `store` is a [Work kind](./work-kinds.md). Pick the **Store** chip on the ever.works home page or on the dashboard's `/new` and `/works/new` (or create a Work with `kind: "store"` through the API) and its generation builds a product catalog: the directory item pipeline, told that every item is a product with a price, publishes products with their name, a description that ends with the price as text (also written to the product's `price` field, which a directory template with that field shows on the card and the product page), a category, tags and a link to the product's own page through the directory template. Both Store chips are gated by the `works-store` flag and show as an inert **Soon** chip while it is off. There is no checkout, no commerce backend and no payment integration yet; the rest of this page describes where it's going.

A **Store** is a Work whose output is a working storefront — products, copy, categories, checkout — built from a commerce [template](./website-templates.md) and then _kept running_ by your [Agents](./agents.md). The point isn't to hand you an empty shop. It's to research the catalog, write the product copy, populate the storefront, and keep optimizing it on a schedule. An AI workforce that's built to **act on your business, not just advise it**.

## How a Store fits the model

A Store is the same lifecycle as any other Work, pointed at commerce:

```mermaid
flowchart LR
    M[Mission<br/>'run the best cat-toys store'] --> I[Idea<br/>'storefront for premium cat toys']
    I --> W[Store Work<br/>built from a commerce template]
    W --> R[Agents research products,<br/>write copy, set categories]
    R --> O[Storefront deploys + keeps refreshing]
```

You can start a Store directly when you know exactly what you want, or let a [Mission](./missions.md) propose it as one of several Works needed for a bigger commerce goal.

## Storefront templates and backends

A Store is a **Work of type "Store"** — you choose how it's built:

- **Many storefront templates** — pick from a catalog of eCommerce [templates](./website-templates.md), or bring your own **Custom** template.
- **The backend you choose** — a self-hostable **open-source commerce backend** deployed for you, a **hosted commerce platform**, or one you already run — connected through deployment plugins, so you're never locked to one commerce stack. None of those commerce deployment plugins ships yet; the two `deployment` plugins in `packages/plugins/` today are Kubernetes and Vercel.
- **Grow it over time** — start small and let the Store expand its catalog, content, and experiments as it runs, the same way any [Work](./creating-a-work.md) keeps improving.

## What the Store builder is planned to do

- **Research the catalog** — find products, suppliers, and pricing signals relevant to the store's niche, with sources recorded in the [Knowledge Base](./knowledge-base.md).
- **Write the storefront** — product titles, descriptions, category pages, collection copy, and SEO metadata, on-brand via your KB.
- **Populate and maintain inventory** — add new products as they're found, refresh descriptions, retire dead listings, keep stock data current.
- **Run experiments** — propose and track A/B tests on copy, layout, and merchandising in an experiment notebook, so the storefront keeps improving on evidence, not guesses.
- **Connect commerce + payments** — integrate storefront and checkout through provider plugins (planned: Stripe and other payment/commerce providers).
- **Operate 24/7** — once live, the Store keeps refreshing content and acting on its own under your [budgets and guardrails](./budgets-and-usage.md). See [Autonomous Operation](./autonomous-operation.md).

## Agents for a Store

A Store can be staffed like a small commerce team: a **Merchandiser** Agent that curates the catalog, a **Copywriter** Agent that keeps product pages sharp, an **Analyst** Agent that reads experiment results and proposes the next test. They coordinate through tasks, all scoped to the Store Work. See [Agents](./agents.md).

## You own the store

As with every Work, the storefront's code and content live in **your Git repository** and deploy to **your target**. Nothing about your catalog, copy, or configuration is locked into the platform.

## See also

- [Creating a Work](./creating-a-work.md) · [Website Templates](./website-templates.md)
- [Company Builder](./company-builder.md) · [Autonomous Operation](./autonomous-operation.md)
- [Agents](./agents.md) · [Budgets & Usage](./budgets-and-usage.md)
