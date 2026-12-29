const STYLE = `
  body { color: var(--vscode-foreground); font-family: var(--vscode-font-family); font-size: var(--vscode-font-size); padding: 16px 24px; max-width: 980px; }
  h1 { font-size: 1.4em; font-weight: 600; margin: 0 0 16px; }
  h2 { font-size: 0.85em; font-weight: 600; letter-spacing: 0.06em; text-transform: uppercase; color: var(--vscode-descriptionForeground); border-bottom: 1px solid var(--vscode-panel-border); padding-bottom: 6px; margin: 20px 0 6px; }
  .notice { color: var(--vscode-descriptionForeground); border-left: 3px solid var(--vscode-editorWarning-foreground); padding: 4px 10px; margin-bottom: 12px; }
  .empty { color: var(--vscode-descriptionForeground); margin-top: 24px; }
  .row { padding: 9px 10px; border-radius: 4px; }
  .row.focusable { cursor: pointer; }
  .row.focusable:hover { background: var(--vscode-list-hoverBackground); }
  .row:focus-visible { outline: 1px solid var(--vscode-focusBorder); outline-offset: -1px; }
  .top { display: flex; align-items: baseline; gap: 8px; }
  .dot { flex: none; width: 9px; height: 9px; border-radius: 50%; box-sizing: border-box; align-self: center; border: 1.5px solid var(--vscode-descriptionForeground); }
  .label { font-weight: 600; flex: 1; overflow-wrap: anywhere; }
  .status { min-width: 92px; }
  .age { min-width: 34px; text-align: right; color: var(--vscode-descriptionForeground); font-variant-numeric: tabular-nums; }
  .detail { margin: 2px 0 3px 17px; color: var(--vscode-descriptionForeground); }
  .path { margin-left: 17px; display: flex; gap: 10px; align-items: center; color: var(--vscode-descriptionForeground); font-family: var(--vscode-editor-font-family); font-size: 0.92em; }
  .path span { overflow-wrap: anywhere; }
  button { flex: none; background: var(--vscode-button-secondaryBackground); color: var(--vscode-button-secondaryForeground); border: 0; border-radius: 3px; padding: 2px 8px; font-size: 0.85em; cursor: pointer; }
  button:hover { background: var(--vscode-button-secondaryHoverBackground); }
  .copy { min-width: 68px; }
  .copy.copied, .copy.copied:hover { background: transparent; color: var(--vscode-testing-iconPassed, var(--vscode-foreground)); cursor: default; }
  .busy .dot { background: var(--vscode-charts-blue); border-color: var(--vscode-charts-blue); }
  .busy .status { color: var(--vscode-charts-blue); }
  .idle .dot { border-color: var(--vscode-foreground); }
  .idle .status { font-weight: 600; }
  .none .dot { height: 2px; border: 0; border-radius: 0; background: var(--vscode-descriptionForeground); }
  .none .label, .none .status { color: var(--vscode-descriptionForeground); font-weight: 400; }
  body.sidebar { padding: 8px 12px 12px; }
  #open { display: block; width: 100%; padding: 6px 8px; margin-bottom: 4px; font-size: 1em; background: var(--vscode-button-background); color: var(--vscode-button-foreground); }
  #open:hover { background: var(--vscode-button-hoverBackground); }
  .sidebar h2 { margin: 12px 0 4px; }
  .sidebar .row { padding: 6px; }
  .sidebar .status { min-width: 0; }
  .sidebar .empty { margin-top: 10px; }
`;

// A dumb loop over the rows the extension posts. Text only ever enters the page through textContent, and the
// only thing sent back is a command with the opaque token of the row — the extension decides what it means.
const SCRIPT = `
  const vscodeApi = acquireVsCodeApi();
  const root = document.getElementById("rows");
  // the sidebar is the compact layout: no path line (it moves to the tooltip), and a button that opens the tab
  const isSidebar = document.body.classList.contains("sidebar");
  const openButton = document.getElementById("open");
  if (openButton) {
    openButton.addEventListener("click", () => vscodeApi.postMessage({ command: "openOverview" }));
  }
  const GROUP_TITLES = { terminal: "In this window", session: "Elsewhere on this machine" };
  const STATUS_CLASSES = { busy: "busy", idle: "idle", "no session": "none" };
  const COPIED_FEEDBACK_MS = 1500;
  const EMPTY_TEXT = "No Claude review is running. Start one with Review with Claude on a pull request.";

  function element(tag, className, text) {
    const node = document.createElement(tag);
    node.className = className;
    if (text !== undefined) {
      node.textContent = text;
    }
    return node;
  }

  function send(command, token) {
    vscodeApi.postMessage({ command, token });
  }

  function renderRow(row) {
    const node = element("div", "row " + (STATUS_CLASSES[row.status] || "other"));
    const top = element("div", "top");
    top.append(element("span", "dot"), element("span", "label", row.label), element("span", "status", row.status), element("span", "age", row.age));
    node.append(top);
    if (row.detail) {
      node.append(element("div", "detail", row.detail));
    }
    if (row.worktreePath) {
      node.title = row.worktreePath;
    }
    if (row.worktreePath && !isSidebar) {
      const path = element("div", "path");
      const copy = element("button", "copy", "Copy");
      copy.type = "button";
      copy.title = "Copy the worktree path";
      // announced by screen readers when the label flips
      copy.setAttribute("aria-live", "polite");
      copy.addEventListener("click", (event) => {
        event.stopPropagation();
        send("copyPath", row.token);
        // ponytail: shown on click, not on the extension's confirmation — the token of a row on screen is valid
        // unless a refresh dropped the row this instant. Add a "copied" reply message if that ever matters.
        copy.textContent = "\u2713 Copied";
        copy.classList.add("copied");
        setTimeout(() => {
          copy.textContent = "Copy";
          copy.classList.remove("copied");
        }, COPIED_FEEDBACK_MS);
      });
      copy.addEventListener("keydown", (event) => event.stopPropagation());
      path.append(element("span", "", row.worktreePath), copy);
      node.append(path);
    }
    if (row.isFocusable) {
      node.classList.add("focusable");
      node.tabIndex = 0;
      node.setAttribute("role", "button");
      node.title = "Show this terminal" + (row.worktreePath ? " — " + row.worktreePath : "");
      node.addEventListener("click", () => send("focus", row.token));
      node.addEventListener("keydown", (event) => {
        if (event.key === "Enter" || event.key === " ") {
          event.preventDefault();
          send("focus", row.token);
        }
      });
    }
    return node;
  }

  function render(rows, notice) {
    const nodes = [];
    if (notice) {
      nodes.push(element("div", "notice", notice));
    }
    for (const group of Object.keys(GROUP_TITLES)) {
      const groupRows = rows.filter((row) => row.group === group);
      if (groupRows.length > 0) {
        nodes.push(element("h2", "", GROUP_TITLES[group]), ...groupRows.map(renderRow));
      }
    }
    if (rows.length === 0) {
      nodes.push(element("p", "empty", EMPTY_TEXT));
    }
    root.replaceChildren(...nodes);
  }

  window.addEventListener("message", (event) => {
    if (event.data && event.data.command === "rows") {
      render(event.data.rows, event.data.notice);
    }
  });
  vscodeApi.postMessage({ command: "ready" });
`;

/**
 * The static shell of the review overview. Set once per webview: rows arrive afterwards by message and are
 * patched in place, so a refresh never resets scroll or focus. Nothing but the nonce is interpolated.
 */
export function renderReviewOverviewHtml(nonce: string, layout: "tab" | "sidebar"): string {
  const header = layout === "tab" ? "<h1>Claude Reviews</h1>" : '<button id="open" type="button">Open Claude Reviews</button>';
  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'nonce-${nonce}'; script-src 'nonce-${nonce}'">
  <style nonce="${nonce}">${STYLE}</style>
</head>
<body class="${layout}">
  ${header}
  <div id="rows"></div>
  <script nonce="${nonce}">${SCRIPT}</script>
</body>
</html>`;
}
