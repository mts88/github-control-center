import type * as vscode from "vscode";
import { renderReviewOverviewHtml } from "./ReviewOverviewHtml";
import type { IOverviewViewRow } from "./ReviewOverviewController";

/**
 * The "Claude Reviews" sidebar view: the same page as the tab in its compact layout, with the button that opens
 * the tab. Plumbing only — the controller decides what is shown and what a message may do.
 */
export class ReviewOverviewSidebar implements vscode.WebviewViewProvider {
  private view: vscode.WebviewView | undefined;
  private description: string | undefined;
  private messageHandler: ((message: unknown) => void) | undefined;
  private visibilityHandler: ((isVisible: boolean) => void) | undefined;

  /** Messages arrive unchecked: the handler validates them. */
  onMessage(handler: (message: unknown) => void): void {
    this.messageHandler = handler;
  }

  onVisibilityChange(handler: (isVisible: boolean) => void): void {
    this.visibilityHandler = handler;
  }

  resolveWebviewView(view: vscode.WebviewView): void {
    this.view = view;
    // no localResourceRoots: the page loads nothing from disk
    view.webview.options = { enableScripts: true, localResourceRoots: [] };
    view.description = this.description;
    view.onDidDispose(() => {
      this.view = undefined;
      this.visibilityHandler?.(false);
    });
    view.onDidChangeVisibility(() => this.visibilityHandler?.(view.visible));
    view.webview.onDidReceiveMessage((message: unknown) => this.messageHandler?.(message));
    view.webview.html = renderReviewOverviewHtml(crypto.randomUUID(), "sidebar");
    this.visibilityHandler?.(view.visible);
  }

  /** The text next to the view title; kept when the view is not resolved yet. */
  setDescription(description: string): void {
    this.description = description;
    if (this.view) {
      this.view.description = description;
    }
  }

  postRows(rows: IOverviewViewRow[], notice: string | undefined): void {
    void this.view?.webview.postMessage({ command: "rows", rows, notice });
  }
}
