export type PageRoute = "setup" | "library" | "files" | "apps";

function pageHash(route: PageRoute): string {
  return route === "setup" ? "#/" : `#/${route}`;
}

/** Hash routing keeps deep links working on static hosting without server rewrites. */
export function pageRouteFromHash(hash: string): PageRoute {
  if (hash === "#/library") return "library";
  if (hash === "#/files") return "files";
  if (hash === "#/apps") return "apps";
  return "setup";
}

export class PageRouter {
  route = $state<PageRoute>(pageRouteFromHash(window.location.hash));

  private readonly onHashChange = (): void => {
    if (this.navigationDisabled()) {
      window.history.replaceState(window.history.state, "", pageHash(this.route));
      return;
    }
    this.route = pageRouteFromHash(window.location.hash);
  };

  constructor(private readonly navigationDisabled: () => boolean) {
    window.addEventListener("hashchange", this.onHashChange);
  }

  navigate(route: PageRoute): boolean {
    if (this.navigationDisabled()) return false;
    window.history.pushState(window.history.state, "", pageHash(route));
    this.route = route;
    return true;
  }

  destroy(): void {
    window.removeEventListener("hashchange", this.onHashChange);
  }
}
