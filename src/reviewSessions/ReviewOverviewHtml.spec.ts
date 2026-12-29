import { describe, expect, it } from "vitest";
import { renderReviewOverviewHtml } from "./ReviewOverviewHtml";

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
