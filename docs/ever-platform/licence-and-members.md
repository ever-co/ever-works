---
id: licence-and-members
title: Licence and members on a self-hosted installation
sidebar_label: Licence and members
description: What a self-hosted Ever Works installation shows its owners and administrators about its licence and its members. It only suggests. Nothing is required, nothing is blocked and nothing is sent while the installation is not connected.
---

# Licence and members on a self-hosted installation

Ever Works is free under AGPL. A self-hosted installation works in full with no account on Ever
Platform, no licence and no connection, for any number of members and agents.

What this page describes is a **suggestion**: the installation tells its owners and administrators
how many members it has, what a licence covers, and where to get one. It never holds anything back.

## What is never done

- **Nothing is required.** There is no licence key to enter, in setup or anywhere else.
- **Nothing is blocked.** Inviting a person, accepting an invitation and creating an agent succeed
  whatever the count is. There is no countdown, no reduced mode and no dialog that must be answered.
- **Nothing is shown to a regular member.** Only owners and administrators see any of it.
- **Nothing is shown on Ever Works cloud.** An installation operated by Ever has a plan with seats of
  its own and shows none of this.
- **Nothing new is sent.** The numbers on this page are read from the installation's own database.
  No request leaves the installation for them, connected or not.

## What is counted

**Members** are the people of your workspace plus its active agents: the number the Billing page of
Ever Works cloud calls seats. A person who belongs to several Organizations of the workspace is one
member. A deleted or switched-off agent is not counted.

The count is per workspace. An installation that hosts several workspaces does not add them up: each
owner sees the count of their own.

**Covered** is how many members your licence covers, read from the signed
[entitlement document](./connection.md#entitlement-documents) of a connected installation. When the
installation is not connected, has no document, or the document does not say a number, the number is
unknown. With an unknown number nobody is ever told they are over it.

## Who sees it

An owner or an administrator:

- a platform administrator of the installation;
- the owner of a workspace;
- a member whose role in one of the workspace's Organizations is `admin` or `owner`.

A regular member and a temporary account see nothing: the API answers them `403`.

## What is shown

### The Licence section of Settings

**Settings → Ever Platform → Licence** shows:

| Row           | What it says                                                                                               |
| ------------- | ---------------------------------------------------------------------------------------------------------- |
| Ever Platform | **Connected** or **Not connected**.                                                                        |
| Licence       | The certificate ids (such as `EVER-WORKS-SB-1A2B3C4D`), **Subscription**, or **No licence**.               |
| Plan          | The plan of the licence, when there is one.                                                                |
| Members       | **27 of 25 members** when the number covered is known, **27 members** when it is not.                      |
| Add members   | Where members are added to the licence, on app.ever.co. Shown for a connected installation with a licence. |
| See licences  | Where the licences of Ever Works are listed.                                                               |

Below the rows, a platform administrator of an installation that is not connected gets **Connect to
Ever Platform**, which leads to the [form for a connect code](./connection.md#connecting-in-settings)
on the same page. Where the connection is switched off (`EVER_CONNECT_ENABLED` is not `true`), the
section says how the operator switches it on instead. **Disconnect** is in the connection section of
the same page.

The two addresses on Ever hosts are shown as text. Next to each, **Open** opens it in a new tab, and
a copy button copies it, for when you open it from another computer. Neither is a link: a self-hosted
installation renders no link to an Ever host, so that opening a page of your installation never
contacts one. Your browser contacts the Ever host when you press **Open**, not before.

At most one button of the section is filled, the step its state suggests: **Connect to Ever
Platform** where you can connect, **Open** next to Add members when the installation has more members
than the licence covers, **Open** next to See licences on a connected installation with no licence.

### The members notice

One line, in Settings and the other pages where the installation is managed, when there is something
to say:

| Situation                                                     | The notice                                                                                                                                 |
| ------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------ |
| A licence that covers fewer members than the installation has | "You have 27 members. Your licence covers 25. Add 2 members: $5 per member per month."                                                     |
| No licence, connected or not, and more than 25 members        | "You have 31 members. Free under AGPL. Running it for your business? A licence covers 25 members, and $5 per additional member per month." |
| At or under the number, or the number is unknown              | No notice.                                                                                                                                 |

The notice has one action, a button that opens a page of Ever in a new tab: **Add members** (where
members are added to the licence) in the first situation, **See licences** in the second. It is not a
link, for the same reason as in the Licence section, which shows the same two addresses as text you
can copy. The notice can be dismissed. A dismissed notice returns no sooner than 30 days later, and
only when the gap has grown since. The dismissal is kept in your browser, for your account.

### The setup wizard

On a self-hosted installation that is not connected, the Welcome step of the setup wizard has one
optional card for its platform administrator: **Connect to Ever Platform**, with what connecting
gives (working with other organizations, a public profile and handle, free credits, Ever ID sign-in,
licences and members in one place) and two buttons of the same weight.

- **Connect** opens Settings → Ever Platform in a new tab. The setup stays where it was.
- **Not now** continues the setup at once. The card is not shown to you again.

The card asks for nothing, and the wizard's own **Next** works the same with or without it.

## What is sent, and when

| When                                              | What leaves the installation                                                                                              |
| ------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------- |
| Not connected (the default)                       | Nothing. The count stays in your database, and the Licence section and the notice are built from it there.                |
| You press **Open** or the action of the notice    | Your browser opens that page in a new tab, as with any address you type. The installation itself sends nothing.           |
| You connect                                       | What [Connecting Ever Works to Ever Platform](./connection.md#what-connecting-does) describes, and nothing added by this. |
| Connected, with entitlement documents switched on | The installation reads its signed document from Ever Platform. The member count is not sent for it.                       |

## For operators

The summary behind all of this is one read-only route:

```
GET /api/ever-connect/licence-summary
```

```json
{
	"selfHosted": true,
	"connected": true,
	"licence": { "ids": ["EVER-WORKS-SB-1A2B3C4D"], "planCode": "business", "tier": "paid" },
	"members": { "used": 27, "covered": 25 },
	"state": "over",
	"connectAction": "none",
	"links": {
		"connect": "/settings/ever-platform",
		"addMembers": "https://app.ever.co/o/acme/billing",
		"pricing": "https://ever.works/pricing"
	}
}
```

- `state` is one of `cloud`, `not_connected`, `no_licence`, `covered`, `over`.
- `members.covered` is `null` when the number is unknown.
- `connectAction` says what the person asking can do about the connection: `connect` (the form is in
  Settings), `enable_module` (the operator sets `EVER_CONNECT_ENABLED=true` first), `ask_admin`
  (connecting is the platform administrator's) or `none` (connected, or operated by Ever).
- The route is there whether or not `EVER_CONNECT_ENABLED` is set, needs a signed-in owner or
  administrator, and makes no outbound request.
- A licence is recognised from the installation's entitlement document, which is read only with
  `EVER_CONNECT_ENTITLEMENTS_ENABLED=true`. Without it a connected installation reads as having no
  licence known to it.

An installation counts as operated by Ever, and answers `state: "cloud"`, when
`EVER_INSTALL_SOURCE=cloud`, when `SUBSCRIPTIONS_ENABLED=true` (the plans and seats of Ever Works
cloud are on), or in demo mode. A self-hosted installation sets none of these.

:::note
`SUBSCRIPTIONS_ENABLED=true` switches on the seat limits of Ever Works cloud, which do refuse a
member above the plan. Leave it unset on a self-hosted installation: that is the default, and with it
nothing is ever refused.
:::
