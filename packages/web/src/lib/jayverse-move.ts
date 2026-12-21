// The visitor screens of Verex now live on the Jayverse site, under
// /live/verex. This file decides what this website does about it:
//
//   JAYVERSE_MOVE unset  nothing changes (the default)
//   JAYVERSE_MOVE=notice every page says where Verex is going, and a browser
//                        that holds a Verex wallet is offered its key
//   JAYVERSE_MOVE=forward every visitor path answers with a forward to the same
//                        screen there; operator paths still open here
//
// JAYVERSE_VEREX_URL is where the new screens are, for a test against another
// address. Both are read per request, so turning the forward on or off is a
// change of setting and not a new build.

export type MoveMode = "off" | "notice" | "forward";

export function moveMode(value = process.env.JAYVERSE_MOVE): MoveMode {
  return value === "notice" || value === "forward" ? value : "off";
}

export function jayverseVerexUrl(value = process.env.JAYVERSE_VEREX_URL): string {
  return (value || "https://www.jaylabs.xyz/live/verex").replace(/\/+$/, "");
}

/// Documents that were folded into the guide on the new site.
const FOLDED_DOCS = new Set(["networks", "wallets"]);

/// The same screen on the Jayverse site, as a path under its Verex section
/// ("" is its front page). Null for anything that stays here: creating and
/// editing markets, the market maker, the API proxy, files.
export function movedPath(pathname: string): string | null {
  const path = pathname.replace(/\/+$/, "");
  if (path === "") return "";
  if (path === "/portfolio" || path === "/funding" || path === "/docs") return path;
  if (path === "/how-to") return "/docs/how-to";
  const [, section, slug, ...rest] = path.split("/");
  if (!slug || rest.length > 0) return null;
  if (section === "docs") return `/docs/${FOLDED_DOCS.has(slug) ? "how-to" : slug}`;
  if (section === "market" || section === "group") return path;
  return null;
}

/// Pages only an operator uses. Opening one keeps that browser on this website
/// for a while, because the panels that edit and resolve a market are on its
/// market page, which is a visitor path.
export const isOperatorPage = (pathname: string) => pathname === "/create" || pathname === "/admin" || pathname.startsWith("/admin/");
export const STAY_COOKIE = "verex-stay";
