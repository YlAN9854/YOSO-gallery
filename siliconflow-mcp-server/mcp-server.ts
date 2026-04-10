import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
} from "@modelcontextprotocol/sdk/types.js";
import { chromium, type Browser, type BrowserContext, type Page, type FrameLocator, type Locator } from "playwright";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

let browser: Browser | null = null;
let context: BrowserContext | null = null;
let page: Page | null = null;
const NAV_TIMEOUT = 30_000;
const NAV_SETTLE_DELAY = 500;
const ACTION_DELAY = 1500;
const NEW_PAGE_WAIT_TIMEOUT = 800;
const HEADLESS = true;

const SESSION_BROKER_FILE = 'siliconflow-session.json';
const SESSION_BROKER_ROOT = path.join(os.homedir(), '.yoso', 'session-broker');
const SESSION_BROKER_VERSION = 'v1';
const SESSION_BROKER_ORIGIN_ENV = 'YOSO_SESSION_ORIGIN';

async function ensureBrowser(originHint?: string): Promise<Page> {
  if (!browser) {
    browser = await chromium.launch({ headless: HEADLESS });
    const preferredOrigin = resolveSessionOrigin(originHint || process.env[SESSION_BROKER_ORIGIN_ENV] || '');
    const storageState = await loadSessionState(preferredOrigin);
    context = await browser.newContext(storageState ? { storageState } : {});
    page = await context.newPage();
    if (storageState && preferredOrigin) {
      console.error('[YOSO] Loaded broker session for ' + preferredOrigin);
    }
  }
  return page!;
}

async function closeBrowser(): Promise<void> {
  if (browser) {
    await browser.close().catch(() => {});
    browser = null;
    context = null;
    page = null;
  }
}

async function saveSessionState(): Promise<void> {
  if (!context) return;
  const origin = resolveSessionOrigin(page?.url() || process.env[SESSION_BROKER_ORIGIN_ENV] || '');
  if (!origin) {
    console.error('[YOSO] Session broker skipped: origin is empty or unsupported.');
    return;
  }
  const sessionStatePath = getSessionStatePath(origin);
  const state = await context.storageState();
  await fs.promises.mkdir(path.dirname(sessionStatePath), { recursive: true });
  await fs.promises.writeFile(sessionStatePath, JSON.stringify(state, null, 2), 'utf8');
  console.error('[YOSO] Session state saved to broker for ' + origin);
}

async function waitWithSessionRecovery(
  waitFn: (timeout: number) => Promise<void>,
): Promise<void> {
  try {
    await waitFn(5_000);
  } catch (err) {
    const brokerPath = path.join(SESSION_BROKER_ROOT, SESSION_BROKER_VERSION, SESSION_BROKER_FILE);
    console.error('[YOSO] Wait failed within the initial timeout. Default is headless (HEADLESS=true); interactive recovery in a browser window is not available.');
    console.error('[YOSO] If you rely on a logged-in session, use the YOSO extension to export Playwright storage state and replace the broker file at: ' + brokerPath);
    console.error('[YOSO] For local debugging, set HEADLESS=false in this script and retry.');
    throw err;
  }
  await saveSessionState();
}

function resolveSessionOrigin(rawUrl: string): string | null {
  if (!rawUrl) return null;
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return null;
    if (!parsed.hostname) return null;
    return parsed.origin.toLowerCase();
  } catch {
    return null;
  }
}

function getSessionStatePath(_origin: string): string {
  return path.join(SESSION_BROKER_ROOT, SESSION_BROKER_VERSION, SESSION_BROKER_FILE);
}

async function loadSessionState(
  origin: string | null,
): Promise<{ cookies: unknown[]; origins: unknown[] } | undefined> {
  if (!origin) return undefined;
  const sessionStatePath = getSessionStatePath(origin);
  if (!fs.existsSync(sessionStatePath)) return undefined;
  try {
    const raw = await fs.promises.readFile(sessionStatePath, 'utf8');
    const parsed = JSON.parse(raw) as { cookies?: unknown[]; origins?: unknown[] };
    if (!Array.isArray(parsed.cookies) || !Array.isArray(parsed.origins)) return undefined;
    return { cookies: parsed.cookies, origins: parsed.origins };
  } catch {
    return undefined;
  }
}

async function waitForNewPage(currentPage: Page): Promise<Page | null> {
  const popupPromise = currentPage.waitForEvent('popup', { timeout: NEW_PAGE_WAIT_TIMEOUT }).catch(() => null);
  const contextPagePromise = context
    ? context.waitForEvent('page', { timeout: NEW_PAGE_WAIT_TIMEOUT }).catch(() => null)
    : Promise.resolve<Page | null>(null);
  return await Promise.race([
    popupPromise,
    contextPagePromise,
    currentPage.waitForTimeout(NEW_PAGE_WAIT_TIMEOUT).then(() => null),
  ]);
}

function escapeForRegex(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function relaxSelector(selector: string): string {
  return selector
    .replace(/:nth-child\(\d+\)/g, '')
    .replace(/:nth-of-type\(\d+\)/g, '')
    .trim();
}

function shouldUseTextConstraint(text: string, selector: string): boolean {
  if (!text) return false;
  const normalized = text.trim();
  if (!normalized) return false;
  if (normalized === selector.trim()) return false;
  if (normalized.length < 2) return false;
  if (normalized.includes('>') || normalized.includes(':nth-')) return false;
  if (normalized.startsWith('.') || normalized.startsWith('#')) return false;
  if (/^[a-z0-9_-]+(\.[a-z0-9_-]+)+$/i.test(normalized)) return false;
  return true;
}

async function performClickOnLocator(loc: Locator, clickType: 'click' | 'dblclick'): Promise<void> {
  await loc.scrollIntoViewIfNeeded();
  try {
    if (clickType === 'dblclick') await loc.dblclick({ timeout: 15_000 });
    else await loc.click({ timeout: 15_000 });
  } catch {
    if (clickType === 'dblclick') await loc.dblclick({ force: true });
    else await loc.click({ force: true });
  }
}

/**
 * 在 locator 的多个匹配中优先可点击的可见节点（与 resolveFillLocator 一致）。
 * 解决同一占位文案对应隐藏模板 + 可见编辑器时，.first() 点到不可见节点导致超时。
 */
async function pickVisibleClickLocator(base: Locator, selectorMatchIndex?: number): Promise<Locator> {
  const tryOnce = async (): Promise<Locator | null> => {
    const count = await base.count();
    if (
      typeof selectorMatchIndex === 'number'
      && selectorMatchIndex >= 0
      && selectorMatchIndex < count
    ) {
      const at = base.nth(selectorMatchIndex);
      try {
        if (await at.isVisible()) return at;
      } catch {
        /* detached */
      }
    }
    for (let i = 0; i < count; i++) {
      const candidate = base.nth(i);
      try {
        if (await candidate.isVisible()) return candidate;
      } catch {
        continue;
      }
    }
    return null;
  };
  const deadline = Date.now() + 30_000;
  while (Date.now() < deadline) {
    const hit = await tryOnce();
    if (hit) return hit;
    await new Promise((r) => setTimeout(r, 100));
  }
  if (typeof selectorMatchIndex === 'number' && selectorMatchIndex >= 0) {
    return base.nth(selectorMatchIndex);
  }
  return base.first();
}

async function clickBySelectorAndText(
  currentPage: Page | FrameLocator | Locator,
  selector: string,
  innerText?: string,
  clickType: 'click' | 'dblclick' = 'click',
  selectorMatchIndex?: number,
): Promise<void> {
  const text = innerText?.trim();
  const tryClick = async (targetSelector: string) => {
    const root = currentPage.locator(targetSelector);
    const loc = await pickVisibleClickLocator(root, selectorMatchIndex);
    await performClickOnLocator(loc, clickType);
  };

  if (!text || !shouldUseTextConstraint(text, selector)) {
    await tryClick(selector);
    return;
  }

  const exactRe = new RegExp('^\\s*' + escapeForRegex(text) + '\\s*$');

  // 1. Exact text match on original (positional) selector
  const exact = currentPage.locator(selector).filter({ hasText: exactRe });
  if (await exact.count()) {
    const loc = await pickVisibleClickLocator(exact, selectorMatchIndex);
    await performClickOnLocator(loc, clickType);
    return;
  }

  // 2. Contains match on original selector
  const contains = currentPage.locator(selector).filter({ hasText: text });
  if (await contains.count()) {
    const loc = await pickVisibleClickLocator(contains, selectorMatchIndex);
    await performClickOnLocator(loc, clickType);
    return;
  }

  // 3. Positional pseudo-classes may be stale — retry with relaxed selector
  const relaxed = relaxSelector(selector);
  if (relaxed !== selector) {
    const relaxedExact = currentPage.locator(relaxed).filter({ hasText: exactRe });
    if (await relaxedExact.count()) {
      const loc = await pickVisibleClickLocator(relaxedExact, selectorMatchIndex);
      await performClickOnLocator(loc, clickType);
      return;
    }
    const relaxedContains = currentPage.locator(relaxed).filter({ hasText: text });
    if (await relaxedContains.count()) {
      const loc = await pickVisibleClickLocator(relaxedContains, selectorMatchIndex);
      await performClickOnLocator(loc, clickType);
      return;
    }
  }

  // 4. Final fallback: click by original selector (no text constraint)
  await tryClick(selector);
}

type FillSemantics = {
  richText?: boolean;
  cursorAtEnd?: boolean;
  incremental?: boolean;
  preserveUndoStack?: boolean;
};

function resolveSelectAllShortcut(): string {
  return process.platform === 'darwin' ? 'Meta+A' : 'Control+A';
}

/**
 * 与 content/replayer.ts findElementPreferVisible 对齐：
 * 有 selectorMatchIndex 且对应节点可见时优先；否则在全部匹配中选第一个可见；都无则退回 .first()。
 * 解决同一 selector 多节点（如隐藏占位 + 可见输入）时 fill 误选隐藏节点导致超时。
 */
async function resolveFillLocator(
  currentPage: Page | FrameLocator | Locator,
  selector: string,
  selectorMatchIndex?: number,
): Promise<Locator> {
  const root = currentPage.locator(selector);
  const tryPick = async (): Promise<Locator | null> => {
    const count = await root.count();
    if (
      typeof selectorMatchIndex === 'number'
      && selectorMatchIndex >= 0
      && selectorMatchIndex < count
    ) {
      const at = root.nth(selectorMatchIndex);
      try {
        if (await at.isVisible()) return at;
      } catch {
        /* detached */
      }
    }
    for (let i = 0; i < count; i++) {
      const candidate = root.nth(i);
      try {
        if (await candidate.isVisible()) return candidate;
      } catch {
        continue;
      }
    }
    return null;
  };
  const deadline = Date.now() + 30_000;
  while (Date.now() < deadline) {
    const hit = await tryPick();
    if (hit) return hit;
    await new Promise((r) => setTimeout(r, 100));
  }
  return root.first();
}

/**
 * 富文本（TipTap/ProseMirror 等）：使用 Playwright 真实键盘输入。
 * 页内 execCommand/合成事件对部分编辑器不可靠；与普通 input/textarea 的 fill 分离。
 */
async function fillBySemantics(
  currentPage: Page | FrameLocator | Locator,
  selector: string,
  value: string,
  semantics?: FillSemantics,
  selectorMatchIndex?: number,
): Promise<void> {
  const raw = await resolveFillLocator(currentPage, selector, selectorMatchIndex);
  const text = value ?? '';
  if (!semantics?.richText) {
    await raw.fill(text);
    return;
  }
  await raw.scrollIntoViewIfNeeded().catch(() => undefined);
  try {
    await raw.click({ timeout: 15_000 });
  } catch {
    await raw.click({ force: true });
  }
  const shouldType = !!(semantics.incremental || semantics.preserveUndoStack || semantics.cursorAtEnd);
  if (!semantics.incremental) {
    if (semantics.preserveUndoStack) {
      await raw.press(resolveSelectAllShortcut()).catch(() => undefined);
      await raw.press('Backspace').catch(() => undefined);
    } else {
      await raw.fill('');
    }
  }
  if (text.length > 0) {
    if (shouldType) {
      await raw.pressSequentially(text, { delay: 25 });
    } else {
      await raw.fill(text);
    }
  }
  if (semantics.cursorAtEnd) {
    await raw.evaluate((el: Element) => {
      const input = el as HTMLInputElement | HTMLTextAreaElement;
      if ('setSelectionRange' in input && typeof input.value === 'string') {
        const end = input.value.length;
        input.setSelectionRange(end, end);
        return;
      }
      if ((el as HTMLElement).isContentEditable) {
        const selection = window.getSelection();
        if (!selection) return;
        const range = document.createRange();
        range.selectNodeContents(el);
        range.collapse(false);
        selection.removeAllRanges();
        selection.addRange(range);
      }
    }).catch(() => undefined);
  }
}

async function runActionAndCaptureNewPage(
  currentPage: Page,
  actionType: string,
  action: () => Promise<void>,
): Promise<Page> {
  const shouldWatchNewPage = actionType === 'click' || actionType === 'dblclick' || actionType === 'keydown';
  if (!shouldWatchNewPage) {
    await action();
    return currentPage;
  }
  const pagesBefore = context ? context.pages().length : 0;
  const newPagePromise = waitForNewPage(currentPage);
  await action();
  const detected = await newPagePromise;
  if (detected) {
    await detected.waitForLoadState('domcontentloaded', { timeout: NAV_TIMEOUT }).catch(() => undefined);
    return detected;
  }
  if (context && context.pages().length > pagesBefore) {
    const latest = context.pages()[context.pages().length - 1];
    await latest.waitForLoadState('domcontentloaded', { timeout: NAV_TIMEOUT }).catch(() => undefined);
    return latest;
  }
  return currentPage;
}

async function settleAfterPossibleNavigation(currentPage: Page, actionType: string): Promise<Page> {
  let activePage = currentPage;
  if (actionType === 'navigate' || actionType === 'click' || actionType === 'dblclick' || actionType === 'keydown') {
    await activePage.waitForLoadState('domcontentloaded', { timeout: NAV_TIMEOUT }).catch(() => undefined);
    await activePage.waitForTimeout(NAV_SETTLE_DELAY);
    await activePage.bringToFront().catch(() => undefined);
  }
  return activePage;
}

async function stabilizeStep(currentPage: Page, actionType: string): Promise<Page> {
  const activePage = await settleAfterPossibleNavigation(currentPage, actionType);
  await activePage.waitForTimeout(ACTION_DELAY);
  return activePage;
}

async function get_available_coupon_balance() {
  let page = await ensureBrowser('https://cloud.siliconflow.cn');
  const results: string[] = [];
  await page.goto('https://cloud.siliconflow.cn/');
  page = await stabilizeStep(page, 'navigate');
  await waitWithSessionRecovery(
    (t) => page.locator('div.fixed.bottom-0 > a.flex.items-center > span.flex.items-center').first().waitFor({ state: 'visible', timeout: t }),
  );
  page = await stabilizeStep(page, 'wait_for_selector');
  page = await runActionAndCaptureNewPage(page, 'click', async () => {
    await clickBySelectorAndText(page, 'ul.ant-menu-item-group-list > li.ant-menu-item > span.ant-menu-title-content', '余额充值', 'click', 9);
  });
  page = await stabilizeStep(page, 'click');
  page = await runActionAndCaptureNewPage(page, 'click', async () => {
    await clickBySelectorAndText(page, 'div.flex.min-w-\\[200px\\] > div.flex.flex-col > div.flex.items-center', '代金券', 'click', 0);
  });
  page = await stabilizeStep(page, 'click');
  page = await runActionAndCaptureNewPage(page, 'click', async () => {
    await clickBySelectorAndText(page, 'div.ant-segmented-group > label.text-slate-800.ant-segmented-item > div.ant-segmented-item-label', '可用', 'click', 1);
  });
  page = await stabilizeStep(page, 'click');
  const text_88c42c9a = await page.locator('main.z-50.overflow-y-auto > div.w-full.min-w-\\[1000px\\] > div.flex-1.h-full > div.h-full.overflow-hidden > div.flex.h-full > div.flex-1.h-full').first().innerText();
  results.push(text_88c42c9a);
  page = await stabilizeStep(page, 'extract_selected_content');

  return { content: results };
}

async function get_siliconflow_balance() {
  let page = await ensureBrowser('https://cloud.siliconflow.cn');
  const results: string[] = [];
  await page.goto('https://cloud.siliconflow.cn/');
  page = await stabilizeStep(page, 'navigate');
  await waitWithSessionRecovery(
    (t) => page.locator('div.fixed.bottom-0 > a.flex.items-center > span.flex.items-center').first().waitFor({ state: 'visible', timeout: t }),
  );
  page = await stabilizeStep(page, 'wait_for_selector');
  page = await runActionAndCaptureNewPage(page, 'click', async () => {
    await clickBySelectorAndText(page, 'ul.ant-menu-item-group-list > li.ant-menu-item > span.ant-menu-title-content', '余额充值', 'click', 9);
  });
  page = await stabilizeStep(page, 'click');
  page = await runActionAndCaptureNewPage(page, 'click', async () => {
    await clickBySelectorAndText(page, 'div.flex.flex-wrap.items-center', '余额', 'click', undefined);
  });
  page = await stabilizeStep(page, 'click');
  const text_eef3ace5 = await page.locator('#rc-tabs-0-tab-balance > div.flex.w-full > div.flex.w-full > div.flex.h-\\[40px\\] > div.text-\\[32px\\].font-semibold').first().innerText();
  results.push(text_eef3ace5);
  page = await stabilizeStep(page, 'extract_selected_content');

  return { content: results };
}

const SERVER_DESCRIPTION = "siliconflow MCP server generated by YOSO for browser workflow automation.";
const SERVER_BOUNDARY = {
  does: [
    "Executes pre-recorded browser workflows with Playwright.",
    "Exposes each validated workflow as an MCP tool with typed input schema.",
  ],
  doesNot: [
    "Does not bypass platform authentication, captcha, or security policy.",
    "Does not guarantee stability if target website layout or business flow changes.",
  ],
};
const RUNTIME_POLICY = {
  sessionBroker: true,
  timeout: {
    actionDelayMs: ACTION_DELAY,
    navigationTimeoutMs: NAV_TIMEOUT,
    waitRecoveryMs: 120000,
  },
  concurrency: "single-tool-call-only",
};

function classifyToolError(error: unknown): {
  code: string;
  retryable: boolean;
  recovery: "retry" | "relogin" | "rerecord";
  message: string;
  sessionBrokerHint?: string;
} {
  const message = error instanceof Error ? error.message : String(error);
  const lower = message.toLowerCase();
  if (lower.includes("timeout")) {
    const row = { code: "RETRYABLE_TIMEOUT", retryable: true, recovery: "retry", message };
    if (RUNTIME_POLICY.sessionBroker) {
      const brokerPath = path.join(SESSION_BROKER_ROOT, SESSION_BROKER_VERSION, SESSION_BROKER_FILE);
      return {
        ...row,
        sessionBrokerHint:
          "Session broker is enabled (default HEADLESS=true). If this timeout is due to missing or expired auth, or slow UI in headless mode, export Playwright storage state from the YOSO extension and replace the broker file at: " +
          brokerPath +
          " For interactive local debugging, set HEADLESS=false in this script.",
      };
    }
    return row;
  }
  if (lower.includes("not logged in") || lower.includes("login") || lower.includes("auth")) {
    const row = { code: "NON_RETRYABLE_AUTH_REQUIRED", retryable: false, recovery: "relogin", message };
    if (RUNTIME_POLICY.sessionBroker) {
      const brokerPath = path.join(SESSION_BROKER_ROOT, SESSION_BROKER_VERSION, SESSION_BROKER_FILE);
      return {
        ...row,
        sessionBrokerHint:
          "Export a fresh Playwright storage state from the YOSO extension and replace: " +
          brokerPath,
      };
    }
    return row;
  }
  if (lower.includes("strict mode violation") || lower.includes("selector") || lower.includes("locator")) {
    return { code: "NON_RETRYABLE_SELECTOR_STALE", retryable: false, recovery: "rerecord", message };
  }
  if (lower.includes("invalid") || lower.includes("argument") || lower.includes("enum")) {
    return { code: "NON_RETRYABLE_INVALID_ARGUMENT", retryable: false, recovery: "rerecord", message };
  }
  return { code: "NON_RETRYABLE_UNKNOWN", retryable: false, recovery: "rerecord", message };
}

function encodePayload(payload: unknown): string {
  return JSON.stringify(payload, null, 2);
}

const server = new Server(
  { name: "siliconflow", version: "1.0.0" },
  { capabilities: { tools: {} } }
);

server.setRequestHandler(ListToolsRequestSchema, async () => ({
  tools: [
    {
      name: "get_available_coupon_balance",
      description: "Extracts the balance of available coupons from the SiliconFlow cloud recharge page. Applicable scenario: Use when you need to execute the recorded web workflow and collect structured output. Side effects: Launches a real Chromium browser session. Performs live interactions on the target website and may trigger submit/post/state-changing actions.",
      inputSchema: {
        type: "object" as const,
        properties: {},
        required: [],
      },
    },
    {
      name: "get_siliconflow_balance",
      description: "Extract the numeric account balance from SiliconFlow Cloud. Applicable scenario: Use when you need to execute the recorded web workflow and collect structured output. Side effects: Launches a real Chromium browser session. Performs live interactions on the target website and may trigger submit/post/state-changing actions.",
      inputSchema: {
        type: "object" as const,
        properties: {},
        required: [],
      },
    }
  ],
}));

server.setRequestHandler(CallToolRequestSchema, async (request) => {
  const callStartedAt = new Date().toISOString();
  try {
    let result: unknown;
    switch (request.params.name) {
      case "get_available_coupon_balance":
      result = await get_available_coupon_balance();
      break;
    case "get_siliconflow_balance":
      result = await get_siliconflow_balance();
      break;
      default:
        const unknownPayload = {
          ok: false,
          error: {
            code: "NON_RETRYABLE_UNKNOWN_TOOL",
            message: `Unknown tool: ${request.params.name}`,
            retryable: false,
            recovery: "rerecord",
          },
          meta: {
            server: "siliconflow",
            toolName: request.params.name,
            timestamp: callStartedAt,
            serverDescription: SERVER_DESCRIPTION,
          },
        };
        return {
          content: [{ type: "text", text: encodePayload(unknownPayload) }],
          isError: true,
        };
    }
    const successPayload = {
      ok: true,
      data: result ?? {},
      meta: {
        server: "siliconflow",
        toolName: request.params.name,
        timestamp: callStartedAt,
        serverDescription: SERVER_DESCRIPTION,
        boundary: SERVER_BOUNDARY,
        runtime: RUNTIME_POLICY,
      },
    };
    return {
      content: [{ type: "text", text: encodePayload(successPayload) }],
    };
  } catch (error) {
    const classified = classifyToolError(error);
    const failPayload = {
      ok: false,
      error: {
        code: classified.code,
        message: classified.message,
        retryable: classified.retryable,
        recovery: classified.recovery,
        ...(classified.sessionBrokerHint !== undefined
          ? { sessionBrokerHint: classified.sessionBrokerHint }
          : {}),
      },
      meta: {
        server: "siliconflow",
        toolName: request.params.name,
        timestamp: callStartedAt,
        serverDescription: SERVER_DESCRIPTION,
        boundary: SERVER_BOUNDARY,
        runtime: RUNTIME_POLICY,
      },
    };
    return {
      content: [{ type: "text", text: encodePayload(failPayload) }],
      isError: true,
    };
  } finally {
    await closeBrowser();
  }
});

async function main() {
  const transport = new StdioServerTransport();
  await server.connect(transport);
}

process.on('SIGINT', async () => { await closeBrowser(); process.exit(0); });
process.on('SIGTERM', async () => { await closeBrowser(); process.exit(0); });

main().catch(console.error);