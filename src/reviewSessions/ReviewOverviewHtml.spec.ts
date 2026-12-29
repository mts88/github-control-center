import { runInNewContext } from "node:vm";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { IOverviewViewRow } from "./ReviewOverviewController";
import { renderReviewOverviewHtml } from "./ReviewOverviewHtml";

interface IFakeEvent {
  key?: string;
  stopPropagation(): void;
  preventDefault(): void;
}

interface IFakeDocument {
  body: FakeElement;
  activeElement: FakeElement;
  /** whether the page holds the keyboard focus, as opposed to the terminal or an editor */
  hasFocus(): boolean;
  getElementById(id: string): FakeElement | null;
  createElement(tag: string): FakeElement;
}

/** The few DOM members the page script touches: enough to run it, not a browser. */
class FakeElement {
  className = "";
  textContent = "";
  title = "";
  tabIndex = -1;
  type = "";
  readonly dataset: Record<string, string> = {};
  readonly children: FakeElement[] = [];
  readonly classList = {
    add: (name: string): void => {
      this.className = [...this.classNames().filter((existing) => existing !== name), name].join(" ");
    },
    remove: (name: string): void => {
      this.className = this.classNames()
        .filter((existing) => existing !== name)
        .join(" ");
    },
    contains: (name: string): boolean => this.classNames().includes(name),
  };
  private readonly listeners = new Map<string, Array<(event: IFakeEvent) => void>>();

  constructor(
    private readonly page: IFakeDocument,
    readonly tag: string,
  ) {}

  append(...nodes: FakeElement[]): void {
    this.children.push(...nodes);
  }

  /** Like a browser: the focus falls back to the body when the focused node is removed. */
  replaceChildren(...nodes: FakeElement[]): void {
    this.children.splice(0, this.children.length, ...nodes);
    const isFocusStillInPage = this.page.activeElement === this.page.body || this.contains(this.page.activeElement);
    if (!isFocusStillInPage) {
      this.page.activeElement = this.page.body;
    }
  }

  addEventListener(type: string, listener: (event: IFakeEvent) => void): void {
    this.listeners.set(type, [...(this.listeners.get(type) ?? []), listener]);
  }

  setAttribute(): void {}

  focus(): void {
    this.page.activeElement = this;
  }

  dispatch(type: string, key?: string): void {
    const event: IFakeEvent = { key, stopPropagation: () => undefined, preventDefault: () => undefined };
    (this.listeners.get(type) ?? []).forEach((listener) => listener(event));
  }

  find(matches: (node: FakeElement) => boolean): FakeElement | undefined {
    if (matches(this)) {
      return this;
    }
    for (const child of this.children) {
      const found = child.find(matches);
      if (found) {
        return found;
      }
    }
    return undefined;
  }

  private contains(node: FakeElement): boolean {
    return this.find((candidate) => candidate === node) !== undefined;
  }

  private classNames(): string[] {
    return this.className.split(" ").filter((name) => name !== "");
  }
}

interface IFakePage {
  document: IFakeDocument;
  postRows(rows: IOverviewViewRow[]): void;
  /** the keyboard focus moves into the page, or out of it to the rest of the window */
  setPageFocused(isFocused: boolean): void;
  /** the row node whose label is `label`, as currently rendered */
  row(label: string): FakeElement;
  /** the Copy button of that row */
  copyButton(label: string): FakeElement;
}

function viewRow(overrides: Partial<IOverviewViewRow>): IOverviewViewRow {
  return { token: "token-1", group: "terminal", label: "acme/app #12", detail: undefined, status: "busy", age: "<1m", worktreePath: "/clone/.claude/worktrees/pr-12", isFocusable: true, ...overrides };
}

/** Runs the real page script of the tab layout against the fake DOM. */
function openPage(): IFakePage {
  const script = /<script nonce="[^"]*">([\s\S]*)<\/script>/.exec(renderReviewOverviewHtml("abc123", "tab"))?.[1] ?? "";
  const messageListeners: Array<(event: { data: unknown }) => void> = [];
  const elementsById = new Map<string, FakeElement>();
  const document = {} as IFakeDocument;
  document.createElement = (tag) => new FakeElement(document, tag);
  document.getElementById = (id) => elementsById.get(id) ?? null;
  document.body = new FakeElement(document, "body");
  document.body.className = "tab";
  document.activeElement = document.body;
  let isPageFocused = true;
  document.hasFocus = () => isPageFocused;
  const root = new FakeElement(document, "div");
  elementsById.set("rows", root);
  document.body.append(root);
  runInNewContext(script, {
    document,
    window: { addEventListener: (_type: string, listener: (event: { data: unknown }) => void) => void messageListeners.push(listener) },
    acquireVsCodeApi: () => ({ postMessage: () => undefined }),
    setTimeout: (callback: () => void, delay: number) => setTimeout(callback, delay),
    Date,
  });
  function row(label: string): FakeElement {
    const found = root.find((node) => node.classList.contains("row") && node.find((child) => child.textContent === label) !== undefined);
    if (!found) {
      throw new Error(`no row labelled ${label}`);
    }
    return found;
  }
  function copyButton(label: string): FakeElement {
    const found = row(label).find((node) => node.classList.contains("copy"));
    if (!found) {
      throw new Error(`no Copy button in ${label}`);
    }
    return found;
  }
  function postRows(rows: IOverviewViewRow[]): void {
    messageListeners.forEach((listener) => listener({ data: { command: "rows", rows, notice: undefined } }));
  }
  function setPageFocused(isFocused: boolean): void {
    isPageFocused = isFocused;
  }
  return { document, postRows, setPageFocused, row, copyButton };
}

describe("review overview page script", () => {
  const first = viewRow({ token: "token-1", label: "acme/app #12" });
  const second = viewRow({ token: "token-2", label: "acme/app #34" });

  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("keeps the keyboard focus on a row when the rows are posted again", () => {
    const page = openPage();
    page.postRows([first, second]);
    const focusedBefore = page.row("acme/app #34");
    focusedBefore.focus();

    page.postRows([first, { ...second, age: "1m" }]);

    expect(page.document.activeElement).toBe(page.row("acme/app #34"));
    expect(page.document.activeElement).not.toBe(focusedBefore);
  });

  it("keeps the keyboard focus on a Copy button when the rows are posted again", () => {
    const page = openPage();
    page.postRows([first, second]);
    page.copyButton("acme/app #34").focus();

    page.postRows([first, { ...second, status: "idle" }]);

    expect(page.document.activeElement).toBe(page.copyButton("acme/app #34"));
  });

  it("leaves the focus alone when the focused row is gone", () => {
    const page = openPage();
    page.postRows([first, second]);
    page.row("acme/app #34").focus();

    page.postRows([first]);

    expect(page.document.activeElement).toBe(page.document.body);
  });

  it("does not pull the keyboard back when the focus has left the page", () => {
    const page = openPage();
    page.postRows([first, second]);
    // a click on a row shows its terminal: the row stays the page's active element, the keyboard is in the terminal
    page.row("acme/app #34").focus();
    page.setPageFocused(false);

    page.postRows([first, { ...second, status: "idle" }]);

    expect(page.document.activeElement).toBe(page.document.body);
  });

  it("keeps the Copied confirmation for its full time when the rows are posted again", () => {
    const page = openPage();
    page.postRows([first]);
    page.copyButton("acme/app #12").dispatch("click");
    expect(page.copyButton("acme/app #12").textContent).toBe("\u2713 Copied");

    vi.advanceTimersByTime(500);
    page.postRows([{ ...first, age: "1m" }]);

    expect(page.copyButton("acme/app #12").textContent).toBe("\u2713 Copied");
    expect(page.copyButton("acme/app #12").classList.contains("copied")).toBe(true);

    vi.advanceTimersByTime(1000);

    expect(page.copyButton("acme/app #12").textContent).toBe("Copy");
    expect(page.copyButton("acme/app #12").classList.contains("copied")).toBe(false);
  });
});

describe("renderReviewOverviewHtml", () => {
  const html = renderReviewOverviewHtml("abc123", "tab");
  const sidebarHtml = renderReviewOverviewHtml("abc123", "sidebar");

  it("allows nothing but its own nonce'd script and style", () => {
    const csp = /<meta http-equiv="Content-Security-Policy" content="([^"]*)">/.exec(html)?.[1];

    expect(csp).toBe("default-src 'none'; style-src 'nonce-abc123'; script-src 'nonce-abc123'");
  });

  it("puts the nonce on every script and style tag", () => {
    const tags = html.match(/<(script|style)\b[^>]*>/g) ?? [];

    expect(tags).toEqual(['<style nonce="abc123">', '<script nonce="abc123">']);
  });

  it("never turns row text into markup", () => {
    expect(html).not.toMatch(/innerHTML|outerHTML|insertAdjacentHTML|document\.write/);
  });

  it("asks for the rows once the script runs, and sends only a command and a token back", () => {
    const posted = html.match(/postMessage\(\{[^}]*\}\)/g) ?? [];

    expect(posted.sort()).toEqual(['postMessage({ command, token })', 'postMessage({ command: "openOverview" })', 'postMessage({ command: "ready" })']);
  });

  it("gives the sidebar a button to open the tab, and the tab a heading instead", () => {
    expect(sidebarHtml).toContain('<body class="sidebar">');
    expect(sidebarHtml).toContain('<button id="open" type="button">Open Claude Reviews</button>');
    expect(sidebarHtml).not.toContain("<h1>");
    expect(html).toContain('<body class="tab">');
    expect(html).toContain("<h1>Claude Reviews</h1>");
    expect(html).not.toContain('id="open"');
  });

  it("keeps the same policy and script in the sidebar", () => {
    expect(sidebarHtml).toContain("default-src 'none'; style-src 'nonce-abc123'; script-src 'nonce-abc123'");
    expect(sidebarHtml).not.toMatch(/innerHTML|outerHTML|insertAdjacentHTML|document\.write|\son[a-z]+=|\sstyle=/);
  });

  it("carries no inline event handler or inline style, which the policy would block", () => {
    expect(html).not.toMatch(/\son[a-z]+=|\sstyle=/);
  });
});
