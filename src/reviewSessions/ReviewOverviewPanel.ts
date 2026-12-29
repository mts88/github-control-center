import * as vscode from "vscode";
import { renderReviewOverviewHtml } from "./ReviewOverviewHtml";
import type { IOverviewViewRow } from "./ReviewOverviewController";

/** The webview wrapper of the review overview: one reused editor tab, nothing but plumbing. */
export class ReviewOverviewPanel {
  private panel: vscode.WebviewPanel | undefined;
  private messageHandler: ((message: unknown) => void) | undefined;
  private visibilityHandler: ((isVisible: boolean) => void) | undefined;

  /** Messages arrive unchecked: the handler validates them. */
  onMessage(handler: (message: unknown) => void): void {
    this.messageHandler = handler;
  }

  onVisibilityChange(handler: (isVisible: boolean) => void): void {
    this.visibilityHandler = handler;
  }

  show(): void {
    if (this.panel) {
      this.panel.reveal();
      return;
    }
    // no localResourceRoots: the page loads nothing from disk
    const panel = vscode.window.createWebviewPanel("githubControlCenter.reviewOverview", "Claude Reviews", vscode.ViewColumn.Active, {
      enableScripts: true,
      localResourceRoots: [],
    });
    this.panel = panel;
    panel.iconPath = new vscode.ThemeIcon("checklist");
    panel.onDidDispose(() => {
      this.panel = undefined;
      this.visibilityHandler?.(false);
    });
    panel.onDidChangeViewState(() => this.visibilityHandler?.(panel.visible));
    panel.webview.onDidReceiveMessage((message: unknown) => this.messageHandler?.(message));
    panel.webview.html = renderReviewOverviewHtml(crypto.randomUUID(), "tab");
    this.visibilityHandler?.(panel.visible);
  }

  postRows(rows: IOverviewViewRow[], notice: string | undefined): void {
    void this.panel?.webview.postMessage({ command: "rows", rows, notice });
  }

  dispose(): void {
    this.panel?.dispose();
  }
}
