---
id: work-kinds
title: Work Kinds & Capabilities
sidebar_label: Work Kinds
---

# Work Kinds & Capabilities

Every [Work](./creating-a-work.md) carries a **kind** — `website`, `landing-page`, `blog`, `directory`, `awesome-repo`, `repo`, `app`, `knowledge-base`, `store`, plus a few the platform mints for you. You pick it once, at creation, and it decides what the Work _has_: which tabs appear in its workspace, which metric tiles the Overview shows, which repositories are provisioned, and which [website template](./website-templates.md) the generator reaches for when you have not chosen one yourself.

The vocabulary and the per-kind capability registry live in one shared package (`@ever-works/contracts`: `work-kind.ts` and `work-capabilities.ts`), so the API, the agent runtime and the dashboard all give the same answer to "what does this Work support?". A Landing Page never shows an Items tab or a "Total Items: 0" tile, and a Directory keeps everything it always had.

## The vocabulary

| Kind             | Label on screen | How it is created                                                                                                                                                                                                                                      | What it is                                                                                                                                                                                                                                                                       |
| ---------------- | --------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `website`        | Website         | **Website** chip on `/new` or `/works/new`                                                                                                                                                                                                             | A multi-page site for a business, service, or brand — generated content + code.                                                                                                                                                                                                  |
| `landing-page`   | Landing Page    | **Landing Page** chip on `/new` or `/works/new`                                                                                                                                                                                                        | A focused one-pager — waitlists, product launches, webinar signups, lead capture. `landing` is accepted as an alias and normalized to `landing-page`.                                                                                                                            |
| `blog`           | Blog            | **Blog** chip on `/new` or `/works/new`                                                                                                                                                                                                                | A blog with categories, RSS, code highlighting, and SEO-ready content.                                                                                                                                                                                                           |
| `directory`      | Directory       | **Directory** chip on `/new` or `/works/new`                                                                                                                                                                                                           | A curated directory site with search, filters, and structured item data.                                                                                                                                                                                                         |
| `awesome-repo`   | Awesome Repo    | **Awesome Repo** chip on `/new` or `/works/new`                                                                                                                                                                                                        | An awesome-list repo — markdown index, categorized links, and refreshable metadata.                                                                                                                                                                                              |
| `repo`           | Repository      | **Repository** chip on `/new` or `/works/new` — both route to `/works/new?mode=manual&kind=repo`, which opens the Repository form; the composer text is treated as the repo URL                                                                        | An existing code repository registered as a Work so Tasks, Goals and fleet runs attach to it. Nothing is generated: its data repository IS the code repository.                                                                                                                  |
| `app`            | App             | **App** chip on `/new` or `/works/new` → `/works/new?mode=manual&kind=app`, which opens the App form (the chip ships with that form; the kind, its capabilities and its API land first). The chip is **fail-closed** — see the feature-flag note below | An existing GitHub repository the platform runs: it is linked, forked or copied into your account, and that copy **is** the Work Repository which Builds and Deployments target. Unlike `repo`, it deploys — and unlike every generated kind, its code is not generated for you. |
| `knowledge-base` | Knowledge Base  | **Knowledge Base** chip on `/new`, `/works/new` or the `/works` composer, or the **Knowledge Base** chip on the ever.works home page, which hands the prompt to `/onboarding`                                                                          | A help centre: how-to guides and reference articles grouped in sections, published as the pages of the general `web` template.                                                                                                                                                   |
| `store`          | Store           | **Store** chip on `/new`, `/works/new` or the `/works` composer while the `works-store` flag is on (an inert **Soon** chip while it is off — see below), the **Store** chip on the ever.works home page, or the API                                    | A product catalog: products with a price, categories and tags, generated by the directory item pipeline and published by the directory template. No checkout yet.                                                                                                                |
| `company`        | Company         | The live **Company** chip is on `/new` only → opens the Register-Company dialog (on `/works/new` it renders as an inert **Soon** chip)                                                                                                                 | An organizational shell that backs an Organization. It is never produced by the general create path — see [Company Builder](./company-builder.md).                                                                                                                               |
| `campaign`       | Campaign        | **Start a campaign** button on `/works/new` → `/works/new/campaign`                                                                                                                                                                                    | The artifact home for a go-to-market pipeline: lead lists, drafts waiting at the review gate, period reports. Minted only by campaign activation.                                                                                                                                |
| `project`        | Project         | `POST /api/works/projects` only, behind `EVER_WORKS_PROJECT_WORKS_ENABLED` (default off). No chip yet                                                                                                                                                  | A repo-less Work for plain project tracking — and the Ever Works side of a Gauzy project. No repositories, no deploy, no generator: its Tasks run without a repository.                                                                                                          |
| `default`        | Work            | Any Work created before kinds shipped, or created without a `kind` (the CLI's `work create`, the REST API with `kind` omitted)                                                                                                                         | The column default. Behaves **exactly like `directory`** — every existing Work keeps the full directory feature set.                                                                                                                                                             |

Three rules apply everywhere a kind is read or written:

- **Unknown values never crash anything.** `work.kind` is stored as an open string, so a newer server can ship a kind an older dashboard has not heard of. Every consumer routes the value through `normalizeWorkKind()`, which trims, lower-cases, maps `landing` → `landing-page`, and falls back to `default` for anything it does not recognize.
- **The create path cannot mint `company`, `campaign` or `project`.** Sending `kind: "company"` to `POST /api/works` is coerced to `default`; a Company Work only comes out of the Register-Company flow (`WorkLifecycleService.createCompanyWork`), a Campaign Work only out of campaign activation (`createCampaignWork`), and a Project Work only out of `POST /api/works/projects` (`createProjectWork`), which answers `400 project_works_disabled` unless the API has `EVER_WORKS_PROJECT_WORKS_ENABLED=true` (exactly that string; default off).
- **Kind is create-only.** `UpdateWorkDto` has no `kind` field, so a `PUT /api/works/:id` carrying one is rejected with `400`. A rename or any other update leaves the persisted kind untouched.

The dashboard's **Store** chip creates a Store Work like any other kind chip, and it is gated by the `works-store` flag like every other chip: while that flag resolves to `false` (the hosted platform today) it renders as an inert **Soon** chip on `/new`, `/works/new` and the `/works` composer; on installs without PostHog it is live. While the flag is off, the dashboard's create actions (the chat assistant's included) refuse a Store Work as well; with it on, the chat assistant creates one when you ask it for a store. A Store Work can also be created from the **Store** chip on the ever.works home page or with `kind: "store"` through the API — see [Store Builder](./store-builder.md).

:::tip Feature flags
Each chip is gated by a `works-<kind>` PostHog flag evaluated server-side (`apps/web/src/lib/feature-flags/work-kinds.ts`). The gate fails **open**: no PostHog key, a missing flag, a timeout or an error all leave the chip enabled, so self-hosted installs get every kind. Only a flag that resolves strictly to `false` turns a chip into "Soon", and a flag-disabled kind cannot be deep-linked through `?kind=` either.

**`app` is the one exception — it fails closed.** The App surface is unfinished, so "we could not tell" must mean _absent_. With PostHog configured, the **App** chip — once it ships — renders only when the `works-app` flag resolves strictly to `true`; a missing flag, a timeout or an error hides it. With no PostHog key there is no flag to ask, and the chip follows the web deployment's own `EVER_WORKS_APP_WORKS_ENABLED` (on only for exactly `true`, default off). The API checks its own copy of that variable before it inspects a repository for, or creates, an App Work, so set it on both deployments and keep the flag in step with it. Every other `works-<kind>` flag keeps the fail-open behaviour above.
:::

## Capability matrix

The registry (`WORK_KIND_CAPABILITIES`) is a **hide-list for the new kinds, never an allow-list for the old ones**: `default` and `directory` share one capability object, and it carries everything.

| Capability                                              | `directory` / `default` | `awesome-repo`  | `blog`          | `website`       | `knowledge-base`   | `store`            | `landing-page` | `repo` | `app` | `company` | `campaign` | `project` |
| ------------------------------------------------------- | ----------------------- | --------------- | --------------- | --------------- | ------------------ | ------------------ | -------------- | ------ | ----- | --------- | ---------- | --------- |
| Items surface (tab, `/items` routes, submissions)       | Yes — **Items**         | Yes — **Items** | Yes — **Posts** | Yes — **Pages** | Yes — **Articles** | Yes — **Products** | No             | No     | No    | No        | No         | No        |
| Taxonomy (categories, tags, collections + tiles)        | Yes                     | Yes             | Yes             | No              | Yes                | Yes                | No             | No     | No    | No        | No         | No        |
| Comparisons (generator sub-tab + endpoints)             | Yes                     | No              | No              | No              | No                 | No                 | No             | No     | No    | No        | No         | No        |
| Community pull-request intake                           | Yes                     | Yes             | No              | No              | No                 | No                 | No             | No     | No    | No        | No         | No        |
| CSV / Excel item import & export                        | Yes                     | Yes             | No              | No              | No                 | Yes                | No             | No     | No    | No        | No         | No        |
| Source-URL validation for items                         | Yes                     | Yes             | No              | No              | No                 | Yes                | No             | No     | No    | No        | No         | No        |
| Deploy (tab + deployment endpoints)                     | Yes                     | Yes             | Yes             | Yes             | Yes                | Yes                | Yes            | No     | Yes   | No        | No         | No        |
| Builds (the build capability, APW-05)                   | No                      | No              | No              | No              | No                 | No                 | No             | No     | Yes   | No        | No         | No        |
| App environment + dependencies (APW-07)                 | No                      | No              | No              | No              | No                 | No                 | No             | No     | Yes   | No        | No         | No        |
| Knowledge base (the **Memory** tab)                     | Yes                     | Yes             | Yes             | Yes             | Yes                | Yes                | Yes            | Yes    | Yes   | Yes       | Yes        | No        |
| Data repository (`{slug}-data`)                         | Yes                     | Yes             | Yes             | Yes             | Yes                | Yes                | Yes            | Yes    | No    | Yes       | Yes        | No        |
| Provider repository (`{slug}`, the browsable markdown)  | Yes                     | Yes             | Yes             | Yes             | Yes                | Yes                | Yes            | No     | No    | Yes       | Yes        | No        |
| Work repository (`{slug}-website`, the template output) | Yes                     | Yes             | Yes             | Yes             | Yes                | Yes                | Yes            | No     | Yes   | No        | No         | No        |

`repo` is the only kind that provisions just the one repository — and it does not provision even that one: a Repository Work is pointed at a code repository you already own, and that existing repository _is_ its data repository. Nothing is created for it, nothing is generated into it, and there is no Deploy tab.

`repo` and `app` are the two kinds whose Tasks are **delivered as pull requests an agent run opens** (`workKindDeliversTasksAsPullRequests` in `@ever-works/contracts`). Two loops rely on that: a [Mission's Task output](./missions.md#output) files Tasks only on Works of these kinds, and a [Goal's loop](./goals.md#the-goals-work) waits while an earlier iteration's pull request on such a Work is still open. An App Work always isolates its Tasks; a Repository Work does so only while its [Task isolation](./task-isolation.md) setting is on, and a Mission files nothing on one where it is off.

`app` is the mirror image. It provisions the **Work Repository** role and never the `data` role: the repository you link, fork or copy holds the app code, which is what Tasks, Builds and Deployments target. It is the one kind whose Work Repository is not template output — nothing is generated into it, the code was already there — so no capability that depends on generated content (items, taxonomy, comparisons, community PRs, item import/export, source validation) applies, the knowledge base stays on, and the Deploy, Builds and App environment surfaces are the point of the kind.

`project` (EW-P2-4) is the one kind with **no repository at all**: nothing is created at the provider, nothing is generated, built or deployed, and a Task on a Project Work runs without a repository (`resolveTaskRepository` answers none, so no workspace is provisioned, a fleet run is refused with "no repository to work in", and the agent git tools refuse to commit or open a pull request). The generation, item, comparison, community-PR and deploy routes refuse it the way they refuse `repo`. The knowledge base is off for now, because KB documents mirror to the Work's git repository.

The three repository rows use the persisted `RepositoryRole` names. On screen they are labelled **Data Repository**, **{provider} Repository** (for example "GitHub Repository") and **Work Repository**; the last one is the template checkout and is not always a website.

### Metric tiles on the Overview tab

The Overview tile set is also per kind (`metrics` in the registry, rendered by `WorkStats`). Tiles marked with an asterisk are provider-backed: they read **"Connect analytics to see this"** until an analytics provider is connected to the Work, because a site that has never had analytics has _unknown_ page views, not zero.

| Kind                    | Tiles, in order                                                                  |
| ----------------------- | -------------------------------------------------------------------------------- |
| `directory` / `default` | Total Items · Categories · Comparisons · Generation Status · Days Active         |
| `awesome-repo`          | Total Items · Categories · Tags · Generation Status · Days Active                |
| `blog`                  | Posts · Page Views\* · Registered Users · Deploy Status · Days Active            |
| `website`               | Page Views\* · Registered Users · Sessions\* · Deploy Status · Generation Status |
| `landing-page`          | Page Views\* · Conversions\* · Deploy Status · Days Active                       |
| `knowledge-base`        | Total Items · Categories · Page Views\* · Deploy Status · Generation Status      |
| `store`                 | Total Items · Categories · Page Views\* · Deploy Status · Generation Status      |
| `repo`                  | Agents · Open Tasks · Days Active                                                |
| `app`                   | Agents · Open Tasks · Deploy Status · Days Active                                |
| `company`               | Works · Team Members · Agents · Open Tasks · Days Active                         |
| `campaign`              | Agents · Open Tasks · Conversions\* · Days Active                                |
| `project`               | Agents · Open Tasks · Days Active                                                |

## What that means on screen

The Work workspace (`/works/:id`) draws its tab strip from the registry (`WorkTabs.tsx` calls `getWorkCapabilities(work.kind)`):

- **Directory, Awesome Repo and older `default` Works** show the familiar strip: Overview · Activity · **Items** · Tasks · Pull requests · Memory · Worker · Plugins · Deploy · Settings.
- **Blog Works** show the same strip, but the third tab reads **Posts**.
- **Website Works** show **Pages** instead of Items.
- **Knowledge Base Works** show **Articles** instead of Items; an article's category is the section it is listed under.
- **Store Works** show **Products** instead of Items, and keep CSV import/export and source-URL checks for their product links.
- **Landing Page Works have no Items tab at all.** The tab disappears rather than showing an empty list that can never be filled. The `/works/:id/items` route stays mounted, so a bookmarked URL still opens.
- **Company and Campaign Works** have `deploy` switched off. They are created without a website repository and with `deployProvider: null` (they also do not count against the Ever Works Deploy quota), so there is nothing to deploy and no Deploy tab; the Memory tab stays, because the company manifest or the campaign brief belongs in the knowledge base.
- **Project Works** show the Tasks-centred strip: no Items, no Deploy, no Memory, no repository cards in Settings — the Work exists to hold Tasks, Goals and its team.
- **App Works** show the strip **without Items** — their Work Repository is the app code you linked, forked or copied, not generated content — and keep **Deploy**. The **Builds** and **App environment** surfaces are the kind's own additions and arrive with the App runtime (APW-05 and APW-07); the Memory tab stays, because the app's runbook and decisions live with the Work.
- The **{provider} Repository** opt-out card in **Settings** only renders when the kind provisions that repository (`repos.work`), which today is every kind except `repo` and `app`.

## Kind-aware default website template

The kind also picks a sensible default [website template](./website-templates.md) — but only when nothing more specific is set. `WebsiteTemplateResolverService.resolveForWork` walks this order at **website-generation time**:

```mermaid
flowchart TD
    A[Work needs a website template] --> B{websiteTemplateId set on the Work?}
    B -->|yes| C[Use it — unknown id is an error]
    B -->|no| D{Saved default website template for this user?}
    D -->|yes| E[Use the saved preference]
    D -->|no| F{Kind default?}
    F -->|website / landing-page / blog / knowledge-base| G[web — general-purpose Next.js]
    F -->|directory / awesome-repo / store / default / anything else| H[classic — the directory template]
```

| Kind                                                                          | Default template                                                                        |
| ----------------------------------------------------------------------------- | --------------------------------------------------------------------------------------- |
| `website`, `landing-page` (and the alias `landing`), `blog`, `knowledge-base` | `web` — the general-purpose Next.js template (marketing pages, no directory data model) |
| `directory`, `awesome-repo`, `store`, `default`, unknown                      | `classic` — the original directory template (or the admin-configured system default)    |

Two details worth knowing:

- **The default is resolved late.** Creating a Work with `kind: "blog"` leaves `websiteTemplateId` `null` in the create response and on every later `GET`; the `web` default is applied only when the website repository is first generated. This is deliberate so that a saved user preference set _after_ creation still wins.
- **An explicit choice beats the kind.** Pick **Classic** in the template selector for a Website Work and the Work stays on `classic`; pick **Website** (`web`) for a Directory and it stays on `web`. The `web-minimal` (Astro) variant is always opt-in, the same way `minimal` is for directories. `GET /api/templates?kind=website` lists every website template you can pick, with `classic` reported as `defaultTemplateId`.

## Per-kind `.works/works.yml` sections

The [`.works/works.yml`](./works-config.md) file in a Work's data repository is versioned (schema v2), and v2 adds exactly three optional root keys: `version`, `kind` and `spec`. `spec` is discriminated on the kind, so per-kind settings nest under it instead of crowding the flat root namespace:

```yaml
version: 2
kind: blog
name: Indie Game Dev Journal
initial_prompt: Personal blog about indie game development with postmortems and tooling tags
spec:
    authors:
        - name: Ada
          bio: Solo developer, shipping one prototype a month.
    taxonomies:
        categories: [Postmortems, Tooling, Business]
        tags: [godot, pixel-art, steam]
    feed:
        enabled: true
    pagination:
        per_page: 10
    generation:
        cadence: weekly
        topics_prompt: Lessons from shipping small games; keep each post under 1200 words.
        posts_per_run: 2
```

`spec.kind` may be omitted when the root already says `kind:`. Every field is optional — the file is a partial override of platform defaults, never a complete description — and every object preserves keys it does not recognize, so a key written by a newer server or by hand round-trips back to your repository intact. A **known** kind is validated strictly (`posts_per_run: "three"` is an error); a genuinely unknown kind passes through with a warning.

`generation.posts_per_run` (blog), `generation.pages_per_run` (website) and `generation.articles_per_run` (knowledge base) set how many posts, pages or articles every run writes, the first run included: a whole number from 1 to 12. Without one, the built-in counts apply: 5 posts on the first run and 3 on each later one, 4 and 2 pages, 6 and 3 articles. A run ignores a value that is not a whole number of at least 1 and writes 12 for a larger one; `works validate` reports both.

| Kind             | `spec` fields                                                                                                                                                                                                                 |
| ---------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `website`        | `template`, `pages[]` (`path`, `title`, `prompt`), `nav.header[]` / `nav.footer[]` (`label`, `href`), `generation.pages_per_run`, `branding`, `seo`, `analytics.provider`                                                     |
| `landing-page`   | `template`, `hero` (`headline`, `subheadline`, `cta.label`, `cta.href`), `sections[]` (`type`, `title`), `capture` (`enabled`, `destination`), `branding`, `seo`, `analytics.provider`                                        |
| `blog`           | `template`, `content_dir`, `authors[]` (`name`, `bio`), `taxonomies.categories[]` / `taxonomies.tags[]`, `feed.enabled`, `pagination.per_page`, `generation` (`cadence`, `topics_prompt`, `posts_per_run`), `branding`, `seo` |
| `knowledge-base` | `template`, `generation.articles_per_run`, `branding`, `seo`                                                                                                                                                                  |
| `directory`      | `template`, `categories[]`, `tags[]`, `item_fields[]` (`name`, `type`), `sources[]` (`url`), `submissions` (`enabled`, `moderation: auto \| manual`), `comparisons.enabled`, `branding`, `seo`                                |
| `awesome-repo`   | `template`, `source` (`repo`, `branch`, `file`), `sync.cadence`, `readme` (`header`, `footer`, `overwriteDefaultHeader`, `overwriteDefaultFooter`, `toc`, `badges[]`), `enrich.enabled`                                       |
| `company`        | `organization`, `company_manifest` (path to the `agentcompanies/v1` sidecar), `departments[]` (`name`), `staffing[]` (`role`, `agent`), `branding`                                                                            |

`cadence` values are `hourly`, `daily`, `weekly` or `monthly`. There is no `campaign` spec: a Campaign Work has no data-repository generator, so its configuration lives in the campaign brief and its Goal instead. A `default` Work's file stays byte-identical to what was written before v2 existed.

## Where you pick a kind

### How to: create a Work of a given kind from the dashboard

1. Click **+ New** in the sidebar (`/new`). The chip row reads Mission · Idea · Agent · Task · **Website** · **Landing Page** · **Blog** · **Directory** · **Awesome Repo** · **Knowledge Base** · Repository · Company · **Store** (with App after Repository where it is switched on, and Store marked **Soon** while `works-store` is off).
2. Pick a kind chip. The chip drops that kind's example prompt into the composer (for example _"Personal blog about indie game development with postmortems and tooling tags"_) and a one-line description of the kind appears under the row — edit the prompt to describe your own site.
3. Submit. Work kinds are forwarded to `/works/new?mode=ai&kind=<kind>` with your prompt preserved; the Company chip opens the **Register-Company** dialog instead.
4. On `/works/new` the same kind chips sit under the composer — Website through Knowledge Base, Repository, App where switched on, and **Store** — followed by an inert **Company** (Soon) chip, since the live Company flow lives on `/new` — so you can also start there directly. **Create with AI** hands the prompt to the chat and opens the AI creator form; **Create Work Manually** and **Import Existing Work** are the non-AI paths described in [Creating a Work](./creating-a-work.md), and **Start a campaign** leaves the website flow for `/works/new/campaign`.
5. In the AI creator, the **Work Templates** picker filters its blueprints by the kind you chose: `website` → `website`, `landing-page` → `landing`, `blog` → `blog`, `directory` → `directory`, `awesome-repo` → `awesome`, `knowledge-base` → `website`, `store` → `store`. Your kind's chip is listed first, other types with at least one selectable blueprint follow, placeholder blueprints are hidden, and switching kind resets the picker.
6. Optionally pick a website template in the sidebar selector. Leave it on the default and the kind decides (`web` for Website / Landing Page / Blog / Knowledge Base, `classic` for Directory / Awesome Repo / Store).
7. Create. The kind is persisted on the Work and shown as a kind badge in the Work header and on the Works list cards, and as **Type** in the Overview's Work info card.

Deep links work the same way: `/works/new?kind=directory&prompt=...` pre-selects the chip and seeds the prompt. `/new?type=company` opens the Register-Company dialog on load.

### How to: set a kind through the REST API

`POST /api/works` accepts an optional `kind` alongside the usual fields:

```bash
curl -X POST "https://api.ever.works/api/works" \
  -H "Authorization: Bearer $EVER_WORKS_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{
    "name": "Indie Game Dev Journal",
    "slug": "indie-game-dev-journal",
    "description": "Postmortems and tooling notes from a solo studio",
    "organization": false,
    "kind": "blog"
  }'
```

The response is the usual envelope — `{ "status": "success", "work": { ..., "kind": "blog", "websiteTemplateId": null } }` — and the kind is echoed by `GET /api/works/:id` and in the `GET /api/works` listing. Input is normalized at the boundary (`normalizeCreateWorkKind`, enforced by `@IsIn` on `CreateWorkDto`):

| You send                                         | Persisted                      |
| ------------------------------------------------ | ------------------------------ |
| `"blog"`, `" WEBSITE "`                          | `blog`, `website`              |
| `"landing"`                                      | `landing-page`                 |
| `"company"`, `"campaign"`                        | `default`                      |
| unknown string, number, `null`, `""`, or omitted | `default`                      |
| any unknown extra property                       | `400` (`forbidNonWhitelisted`) |

To pin a template at the same time, add `"websiteTemplateId": "classic"` (or `"web"`, `"minimal"`, `"web-minimal"`); an unknown id is a `400`.

The CLI's interactive `work create` command does not ask for a kind today, so Works created there carry `default` and behave as directories — use the dashboard or the API when you need a different kind.

## What is early, and what is not a kind

:::caution Blog, Website, Landing Page and Knowledge Base Works are early
These four kinds are fully wired at the platform level — the chip, the persisted `kind`, the capability registry, the `web` website template default and the per-kind `works.yml` spec all ship.

**Blog Works generate a blog.** Generation follows the kind: a `blog` Work does not run the directory items pipeline. It writes the blog's home-page copy and a first set of posts (five on the first run, three more on each later run, none repeating an earlier title), each with a section and tags. `spec.generation.posts_per_run` in `.works/works.yml` sets how many posts every run writes instead, first run included (a whole number from 1; anything above 12 writes 12; a value that is not a whole number is ignored). The posts are the Work's items, so the **Posts** tab lists them; the copy is stored as `site.yml` in the data repository. Because the `web` template reads its copy from `apps/web/lib/site.config.ts` and its posts from `apps/web/content/blog/`, and the website repository is reset from its template on every generation and template update, the platform writes both files back into the website repository right after each reset. A blog pinned to a template other than `web` keeps its content in the data repository only.

**Landing Page Works generate a landing page.** A `landing-page` Work writes the copy of every home-page section of the `web` template from your prompt — hero, features, how it works, testimonials (attributed to a kind of customer, never an invented name), plans, FAQ and the closing call to action — and has no items. The copy is stored as `site.yml` and rendered into `apps/web/lib/site.config.ts` the same way as a blog's, and the template's sample blog posts are removed. Each run rewrites the copy from the current prompt.

**Website Works generate a business site.** A `website` Work writes its home-page copy (services, how you work, packages, FAQ) and a first set of pages — four on the first run, two more on each later run, or `spec.generation.pages_per_run` on every run — each with the menu section it belongs to. The pages are the Work's items, so the **Pages** tab lists them, and the copy is rendered into `apps/web/lib/site.config.ts` like a blog's. The generated pages are written to `apps/web/content/pages/<slug>.md` (`title`, `description` and the planned `order` in the front matter); a `web` template that has the pages route publishes them at `/pages/<slug>` and links them in that order. In the blueprint catalog the `blog`, `landing` and `awesome` facets are still placeholders in the `ever-works/works` blueprint manifest the platform fetches (and the picker hides placeholder blueprints), while `website` already has a selectable marketing-site blueprint. All three kinds also write the copy of the **About** page (a short story and up to three value cards; the model is told not to invent founding years, founders or customer numbers). It is rendered into `site.config.ts` when the website's copy of the template supports it, and the template's own About story stays otherwise. Scheduled updates re-run each kind's own generation on the cadence you set: a blog adds posts, a website adds pages, a knowledge base adds articles, a landing page rewrites its copy, and a directory runs the items pipeline.

**Knowledge Base Works generate a help centre.** A `knowledge-base` Work writes its home-page copy (the topics it covers, how to use it, an FAQ and an About page; no plans and no testimonials, so the template hides those sections) and a first set of articles — six on the first run, three more on each later run (or `spec.generation.articles_per_run` on every run), none repeating an earlier title. The articles mix how-to guides (numbered steps) and reference articles (lists or tables to look things up), each in one of two to four sections such as "Getting started" or "Reference"; a later run reuses the sections the knowledge base already has. The articles are the Work's items, so the **Articles** tab lists them and their sections are its categories. They are written to `apps/web/content/pages/<slug>.md` with the section name as `section` in the front matter; a `web` template that groups pages by section lists them on its `/pages` index and in its footer, one group per section, and the header's **Articles** link opens that index. On a copy of the template without the index, the copy's links to it point at the home page's topics instead.
:::

- **Store Works are early.** A `store` Work runs the directory item pipeline with a product-catalog brief placed before your prompt: every item is a product, with its name, a short description that ends with its price as text ("Price: $24.00", or "Price on request" when the seller states none; the model is told never to invent one), a category, tags and the product's own page as its source URL. The platform also copies that price into the product's `price` field in its YAML (`price: $24.00`, or `Price on request`; nothing when the description states none). A directory template with the price field shows it on the card and the product page; until the published `classic` template has it, the price text at the end of the description is what visitors see, so it stays there; a new Store's data repository labels its items "Product" / "Products" (`item_name` / `items_name` in `.works/works.yml`). There is no checkout and no payment: each product links to its source page. [Store Builder](./store-builder.md) describes where it is going.
- **App Works are early.** The kind, its capability entry, its snapshot of the `repo` URL rules and the fail-closed `works-app` flag logic exist, but the dashboard's **App** chip and create form have not shipped: turning App Works on does not add a chip to `/works/new` yet. Behind `EVER_WORKS_APP_WORKS_ENABLED` (off by default), the API's repository inspection (`POST /api/works/app-source/inspect`) and App create (`POST /api/works` with `kind: "app"`) have landed, and in the dashboard so have an App Work's **Upstream** tab and its **Settings → App spec** page. Builds, the App environment screens and completed Deployments have not. [App Works](./app-works.md) describes the preview part by part — what works today and what does not.
- **Company and Campaign are real kinds, minted by dedicated flows.** Register a company from the **Company** chip on `/new` (or by opening `/new?type=company` directly) — the platform creates a `company` Work and, once registration completes, the Organization it backs; the flow is described in [Company Builder](./company-builder.md) and [Tenants & Organizations](../advanced/teams-and-organizations.md#the-register-company-flow). Start a campaign from `/works/new/campaign`: one brief (name, objective, optional target value and unit, channels) provisions the `campaign` Work, a Goal for the objective, the prebuilt go-to-market Agents and the first pipeline Tasks in a single call.
- **Older Works are not second-class.** Every Work created before kinds existed is `default`, which is the full directory feature set — nothing was taken away.

## Related

- [Creating a Work](./creating-a-work.md) — the AI / Manual / Import paths the kind chips feed into
- [Website Templates](./website-templates.md) — `classic`, `minimal`, `web` and `web-minimal`, and how to switch
- [Work Templates](./work-templates.md) — the Templates catalog and blueprint forks the picker draws from
- [`.works/works.yml` Configuration](./works-config.md) — the root keys the per-kind `spec` sits beside
- [Taxonomy System](./taxonomy-system.md) · [Collections](./collections.md) · [Comparisons](./comparisons.md) — the item-side capabilities in the matrix
- [Community PR Processing](./community-pr-processing.md) · [Item Source Validation](./item-source-validation.md) · [Work Import](./work-import.md) — directory- and awesome-only capabilities
- [Knowledge Base](./knowledge-base.md) — the one capability every kind keeps
- [Company Builder](./company-builder.md) · [Store Builder](./store-builder.md) — the kind minted by its own flow, and the store's roadmap
