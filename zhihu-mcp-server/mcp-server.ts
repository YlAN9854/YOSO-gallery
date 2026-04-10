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

const SESSION_BROKER_FILE = 'zhihu-session.json';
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

interface ZhihuSearchExtractArticlesArgs {
  searchKeyword?: string;
  contentType?: '只看文章' | '不限类型' | '只看回答' | '只看视频';
  sortOrder?: '最新发布' | '综合排序' | '最多赞同';
  timeRange?: '一周内' | '不限时间' | '一天内' | '一月内' | '三月内' | '半年内' | '一年内';
  maxArticles?: number;
}

async function zhihu_search_extract_articles(args: ZhihuSearchExtractArticlesArgs) {
  let page = await ensureBrowser('https://www.zhihu.com');
  const results: string[] = [];
  await page.goto('https://www.zhihu.com/');
  page = await stabilizeStep(page, 'navigate');
  await waitWithSessionRecovery(
    (t) => page.locator('nav > a:nth-of-type(6) > div').first().waitFor({ state: 'visible', timeout: t }),
  );
  page = await stabilizeStep(page, 'wait_for_selector');
  await page.locator('#Popover2-toggle > svg.ZDI.ZDI--PlusFill24 > path').first().hover();
  page = await stabilizeStep(page, 'hover');
  page = await runActionAndCaptureNewPage(page, 'click', async () => {
    await clickBySelectorAndText(page, '#Popover1-toggle', undefined, 'click', undefined);
  });
  page = await stabilizeStep(page, 'click');
  await fillBySemantics(page, '#Popover1-toggle', args.searchKeyword ?? 'Openclaw', undefined, undefined);
  page = await stabilizeStep(page, 'fill');
  page = await runActionAndCaptureNewPage(page, 'keydown', async () => {
    await page.locator('#Popover1-toggle').first().press('Enter');
  });
  page = await stabilizeStep(page, 'keydown');
  page = await runActionAndCaptureNewPage(page, 'click', async () => {
    await clickBySelectorAndText(page, 'div.SearchTabs-customFilterEntry', '筛选', 'click', undefined);
  });
  page = await stabilizeStep(page, 'click');
  const selectorMap_cbd31888: Record<string, string> = {
    '只看文章': 'ul.SearchTabs-customFilter--group > li:nth-of-type(3) > div.SearchTabs-customFilter--tag',
    '不限类型': 'div.SearchTabs-customFilter > ul.SearchTabs-customFilter--group > li:nth-of-type(1)',
    '只看回答': 'div.SearchTabs-customFilter > ul.SearchTabs-customFilter--group > li:nth-of-type(2)',
    '只看视频': 'div.SearchTabs-customFilter > ul.SearchTabs-customFilter--group > li:nth-of-type(4)',
  };
  page = await runActionAndCaptureNewPage(page, 'click', async () => {
    await clickBySelectorAndText(page, selectorMap_cbd31888[args.contentType ?? '只看文章'], args.contentType ?? '只看文章', 'click', 0);
  });
  page = await stabilizeStep(page, 'click');
  const selectorMap_12351474: Record<string, string> = {
    '最新发布': 'ul.SearchTabs-customFilter--group > li:nth-of-type(3) > div.SearchTabs-customFilter--tag',
    '综合排序': 'div.SearchTabs-customFilter > ul.SearchTabs-customFilter--group > li:nth-of-type(1)',
    '最多赞同': 'div.SearchTabs-customFilter > ul.SearchTabs-customFilter--group > li:nth-of-type(2)',
  };
  page = await runActionAndCaptureNewPage(page, 'click', async () => {
    await clickBySelectorAndText(page, selectorMap_12351474[args.sortOrder ?? '最新发布'], args.sortOrder ?? '最新发布', 'click', 1);
  });
  page = await stabilizeStep(page, 'click');
  const selectorMap_45553e26: Record<string, string> = {
    '一周内': 'ul.SearchTabs-customFilter--group > li:nth-of-type(3) > div.SearchTabs-customFilter--tag',
    '不限时间': 'div.SearchTabs-customFilter > ul.SearchTabs-customFilter--group > li:nth-of-type(1)',
    '一天内': 'div.SearchTabs-customFilter > ul.SearchTabs-customFilter--group > li:nth-of-type(2)',
    '一月内': 'div.SearchTabs-customFilter > ul.SearchTabs-customFilter--group > li:nth-of-type(4)',
    '三月内': 'div.SearchTabs-customFilter > ul.SearchTabs-customFilter--group > li:nth-of-type(5)',
    '半年内': 'div.SearchTabs-customFilter > ul.SearchTabs-customFilter--group > li:nth-of-type(6)',
    '一年内': 'div.SearchTabs-customFilter > ul.SearchTabs-customFilter--group > li:nth-of-type(7)',
  };
  page = await runActionAndCaptureNewPage(page, 'click', async () => {
    await clickBySelectorAndText(page, selectorMap_45553e26[args.timeRange ?? '一周内'], args.timeRange ?? '一周内', 'click', 2);
  });
  page = await stabilizeStep(page, 'click');

  const items = page.locator('div.ListShortcut > div.List > div > div');
  const loopCount = args.maxArticles ?? 3;
  for (let i = 0; i < loopCount; i++) {
    try {
      const target = items.nth(i).locator('div.Card.SearchResult-Card > div.List-item > div.ContentItem.ArticleItem > div.RichContent.Highlight > span > div.RichContent-inner > button.Button.ContentItem-more');
      const targetCount = await target.count();
      if (targetCount === 0) {
        console.warn('[YOSO] Skip loop item #' + (i + 1) + ': click target not found');
        continue;
      }
      page = await runActionAndCaptureNewPage(page, 'click', async () => {
        await target.first().click();
      });
    } catch (err) {
      const errorMessage = err instanceof Error ? err.message : String(err);
      console.warn('[YOSO] Skip loop item #' + (i + 1) + ': ' + errorMessage);
      continue;
    }
    page = await stabilizeStep(page, 'click');
    const text_b22e827a = await page.locator('#content > span.RichText.ztext').first().innerText();
    results.push(text_b22e827a);
    page = await stabilizeStep(page, 'extract_selected_content');
    page = await runActionAndCaptureNewPage(page, 'click', async () => {
      await clickBySelectorAndText(page, 'span.RichContent-collapsedText', '收起', 'click', undefined);
    });
    page = await stabilizeStep(page, 'click');
  }

  return { content: results };
}

interface ZhihuCreatePinDraftArgs {
  title?: string;
  content?: string;
}

async function zhihu_create_pin_draft(args: ZhihuCreatePinDraftArgs) {
  let page = await ensureBrowser('https://www.zhihu.com');
  await page.goto('https://www.zhihu.com/');
  page = await stabilizeStep(page, 'navigate');
  await waitWithSessionRecovery(
    (t) => page.locator('nav > a:nth-of-type(6) > div').first().waitFor({ state: 'visible', timeout: t }),
  );
  page = await stabilizeStep(page, 'wait_for_selector');
  await page.locator('#Popover2-toggle > svg.ZDI.ZDI--PlusFill24 > path').first().hover();
  page = await stabilizeStep(page, 'hover');
  page = await runActionAndCaptureNewPage(page, 'click', async () => {
    await clickBySelectorAndText(page, '#Popover2-content > div.Menu > button.Button.Menu-item', '发想法', 'click', 2);
  });
  page = await stabilizeStep(page, 'click');
  page = await runActionAndCaptureNewPage(page, 'click', async () => {
    await clickBySelectorAndText(page, 'div.WritePinV2-Form > div.TitleArea > textarea', undefined, 'click', 1);
  });
  page = await stabilizeStep(page, 'click');
  await fillBySemantics(page, 'div.WritePinV2-Form > div.TitleArea > textarea', args.title ?? '标题内容', undefined, undefined);
  page = await stabilizeStep(page, 'fill');
  page = await runActionAndCaptureNewPage(page, 'click', async () => {
    await clickBySelectorAndText(page, 'div > div.Editable-unstyled > div.public-DraftStyleDefault-block.public-DraftStyleDefault-ltr', undefined, 'click', 1);
  });
  page = await stabilizeStep(page, 'click');
  await fillBySemantics(page, 'div.DraftEditor-editorContainer > div.notranslate.public-DraftEditor-content > div', args.content ?? '正文内容', { richText: true, cursorAtEnd: true, incremental: true, preserveUndoStack: true }, undefined);
  page = await stabilizeStep(page, 'fill');
  page = await runActionAndCaptureNewPage(page, 'click', async () => {
    await clickBySelectorAndText(page, 'button.Button.Modal-closeButton > svg.Zi.Zi--Close > path', undefined, 'click', undefined);
  });
  page = await stabilizeStep(page, 'click');
  page = await runActionAndCaptureNewPage(page, 'click', async () => {
    await clickBySelectorAndText(page, 'div.Modal-content > div.ModalButtonGroup.ModalButtonGroup--vertical > button.Button.FEfUrdfMIKpQDJDqkjte', '保存草稿', 'click', 0);
  });
  page = await stabilizeStep(page, 'click');

  return { success: true };
}

const SERVER_DESCRIPTION = "zhihu MCP server generated by YOSO for browser workflow automation.";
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
  { name: "zhihu", version: "1.0.0" },
  { capabilities: { tools: {} } }
);

server.setRequestHandler(ListToolsRequestSchema, async () => ({
  tools: [
    {
      name: "zhihu_search_extract_articles",
      description: "Search Zhihu for articles matching a keyword, filter by type/recency/time-range, expand each result, and extract the full text. Applicable scenario: Use when you need to execute the recorded web workflow and collect structured output. Side effects: Launches a real Chromium browser session. Performs live interactions on the target website and may trigger submit/post/state-changing actions.",
      inputSchema: {
        type: "object" as const,
        properties: {
                "searchKeyword": {
                        "type": "string",
                        "description": "Input value for #Popover1-toggle",
                        "default": "Openclaw"
                },
                "contentType": {
                        "type": "string",
                        "description": "Enum parameter from click on ul.SearchTabs-customFilter--group > li:nth-of-type(3) > div.SearchTabs-customFilter--tag",
                        "enum": [
                                "只看文章",
                                "不限类型",
                                "只看回答",
                                "只看视频"
                        ],
                        "default": "只看文章"
                },
                "sortOrder": {
                        "type": "string",
                        "description": "Enum parameter from click on ul.SearchTabs-customFilter--group > li:nth-of-type(3) > div.SearchTabs-customFilter--tag",
                        "enum": [
                                "最新发布",
                                "综合排序",
                                "最多赞同"
                        ],
                        "default": "最新发布"
                },
                "timeRange": {
                        "type": "string",
                        "description": "Enum parameter from click on ul.SearchTabs-customFilter--group > li:nth-of-type(3) > div.SearchTabs-customFilter--tag",
                        "enum": [
                                "一周内",
                                "不限时间",
                                "一天内",
                                "一月内",
                                "三月内",
                                "半年内",
                                "一年内"
                        ],
                        "default": "一周内"
                },
                "maxArticles": {
                        "type": "number",
                        "description": "Number of items to iterate (22 available)",
                        "default": 3
                }
        },
        required: [],
      },
    },
    {
      name: "zhihu_create_pin_draft",
      description: "Navigate to Zhihu, open the pin composer, fill title and body, then save as draft. Applicable scenario: Use when you need to execute the recorded web workflow exactly as demonstrated. Side effects: Launches a real Chromium browser session. Performs live interactions on the target website and may trigger submit/post/state-changing actions.",
      inputSchema: {
        type: "object" as const,
        properties: {
                "title": {
                        "type": "string",
                        "description": "Input value for div.WritePinV2-Form > div.TitleArea > textarea",
                        "default": "标题内容"
                },
                "content": {
                        "type": "string",
                        "description": "Input value for div.DraftEditor-editorContainer > div.notranslate.public-DraftEditor-content > div",
                        "default": "正文内容"
                }
        },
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
      case "zhihu_search_extract_articles":
      result = await zhihu_search_extract_articles(request.params.arguments as ZhihuSearchExtractArticlesArgs);
      break;
    case "zhihu_create_pin_draft":
      result = await zhihu_create_pin_draft(request.params.arguments as ZhihuCreatePinDraftArgs);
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
            server: "zhihu",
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
        server: "zhihu",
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
        server: "zhihu",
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