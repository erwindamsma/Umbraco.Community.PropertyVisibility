import { test as base, expect, type BrowserContext, type ConsoleMessage } from '@playwright/test';
import { appendFileSync, mkdirSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { installAppliedRecorder } from './applied.js';
import { openBackofficeAsAdmin } from './backoffice.js';

export interface ConsoleError {
	test: string;
	url: string;
	text: string;
}

/**
 * A request a test fails on purpose, for which the browser logs "Failed to load resource: the server responded with a
 * status of <status>". Declared by the test itself (fixture `expectedRequestFailures`), for that test only: for example
 * the server validation request Umbraco answers with 400 when a test publishes invalid content on purpose. Only that
 * browser message, for a request whose URL matches and with that status, is taken out of the console errors.
 */
export interface ExpectedRequestFailure {
	/** Matches the full URL of the failing request (the console message's location). */
	url: RegExp;
	status: number;
	/** Why the test provokes it; logged with the line. */
	reason: string;
}

/**
 * One line of the run's console log: a console error, a known Umbraco error (kept visible, not counted), a request
 * failure the test provoked and declared (kept visible, not counted), or the marker every logged-in test writes when it
 * finishes, so the console-errors spec can tell "no errors" apart from "the earlier specs did not run".
 */
export type ConsoleLogLine =
	| (ConsoleError & { kind: 'error' })
	| (ConsoleError & { kind: 'upstream'; issue: string })
	| (ConsoleError & { kind: 'expected'; reason: string })
	| { kind: 'ran'; file: string; test: string };

/**
 * Errors raised by Umbraco itself that the suite cannot avoid and that do not come from the package. Each entry is
 * matched narrowly and recorded as an `upstream` line instead of an error. Keep this list short and remove an entry
 * when the Umbraco version the suite runs against fixes it.
 */
const KNOWN_UPSTREAM_ERRORS: ReadonlyArray<{ issue: string; pattern: RegExp }> = [
	{
		// Umbraco 17.6.2 to 17.9.0, 18.2.1 to 18.4.0 and 19.0.0 (not fixed in any; the issue id names the version it was
		// first reproduced on): umb-inline-list-block calls UmbBlockWorkspaceContext.load() without handling its rejection,
		// and load() awaits the block entries context, which rejects when the inline block is detached (re-rendered) while
		// it initializes.
		// Trigger: a re-render of the tab view while the inline blocks load, as when a test clicks the already selected
		// Content tab right after the document opened. Any spec that opens a landing page with inline blocks can hit it;
		// seen in specs 05, 07, 10 and 11. Reproduced on a stock 17.6.2 site with the package removed (no package assembly,
		// no App_Plugins folder, no manifest): 0 of 90 fresh page loads, 4 of 90 loads followed by that click, 18 of 40
		// with 4x CPU throttling.
		issue: 'umbraco-17.6.2-inline-list-block-detached-during-load',
		pattern: /host was disconnected[\s\S]*UmbBlockEntriesContext[\s\S]*UMB-INLINE-LIST-BLOCK|UmbBlockEntriesContext with API Alias: default\)\. Controller is hosted on #document-fragment > UMB-INLINE-LIST-BLOCK/,
	},
	{
		// Umbraco 17.6.2 to 17.9.0, 18.2.1 to 18.4.0 and 19.0.0 (the constructors below are unchanged; the issue id names the
		// version it was first reproduced on): the clipboard property actions (Copy and Paste) of a Block List or Block Grid property
		// wait in their constructor for UMB_CLIPBOARD_PROPERTY_CONTEXT in a Promise.all without a catch, and umb-property
		// only provides that context once the property editor has loaded. When the property is detached before that, the
		// context request is cancelled and the Promise.all rejects unhandled, once per action: up to six on a landing page
		// (Copy and Paste on mainBlocks, inlineBlocks and gridBlocks). Same trigger as the entry above; seen in spec 11
		// (2026-09-30 and 2026-10-13, six errors in one test). Reproduced without the package on 2026-09-30, as often as
		// with it: on 17.6.2 0 of 90 fresh page loads either way, 0 and 8 of 90 loads followed by the Content tab click
		// without the package, 4 and 3 of 90 with it, 39 of 40 with 4x CPU throttling either way; on a stock 17.7.0 site
		// 4 of 90 loads followed by the click. Umbraco 19 renders the actions through umb-action-group-list, so there the
		// host is a DIV, and an action detached before its first context arrives names the property or dataset context
		// instead; all three texts reproduced on a stock 19.0.0 site on 2026-12-29 (docs/testing.md).
		issue: 'umbraco-17.6.2-clipboard-property-action-detached-during-load',
		pattern: /UmbPropertyContext with API Alias: UmbClipboardPropertyContext\)\. Controller is hosted on (?:UMB-POPOVER-LAYOUT|DIV) > UMB-PROPERTY-ACTION|(?:UmbPropertyContext|UmbPropertyDatasetContext) with API Alias: default\)\. Controller is hosted on Not attached node > UMB-PROPERTY-ACTION/,
	},
	{
		// Umbraco 17.9.0, 18.4.0 and 19.0.0 (the call is new in these versions; reproduced on all three): once a block
		// property has loaded the element types of its blocks, UmbRepositoryDetailsManager follows each in the detail store
		// (#observeAddedEntry) without handling a rejection. When the property editor was detached in the meantime, the
		// repository has lost its store, and UmbDetailRepositoryBase.byUnique() uses the store unchecked: one error per
		// element type, up to eleven per load of a landing page. Same trigger as the entries above; seen in spec 05
		// (2026-12-30, eight errors in one test).
		// Reproduced on a stock 19.0.0 site on 2026-12-30, as often as with the package: 16 of 46 and 18 of 51 loads
		// followed by the Content tab click (docs/testing.md).
		// Both stack frames have to be in Umbraco's repository module, so a call from the package still counts.
		issue: 'umbraco-19.0.0-detail-store-lost-when-detached',
		pattern: /Cannot read properties of undefined \(reading 'byUnique'\)\s+at \S+\.byUnique \(\S+\/packages\/core\/repository\/index\.js:\d+:\d+\)\s+at async \S+ \(\S+\/packages\/core\/repository\/index\.js:\d+:\d+\)/,
	},
];

/** The KNOWN_UPSTREAM_ERRORS issue a console or page error text (a page error with its stack) matches, if any. */
export function knownUpstreamIssue(text: string): string | undefined {
	return KNOWN_UPSTREAM_ERRORS.find((known) => known.pattern.test(text))?.issue;
}

const FAILED_RESOURCE = /^Failed to load resource: the server responded with a status of (\d{3})\b/;

/** The declared failure a console message reports, if it is one. */
function expectedRequestFailure(
	message: ConsoleMessage,
	expected: ReadonlyArray<ExpectedRequestFailure>,
): ExpectedRequestFailure | undefined {
	const status = FAILED_RESOURCE.exec(message.text())?.[1];
	if (!status) return undefined;
	const url = message.location().url;
	return expected.find((failure) => failure.status === Number(status) && failure.url.test(url));
}

/** Console errors and run markers of every logged-in page of this run, one JSON object per line. */
export function consoleErrorLogPath(outputDir: string): string {
	return join(outputDir, 'console-errors.jsonl');
}

/**
 * The backoffice session cookies the previous test of this worker ended with. Every backoffice page load redeems the
 * refresh token and sets new cookies, so a storage state saved once goes stale during the run; handing the newest
 * cookies from test to test keeps one session alive without a login per test, while each test still gets a fresh
 * context. Held in memory only: a new worker (the first one, the teardown project's, one after a failure) logs in once.
 */
let backofficeSession: Awaited<ReturnType<BrowserContext['cookies']>> | undefined;

/**
 * `page` is a logged-in backoffice page: it starts with the previous test's session cookies and logs in through the
 * login page when there are none or they no longer hold a session. The package's applied events and hidden-fields
 * requests are recorded from before the backoffice loads (support/applied.ts: waitForApplied, settle). Console errors
 * and uncaught page errors are recorded from the moment the backoffice shell is up (the login page itself logs a failed
 * refresh-token request by design, before any session exists), attached to the test and appended to the run's console
 * log, followed by a marker line for the test.
 * A known Umbraco error (KNOWN_UPSTREAM_ERRORS) is attached and logged as an `upstream` line instead of an error; a
 * request failure the test declared in `expectedRequestFailures` is logged as an `expected` line.
 */
export const test = base.extend<{ consoleErrors: ConsoleError[]; expectedRequestFailures: ExpectedRequestFailure[] }>({
	consoleErrors: async ({}, use) => {
		await use([]);
	},
	expectedRequestFailures: async ({}, use) => {
		await use([]);
	},
	page: async ({ page, context, consoleErrors, expectedRequestFailures }, use, testInfo) => {
		if (backofficeSession) await context.addCookies(backofficeSession);
		await installAppliedRecorder(page);
		await openBackofficeAsAdmin(page);

		const upstreamErrors: Array<ConsoleError & { issue: string }> = [];
		const expectedFailures: Array<ConsoleError & { reason: string }> = [];
		const record = (text: string, matchText: string) => {
			const entry = { test: testInfo.title, url: page.url(), text };
			const issue = knownUpstreamIssue(matchText);
			if (issue) upstreamErrors.push({ ...entry, issue });
			else consoleErrors.push(entry);
		};
		page.on('console', (message) => {
			if (message.type() !== 'error') return;
			const expected = expectedRequestFailure(message, expectedRequestFailures);
			if (expected) {
				expectedFailures.push({
					test: testInfo.title,
					url: page.url(),
					text: `${message.text()} (${message.location().url})`,
					reason: expected.reason,
				});
				return;
			}
			record(message.text(), message.text());
		});
		page.on('pageerror', (error) => {
			record(`Uncaught: ${error.message}`, `${error.name} ${error.message}\n${error.stack ?? ''}`);
		});

		await use(page);

		// The newest cookies, for the next test (a crashed context has none: that test logs in).
		backofficeSession = await context.cookies().catch(() => undefined);

		if (consoleErrors.length > 0) {
			await testInfo.attach('console-errors', {
				body: JSON.stringify(consoleErrors, null, 2),
				contentType: 'application/json',
			});
		}
		if (upstreamErrors.length > 0) {
			await testInfo.attach('known-upstream-errors', {
				body: JSON.stringify(upstreamErrors, null, 2),
				contentType: 'application/json',
			});
		}
		if (expectedFailures.length > 0) {
			await testInfo.attach('expected-request-failures', {
				body: JSON.stringify(expectedFailures, null, 2),
				contentType: 'application/json',
			});
		}
		const logPath = consoleErrorLogPath(testInfo.project.outputDir);
		mkdirSync(dirname(logPath), { recursive: true });
		const lines: ConsoleLogLine[] = [
			...consoleErrors.map((error): ConsoleLogLine => ({ kind: 'error', ...error })),
			...upstreamErrors.map((error): ConsoleLogLine => ({ kind: 'upstream', ...error })),
			...expectedFailures.map((error): ConsoleLogLine => ({ kind: 'expected', ...error })),
			{ kind: 'ran', file: basename(testInfo.file), test: testInfo.title },
		];
		appendFileSync(logPath, lines.map((line) => `${JSON.stringify(line)}\n`).join(''));
	},
});

export { expect };
