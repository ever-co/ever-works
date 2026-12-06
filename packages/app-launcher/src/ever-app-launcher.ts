import { LitElement, html, nothing, type TemplateResult } from 'lit';

import { isTypeaheadKey, nextSectionedIndex, typeaheadIndex } from './grid-navigation.js';
import { safeLauncherUrl } from './safe-url.js';
import { DEFAULT_LAUNCHER_STRINGS } from './strings.js';
import { styles } from './styles.js';
import type {
	AppLauncherEmptyAction,
	AppLauncherEnvironment,
	AppLauncherItem,
	AppLauncherListResponse,
	LauncherEmptyActionDetail,
	LauncherErrorSection,
	LauncherItemActivateDetail,
	LauncherManageDetail,
	LauncherPanelPosition,
	LauncherRetrySection,
	LauncherShowOptions,
	LauncherStrings,
	LauncherTheme
} from './types.js';

/**
 * `<ever-app-launcher>` — the App Launcher panel of plan §6.2–§6.3, in
 * **host-fed mode** (Ever Works P1): the host sets `data` from
 * `GET /api/me/apps` and translates it through `strings`; the element renders,
 * drives the keyboard and reports what the person did.
 *
 * **The element never navigates on its own.** There is no route and no session
 * in here: `:manage`, `:retry` and `:empty-action` are reports for the host to
 * act on (FR-64, ACC-11-48). The only addresses it links to are a tile's own
 * stored address and the host's `addAppUrl`, each a plain link that opens **in
 * the same tab** (owner, 2026-11-26; a modifier or middle click still opens a
 * new tab, the browser's own behaviour) with no referrer — and a tile only
 * after the cancellable `:item-activate` was not cancelled (ACC-11-40).
 *
 * **Ever apps** is a list of rows (logo on a white tile, name, one line, never
 * the host); **Pinned** and **Your apps** stay tile grids. The last row of
 * **Ever apps** is **+ Add** when the host gives an `addAppUrl` (in-app switcher
 * brief S7).
 *
 * Host-facing surface (plan §6.2):
 *
 * | Kind      | Name                                      | Notes                                             |
 * | --------- | ----------------------------------------- | ------------------------------------------------- |
 * | attribute | `current`                                 | catalog id of the platform to mark **You're here** |
 * | attribute | `theme`                                   | `light` \\| `dark` \\| `auto` (default `auto`), reflected |
 * | attribute | `panel-position`                          | `bottom-end` (default) \\| `bottom-start` \\| `right-start` \\| `right-end`, reflected |
 * | slot      | `trigger-icon`                            | replaces the trigger's 2×2 grid (a host's own mark) |
 * | attribute | `environment`, `catalog-url`, `apps-url`  | P2 self-fetch only; carried, not yet read          |
 * | attribute | `sign-in-available`, `allow-localhost`    | S6 button; FR-32's local-development allowance     |
 * | property  | `data`                                    | `{ items, meta } \\| null` — host-fed mode          |
 * | property  | `addAppUrl`                               | **+ Add**'s address, or `null` (no row)            |
 * | property  | `strings`                                 | `Partial<LauncherStrings>`                        |
 * | property  | `appWorksAvailable`                       | overrides `meta.appWorksAvailable` (FR-64)         |
 * | property  | `loading`, `error`                        | `'catalog'` \\| `'apps'` \\| `null`                   |
 * | method    | `show()`, `hide()`                        | the palette command uses `show()`                  |
 */

/** The custom element's tag name. */
export const EVER_APP_LAUNCHER_TAG = 'ever-app-launcher';

/** `id` of the panel the control points at with `aria-controls` (FR-38). */
export const EVER_APP_LAUNCHER_PANEL_ID = 'ever-app-launcher-panel';

/** `id` of the panel's visible title, which names the `role="menu"` (FR-38). */
export const EVER_APP_LAUNCHER_PANEL_TITLE_ID = 'ever-app-launcher-panel-title';

/** FR-3: 3 columns at a panel width of at least {@link PANEL_TILE_COLUMNS_MIN_WIDTH}. */
export const PANEL_TILE_COLUMNS_MAX = 3;

/** FR-3: 2 columns below that width. */
export const PANEL_TILE_COLUMNS_MIN = 2;

/** FR-3: the 360 px breakpoint between {@link PANEL_TILE_COLUMNS_MAX} and `MIN`. */
export const PANEL_TILE_COLUMNS_MIN_WIDTH = 360;

/** FR-5 / spec §6.2: a cold open renders six skeleton tiles. */
export const SKELETON_TILE_COUNT = 6;

/** The control's icon — a 2×2 grid, i.e. "the apps panel". Decorative only. */
const TRIGGER_ICON = html`
	<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" aria-hidden="true" focusable="false">
		<rect x="3" y="3" width="7" height="7" rx="1.5"></rect>
		<rect x="14" y="3" width="7" height="7" rx="1.5"></rect>
		<rect x="3" y="14" width="7" height="7" rx="1.5"></rect>
		<rect x="14" y="14" width="7" height="7" rx="1.5"></rect>
	</svg>
`;

/** The "+" of the **+ Add** row, drawn on the same white tile as the app logos. Decorative only. */
const ADD_ICON = html`
	<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" aria-hidden="true" focusable="false">
		<path d="M12 5v14M5 12h14" stroke-linecap="round"></path>
	</svg>
`;

/** The initials tile FR-14 falls back to when a platform has no icon. */
function initialsOf(name: string): string {
	return name
		.split(/\s+/)
		.filter((part) => part.length > 0)
		.slice(0, 2)
		.map((part) => part.charAt(0).toUpperCase())
		.join('');
}

export class EverAppLauncher extends LitElement {
	static styles = styles;

	static properties = {
		current: { type: String },
		// Reflected: the `:host([theme=…])` rules in `styles.ts` read the
		// attribute, so a host that sets the property (as every host does,
		// plan §6.2 "properties, never attributes") must still see it applied.
		theme: { type: String, reflect: true },
		panelPosition: { type: String, attribute: 'panel-position', reflect: true },
		environment: { type: String },
		catalogUrl: { type: String, attribute: 'catalog-url' },
		appsUrl: { type: String, attribute: 'apps-url' },
		signInAvailable: { type: Boolean, attribute: 'sign-in-available' },
		allowLocalhost: { type: Boolean, attribute: 'allow-localhost' },
		data: { attribute: false },
		addAppUrl: { attribute: false },
		strings: { attribute: false },
		appWorksAvailable: { attribute: false },
		loading: { type: Boolean },
		error: { attribute: false },
		_open: { state: true },
		_columns: { state: true },
		_activeIndex: { state: true }
	};

	/** Catalog id of the platform the launcher is running inside (FR-13). */
	current = '';

	/** `light`, `dark`, or `auto` (plan §6.2). */
	theme: LauncherTheme = 'auto';

	/**
	 * Where the panel opens relative to the trigger. `bottom-end` (the default)
	 * suits a control at the right end of a top bar; `bottom-start` a control at
	 * the top-left of a sidebar; `right-start` / `right-end` a control in a narrow
	 * column (a collapsed sidebar, an app rail). Under a 640 px viewport the panel
	 * is a bottom sheet whatever this says.
	 */
	panelPosition: LauncherPanelPosition = 'bottom-end';

	/** P2 self-fetch only (FR-10); carried here so a host can set it today. */
	environment: AppLauncherEnvironment = 'production';

	/** P2 self-fetch only. */
	catalogUrl = '';

	/** P2 self-fetch only. */
	appsUrl = '';

	/** Shows the S6 **Sign in** control (spec §6.5, P2). */
	signInAvailable = false;

	/**
	 * FR-32's local-development allowance: accept `http://localhost` and
	 * `http://127.0.0.1` as well as `https`. Off by default — a production
	 * installation must never open a plain-`http` address.
	 */
	allowLocalhost = false;

	/** `GET /api/me/apps` — the host-fed payload (FR-33). */
	data: AppLauncherListResponse | null = null;

	/**
	 * Where **+ Add** leads — the page where a person adds their own apps, in
	 * this environment's Ever Platform (`…/apps?add=app`). `null`, or an address
	 * FR-32 refuses, renders no row: an installation with no Ever Platform link
	 * shows nothing Ever-specific (S7/S8).
	 */
	addAppUrl: string | null = null;

	/** Translated strings; anything the host omits stays English (FR-42). */
	strings: Partial<LauncherStrings> = {};

	/**
	 * FR-64's override for S8. `undefined` means "ask the registry"
	 * (`meta.appWorksAvailable`); an explicit `true`/`false` always wins.
	 */
	appWorksAvailable?: boolean = undefined;

	/** True while the host is fetching/list refreshing (FR-5). */
	loading = false;

	/** Which half of the panel failed, if any (plan §6.2 / spec §6.2). */
	error: LauncherErrorSection | null = null;

	_open = false;
	_columns = PANEL_TILE_COLUMNS_MAX;
	_activeIndex = 0;

	/**
	 * The tile that holds the grid's single tab stop in this render: the active
	 * tile, or the first enabled one when the active tile is inert, so `Tab` can
	 * always reach the grid (FR-40). Derived in `_renderSections`, never set
	 * anywhere else.
	 */
	private _tabStop = -1;

	private _observer: ResizeObserver | null = null;

	// -----------------------------------------------------------------------
	// Lifecycle
	// -----------------------------------------------------------------------

	connectedCallback(): void {
		super.connectedCallback();
		document.addEventListener('pointerdown', this._onDocumentPointerDown, true);
		window.addEventListener('pageshow', this._onPageShow);
	}

	disconnectedCallback(): void {
		document.removeEventListener('pointerdown', this._onDocumentPointerDown, true);
		window.removeEventListener('pageshow', this._onPageShow);
		this._observer?.disconnect();
		this._observer = null;
		super.disconnectedCallback();
	}

	// -----------------------------------------------------------------------
	// Public API (plan §6.2)
	// -----------------------------------------------------------------------

	/**
	 * Open the panel; the command palette calls this (FR-7).
	 *
	 * `focus: false` opens it without moving focus — for a host that opens the
	 * panel on hover, where taking focus would pull the caret out of whatever
	 * the person was typing in (and a hover-close would leave it on `<body>`).
	 */
	show(options: LauncherShowOptions = {}): void {
		void this._openPanel(options.focus !== false);
	}

	/** Close the panel without moving focus (a host-driven close). */
	hide(): void {
		void this._closePanel(false);
	}

	// -----------------------------------------------------------------------
	// Rendering
	// -----------------------------------------------------------------------

	render(): TemplateResult {
		const strings = this._strings;
		return html`
			<button
				class="trigger"
				part="trigger"
				type="button"
				aria-haspopup="menu"
				aria-expanded=${this._open ? 'true' : 'false'}
				aria-controls=${EVER_APP_LAUNCHER_PANEL_ID}
				aria-label=${strings.controlLabel}
				title=${strings.controlTooltip}
				@click=${this._onTriggerClick}
				@keydown=${this._onTriggerKeydown}
			>
				<span class="trigger-icon"><slot name="trigger-icon">${TRIGGER_ICON}</slot></span>
			</button>
			<div
				class="panel"
				part="panel"
				id=${EVER_APP_LAUNCHER_PANEL_ID}
				role="menu"
				tabindex="-1"
				aria-labelledby=${EVER_APP_LAUNCHER_PANEL_TITLE_ID}
				?hidden=${!this._open}
				@keydown=${this._onPanelKeydown}
			>
				${this._renderPanelBody()}
			</div>
		`;
	}

	private _renderPanelBody(): TemplateResult {
		const strings = this._strings;
		return html`
			<p class="panel-title" part="title" id=${EVER_APP_LAUNCHER_PANEL_TITLE_ID} role="presentation">
				${strings.panelTitle}
			</p>
			<div
				class="grid"
				part="grid"
				data-columns=${String(this._columns)}
				aria-busy=${this.loading ? 'true' : 'false'}
				style=${`grid-template-columns: repeat(${this._columns}, minmax(0, 1fr));`}
			>
				${this._isColdLoading() ? this._renderSkeletons() : this._renderSections()}
			</div>
			<div class="footer" part="footer" role="presentation">
				<p class="helper" role="presentation">${strings.footerHelper}</p>
				${
					this.signInAvailable
						? html`<button
								class="sign-in"
								part="sign-in"
								type="button"
								role="menuitem"
								@click=${this._onSignIn}
							>
								${strings.signIn}
							</button>`
						: nothing
				}
				<button class="manage" part="manage" type="button" role="menuitem" @click=${this._onManage}>
					${strings.manageLink}
				</button>
			</div>
		`;
	}

	private _renderSkeletons(): TemplateResult {
		return html`${Array.from(
			{ length: SKELETON_TILE_COUNT },
			() => html`<div class="tile skeleton" part="skeleton" aria-hidden="true"></div>`
		)}`;
	}

	/**
	 * The three sections in FR-2's order — **Pinned** only when something is
	 * pinned, then **Ever apps**, then **Your apps** — and nothing else: the
	 * footer is outside the grid (ACC-11-02).
	 */
	private _renderSections(): TemplateResult {
		const flat = this._tileItems();
		this._tabStop = this._tabStopIndex(flat);
		const pinned = this._itemsIn('pinned');
		const platforms = this._itemsIn('platforms');
		const works = this._itemsIn('works');
		return html`${
			pinned.length > 0
				? this._renderSection('pinned', this._strings.sectionPinned, pinned, flat, nothing)
				: nothing
		}${this._renderSection(
			'platforms',
			this._strings.sectionPlatforms,
			platforms,
			flat,
			html`${this._renderAddApp()}${
				this.error === 'catalog'
					? this._renderError('catalog', 'platforms', this._strings.catalogError)
					: nothing
			}`
		)}${this._renderSection(
			'works',
			this._strings.sectionWorks,
			works,
			flat,
			this._renderWorksExtra(works.length)
		)}`;
	}

	private _renderSection(
		section: 'pinned' | 'platforms' | 'works',
		label: string,
		items: AppLauncherItem[],
		flat: AppLauncherItem[],
		extra: TemplateResult | typeof nothing
	): TemplateResult {
		const headingId = `ever-app-launcher-${section}-heading`;
		return html`
			<section
				class="section"
				part=${`section-${section}`}
				data-section=${section}
				role="group"
				aria-labelledby=${headingId}
			>
				<h3 class="section-heading" id=${headingId}>${label}</h3>
				<div class="tiles">${items.map((item) => this._renderTile(item, flat.indexOf(item), section))}</div>
				${extra}
			</section>
		`;
	}

	private _renderTile(item: AppLauncherItem, position: number, section: string): TemplateResult {
		const chip = this._chipFor(item);
		const isCurrent = this._isCurrent(item);
		const inert = this._isInert(item);
		// **Ever apps** is a list of rows; the other sections are tile grids.
		const tileClass = section === 'platforms' ? 'tile row' : 'tile';
		// Roving tabindex (FR-40): exactly one tile is in the tab order, and never an inert one.
		const tabindex = inert ? -1 : position === this._tabStop ? 0 : -1;
		const icon = item.iconDataUri
			? html`<span class="tile-icon" part="tile-icon" aria-hidden="true"
					><img src=${item.iconDataUri} alt=""
				/></span>`
			: html`<span class="tile-icon" part="tile-icon" aria-hidden="true">${initialsOf(item.name)}</span>`;
		const chipElement = chip
			? html`<span
					class="chip"
					part="chip"
					data-chip=${item.chip ?? (isCurrent ? 'current' : (item.status ?? 'beta'))}
					>${chip}</span
				>`
			: nothing;
		// An Ever app is told apart by its one line, never by its host (owner,
		// 2026-11-26: no URL in the switcher); a Work keeps its host.
		const line = item.kind === 'platform' ? item.description : item.host;
		const lineElement = line ? html`<span class="tile-line" part="tile-line">${line}</span>` : nothing;
		const body =
			section === 'platforms'
				? html`
						<span class="tile-body">
							<span class="tile-title"><span class="tile-name">${item.name}</span>${chipElement}</span>
							${lineElement}
						</span>
					`
				: html`
						<span class="tile-body">
							<span class="tile-name">${item.name}</span>
							${chip ? chipElement : lineElement}
						</span>
					`;

		// **You're here** is not a link (FR-13); activating it closes the panel.
		if (isCurrent) {
			return html`<button
				class=${tileClass}
				part="tile"
				type="button"
				role="menuitem"
				data-key=${item.key}
				data-section=${section}
				aria-current="page"
				tabindex=${String(tabindex)}
				@click=${this._onCurrentTileClick}
			>
				${icon}${body}
			</button>`;
		}

		// An address FR-32 refuses, or a `soon` platform (FR-9), is visible but
		// inert — no link, no tab, no `:item-activate`.
		if (inert) {
			return html`<div
				class=${tileClass}
				part="tile"
				role="menuitem"
				data-key=${item.key}
				data-section=${section}
				aria-disabled="true"
				tabindex="-1"
			>
				${icon}${body}
			</div>`;
		}

		// A plain link with no `target`: the app opens in this tab (owner,
		// 2026-11-26), and Ctrl/Cmd/middle-click still opens a new one.
		return html`<a
			class=${tileClass}
			part="tile"
			role="menuitem"
			data-key=${item.key}
			data-section=${section}
			href=${this._safeUrl(item.url) as string}
			referrerpolicy="no-referrer"
			tabindex=${String(tabindex)}
			@click=${(event: MouseEvent) => this._onTileClick(item, event)}
			@auxclick=${(event: MouseEvent) => {
				// A middle click opens a new tab without a `click` event: it goes
				// through the same cancellable `:item-activate` (ACC-11-40).
				if (event.button === 1) this._onTileClick(item, event);
			}}
		>
			${icon}${body}
		</a>`;
	}

	/**
	 * **+ Add** (in-app switcher brief S7): the last row of **Ever apps**, under a
	 * hairline — a "+" on the same white tile as the logos, the label **Add**,
	 * and a same-tab link to the host's `addAppUrl`. Like **Manage apps** it is a
	 * `Tab` stop after the grid; `ArrowUp`/`ArrowDown` from it step back into the
	 * rows and on into **Your apps**. Its accessible name is the visible **Add**
	 * (WCAG 2.5.3, label in name); `addAppLabel` is its tooltip and description.
	 */
	private _renderAddApp(): TemplateResult | typeof nothing {
		const href = this._safeUrl(this.addAppUrl);
		if (href === null) return nothing;
		const strings = this._strings;
		return html`<a
			class="add-app"
			part="add-app"
			role="menuitem"
			href=${href}
			referrerpolicy="no-referrer"
			title=${strings.addAppLabel}
		>
			<span class="tile-icon" aria-hidden="true">${ADD_ICON}</span>
			<span class="tile-name">${strings.addApp}</span>
		</a>`;
	}

	private _renderError(
		retrySection: LauncherRetrySection,
		panelSection: 'platforms' | 'works',
		message: string
	): TemplateResult {
		return html`
			<p class="error" role="presentation" data-section=${panelSection}>${message}</p>
			<button
				class="retry"
				part="retry"
				type="button"
				role="menuitem"
				data-section=${retrySection}
				@click=${() => this._emitRetry(retrySection)}
			>
				${this._strings.retry}
			</button>
		`;
	}

	/**
	 * What happens under **Your apps** (spec §6.2): the failure message and a
	 * retry, or S8's empty state, or nothing.
	 *
	 * The "All hidden" row of spec §6.2 is deliberately **not** rendered: the
	 * host-fed payload of FR-33 carries only the listed items, so from inside
	 * the element "the person hid everything" and "the person has no apps" look
	 * identical. Guessing would show the wrong copy on one of the two; the host
	 * owns that distinction.
	 */
	private _renderWorksExtra(workTileCount: number): TemplateResult | typeof nothing {
		if (this.error === 'apps') return this._renderError('works', 'works', this._strings.worksError);
		if (this._isColdLoading()) return nothing;
		if (workTileCount > 0) return this._renderOverflow(workTileCount);

		const action: AppLauncherEmptyAction = this._appWorksAvailable() ? 'createAppWork' : 'goToWorks';
		return html`
			<p class="empty" role="presentation">${this._strings.emptyWorks}</p>
			<button
				class="empty-action"
				part="empty-action"
				type="button"
				role="menuitem"
				data-action=${action}
				@click=${() => this._emitEmptyAction(action)}
			>
				${action === 'createAppWork' ? this._strings.emptyWorksCreateApp : this._strings.emptyWorksGoToWorks}
			</button>
		`;
	}

	/**
	 * FR-4's overflow row: **View all {count}**, where `{count}` is
	 * `meta.worksTotal` — the number of Works the scope holds, not the number the
	 * panel shows (spec FR-4:193, ACC-11-14: 140 exposed Works render 24 tiles
	 * **and** `View all 140`).
	 *
	 * **It opens Manage apps**, which is what spec FR-4:137 says the row does, so
	 * it reports through the SAME `:manage` event the footer link uses — with
	 * `section: 'works'`, because that is the list the person wants to see more of.
	 * No new event was invented for it: the element still never navigates, and the
	 * host has one handler for "the person asked for the full list".
	 *
	 * Rendered only when the scope really holds more than the panel received, so a
	 * complete list gets no row that would lead to a page showing the same thing.
	 */
	private _renderOverflow(workTileCount: number): TemplateResult | typeof nothing {
		const total = this.data?.meta.worksTotal ?? 0;
		if (total <= workTileCount) return nothing;
		const label = this._strings.viewAll.replace('{count}', String(total));
		return html`
			<button
				class="view-all"
				part="view-all"
				type="button"
				role="menuitem"
				data-count=${total}
				@click=${this._onViewAll}
			>
				${label}
			</button>
		`;
	}

	/** See {@link _renderOverflow} — one report, the host's existing handler. */
	private _onViewAll = (): void => {
		this.dispatchEvent(
			new CustomEvent<LauncherManageDetail>('ever-app-launcher:manage', {
				detail: { section: 'works' },
				bubbles: true,
				composed: true
			})
		);
	};

	// -----------------------------------------------------------------------
	// Derived state
	// -----------------------------------------------------------------------

	private get _strings(): LauncherStrings {
		return { ...DEFAULT_LAUNCHER_STRINGS, ...this.strings };
	}

	private _isColdLoading(): boolean {
		return this.loading && !this.data;
	}

	/** FR-32's guard with this element's local-development allowance. */
	private _safeUrl(value: unknown): string | null {
		return safeLauncherUrl(value, { allowLocalhost: this.allowLocalhost });
	}

	private _itemsIn(section: 'pinned' | 'platforms' | 'works'): AppLauncherItem[] {
		return (this.data?.items ?? []).filter((item) => item.visible !== false && item.section === section);
	}

	/** Every visible tile, in DOM order — the grid the keyboard model moves in. */
	private _tileItems(): AppLauncherItem[] {
		return [...this._itemsIn('pinned'), ...this._itemsIn('platforms'), ...this._itemsIn('works')];
	}

	/** FR-64: the host's property wins; otherwise the registry's answer. */
	private _appWorksAvailable(): boolean {
		return this.appWorksAvailable ?? this.data?.meta.appWorksAvailable ?? false;
	}

	private _isCurrent(item: AppLauncherItem): boolean {
		if (item.current === true) return true;
		return item.kind === 'platform' && this.current !== '' && item.key === `platform:${this.current}`;
	}

	/**
	 * A tile that is listed but can never be activated: a `soon` platform
	 * (FR-9), or an address FR-32 refuses. **You're here** is never inert.
	 */
	private _isInert(item: AppLauncherItem): boolean {
		if (this._isCurrent(item)) return false;
		return item.status === 'soon' || safeLauncherUrl(item.url, { allowLocalhost: this.allowLocalhost }) === null;
	}

	/** The render's tab stop: the active tile when it is enabled, else the first enabled tile, else none. */
	private _tabStopIndex(flat: AppLauncherItem[]): number {
		const active = flat[this._activeIndex];
		if (active && !this._isInert(active)) return this._activeIndex;
		return flat.findIndex((item) => !this._isInert(item));
	}

	private _isPinned(item: AppLauncherItem): boolean {
		return item.pinned === true || item.section === 'pinned';
	}

	/** FR-41: a chip is a string, never a colour. */
	private _chipFor(item: AppLauncherItem): string | null {
		if (this._isCurrent(item)) return this._strings.chipCurrent;
		if (item.chip === 'deploying') return this._strings.chipDeploying;
		if (item.chip === 'lastDeployFailed') return this._strings.chipLastDeployFailed;
		if (item.status === 'beta') return this._strings.chipBeta;
		if (item.status === 'soon') return this._strings.chipSoon;
		return null;
	}

	// -----------------------------------------------------------------------
	// Element handles
	// -----------------------------------------------------------------------

	private _panel(): HTMLElement | null {
		return this.renderRoot.querySelector<HTMLElement>('.panel');
	}

	private _tileElements(): HTMLElement[] {
		return Array.from(this.renderRoot.querySelectorAll<HTMLElement>('.tile'));
	}

	/** Everything inside the panel that `Tab` can reach, in DOM order (FR-40). */
	private _focusables(): HTMLElement[] {
		const panel = this._panel();
		if (!panel) return [];
		return Array.from(panel.querySelectorAll<HTMLElement>('a[href], button, [tabindex]')).filter(
			(element) => !element.hasAttribute('disabled') && element.tabIndex >= 0
		);
	}

	private _activeInPanel(): Element | null {
		const root = this.renderRoot as ShadowRoot;
		return (root.activeElement as Element | null) ?? null;
	}

	// -----------------------------------------------------------------------
	// Opening and closing
	// -----------------------------------------------------------------------

	private async _openPanel(moveFocus = true): Promise<void> {
		if (this._open) return;
		this._open = true;
		this._activeIndex = 0;
		await this.updateComplete;
		this._observePanel();
		if (moveFocus) this._focusInitial();
		this.dispatchEvent(new CustomEvent('ever-app-launcher:open', { bubbles: true, composed: true }));
	}

	private async _closePanel(restoreFocus: boolean): Promise<void> {
		if (!this._open) return;
		this._open = false;
		this._observer?.disconnect();
		this._observer = null;
		await this.updateComplete;
		if (restoreFocus) this.renderRoot.querySelector<HTMLElement>('.trigger')?.focus();
		this.dispatchEvent(new CustomEvent('ever-app-launcher:close', { bubbles: true, composed: true }));
	}

	/** FR-3: the column count comes from the panel's own width, not the window's. */
	private _observePanel(): void {
		if (typeof ResizeObserver === 'undefined' || this._observer) return;
		const panel = this._panel();
		if (!panel) return;

		this._observer = new ResizeObserver((entries) => {
			for (const entry of entries) {
				const width = entry.contentRect?.width ?? 0;
				// A zero-width report is a not-yet-laid-out panel, not a narrow one.
				if (width <= 0) continue;
				this._columns = width >= PANEL_TILE_COLUMNS_MIN_WIDTH ? PANEL_TILE_COLUMNS_MAX : PANEL_TILE_COLUMNS_MIN;
			}
		});
		this._observer.observe(panel);
	}

	/** FR-39: opening from the keyboard focuses the first tile. */
	private _focusInitial(): void {
		const tiles = this._tileElements();
		if (tiles.length > 0) {
			this._focusTile(0, tiles);
			return;
		}
		const focusables = this._focusables();
		if (focusables.length > 0) {
			focusables[0].focus();
			return;
		}
		this._panel()?.focus();
	}

	private _focusTile(index: number, tiles: HTMLElement[] = this._tileElements()): void {
		if (tiles.length === 0) return;
		const target = Math.min(Math.max(index, 0), tiles.length - 1);
		const next = tiles[target];
		// An inert tile (a `soon` platform, or an address FR-32 refuses) takes
		// arrow-key focus but never the tab stop: the roving tabindex stays on
		// the last enabled tile, so `Tab` can always come back to the grid.
		if (next.getAttribute('aria-disabled') !== 'true') {
			// The roving tabindex is moved here as well as in the template: a key
			// press must leave the DOM consistent before the next render runs.
			for (const tile of tiles) {
				if (tile !== next && tile.tabIndex === 0) tile.tabIndex = -1;
			}
			this._activeIndex = target;
			next.tabIndex = 0;
		}
		next.focus();
	}

	// -----------------------------------------------------------------------
	// Events
	// -----------------------------------------------------------------------

	private _onTriggerClick = (): void => {
		if (this._open) this.hide();
		else this.show();
	};

	/**
	 * `Enter` and `Space` open the panel through the button's own `click`, so
	 * only `ArrowDown` — the third key of §6.6's Control row — is handled here.
	 * Handling `Enter` here as well would open and immediately re-toggle it.
	 */
	private _onTriggerKeydown = (event: KeyboardEvent): void => {
		if (event.key !== 'ArrowDown' || this._open) return;
		event.preventDefault();
		this.show();
	};

	private _onPanelKeydown = (event: KeyboardEvent): void => {
		if (event.key === 'Escape') {
			event.preventDefault();
			void this._closePanel(true);
			return;
		}
		if (event.key === 'Tab') {
			this._trapTab(event);
			return;
		}

		const tiles = this._tileElements();
		if (tiles.length === 0) return;
		if (this._onAddAppKeydown(event, tiles)) return;
		const active = tiles.indexOf(this._activeInPanel() as HTMLElement);

		if (isTypeaheadKey(event.key)) {
			const next = typeaheadIndex(
				this._tileItems().map((item) => item.name),
				active,
				event.key
			);
			if (next !== null) {
				event.preventDefault();
				this._focusTile(next, tiles);
			}
			return;
		}

		// **Ever apps** is one row per line; the grids above and below it are
		// `_columns` wide. Each section starts on its own line.
		const next = nextSectionedIndex({
			key: event.key,
			index: active,
			sections: [
				{ count: this._itemsIn('pinned').length, columns: this._columns },
				{ count: this._itemsIn('platforms').length, columns: 1 },
				{ count: this._itemsIn('works').length, columns: this._columns }
			]
		});
		if (next !== null) {
			event.preventDefault();
			this._focusTile(next, tiles);
		}
	};

	/**
	 * **+ Add** sits between the last **Ever apps** row and **Your apps**, but it is
	 * not a tile, so the grid model cannot place it. `ArrowUp` from it goes to the
	 * last Ever apps row and `ArrowDown` to the first tile below it; any other key
	 * falls through to the grid model. Returns whether the key was handled.
	 */
	private _onAddAppKeydown(event: KeyboardEvent, tiles: HTMLElement[]): boolean {
		const active = this._activeInPanel();
		if (!(active instanceof HTMLElement) || !active.classList.contains('add-app')) return false;
		if (event.key !== 'ArrowUp' && event.key !== 'ArrowDown') return false;
		const below = this._itemsIn('pinned').length + this._itemsIn('platforms').length;
		const target = event.key === 'ArrowUp' ? below - 1 : below;
		event.preventDefault();
		if (target >= 0 && target < tiles.length) this._focusTile(target, tiles);
		return true;
	}

	/** FR-40: `Tab` cycles between the grid and **Manage apps**; focus stays in. */
	private _trapTab(event: KeyboardEvent): void {
		const focusables = this._focusables();
		if (focusables.length === 0) {
			event.preventDefault();
			return;
		}
		let current = this._activeInPanel() as HTMLElement | null;
		// Arrow keys may rest on an inert tile, which is no tab stop: step from
		// the grid's own tab stop, so `Tab` leaves the grid and `Shift+Tab`
		// comes back to it.
		if (current && !focusables.includes(current) && current.classList.contains('tile')) {
			current = this._tileElements().find((tile) => tile.tabIndex === 0) ?? current;
		}
		const index = current ? focusables.indexOf(current) : -1;
		const step = event.shiftKey ? -1 : 1;
		const next =
			index === -1
				? event.shiftKey
					? focusables.length - 1
					: 0
				: (index + step + focusables.length) % focusables.length;
		event.preventDefault();
		focusables[next].focus();
	}

	private _onCurrentTileClick = (): void => {
		// Spec §6.6: `Enter` on **You're here** closes the panel.
		this.hide();
	};

	/**
	 * ACC-11-40, same tab (owner, 2026-11-26). The tile is a plain anchor with no
	 * `target`, so the browser itself opens it in this tab, and a modifier or
	 * middle click still opens a new one. The cancellable `:item-activate` is
	 * dispatched synchronously first, so the host's answer is known before the
	 * anchor's own navigation runs: a cancelled event, or an address FR-32
	 * refuses, stops it. The address is the stored one, unchanged (FR-31).
	 */
	private _onTileClick(item: AppLauncherItem, event: MouseEvent): void {
		const detail: LauncherItemActivateDetail = {
			key: item.key,
			kind: item.kind,
			url: item.url ?? '',
			position: this._tileItems().indexOf(item),
			pinned: this._isPinned(item)
		};
		const proceed = this.dispatchEvent(
			new CustomEvent<LauncherItemActivateDetail>('ever-app-launcher:item-activate', {
				detail,
				bubbles: true,
				composed: true,
				cancelable: true
			})
		);
		if (!proceed || this._safeUrl(item.url) === null) {
			event.preventDefault();
		}
	}

	private _onManage = (): void => {
		this.dispatchEvent(new CustomEvent('ever-app-launcher:manage', { detail: {}, bubbles: true, composed: true }));
	};

	private _onSignIn = (): void => {
		this.dispatchEvent(new CustomEvent('ever-app-launcher:sign-in', { detail: {}, bubbles: true, composed: true }));
	};

	/**
	 * FR-64: the element reports which action it offered and the person chose;
	 * the **host** navigates. No `location`, no `window.open`, no route.
	 */
	private _emitEmptyAction(action: AppLauncherEmptyAction): void {
		const detail: LauncherEmptyActionDetail = { action };
		this.dispatchEvent(
			new CustomEvent<LauncherEmptyActionDetail>('ever-app-launcher:empty-action', {
				detail,
				bubbles: true,
				composed: true
			})
		);
	}

	private _emitRetry(section: LauncherRetrySection): void {
		this.dispatchEvent(
			new CustomEvent('ever-app-launcher:retry', { detail: { section }, bubbles: true, composed: true })
		);
	}

	/**
	 * A tile now leaves this page in the same tab, so **Back** may restore it from
	 * the back-forward cache with the panel still open. Close it on that restore.
	 */
	private _onPageShow = (event: Event): void => {
		if ((event as PageTransitionEvent).persisted && this._open) this.hide();
	};

	private _onDocumentPointerDown = (event: Event): void => {
		if (!this._open) return;
		if (event.composedPath().includes(this)) return;
		// FR-40: a click outside closes it.
		this.hide();
	};
}

// Guarded define (plan §6.1): importing the module twice — a React effect plus a
// `<script type="module">` fixture page — must not throw.
if (typeof customElements !== 'undefined' && !customElements.get(EVER_APP_LAUNCHER_TAG)) {
	customElements.define(EVER_APP_LAUNCHER_TAG, EverAppLauncher);
}
