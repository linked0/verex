// The forward to the Jayverse site (lib/jayverse-move.ts). Off unless
// JAYVERSE_MOVE=forward.
//
// 307, not 308: a browser keeps a 308, so a visitor sent there once would
// still be sent there after the setting is turned off.

import { NextResponse, type NextRequest } from "next/server";
import { STAY_COOKIE, isOperatorPage, jayverseVerexUrl, moveMode, movedPath } from "@/lib/jayverse-move";

export function middleware(req: NextRequest) {
  if (moveMode() !== "forward") return NextResponse.next();
  const { pathname, search } = req.nextUrl;
  if (isOperatorPage(pathname)) {
    const res = NextResponse.next();
    res.cookies.set(STAY_COOKIE, "1", { path: "/", maxAge: 12 * 60 * 60, sameSite: "lax" });
    return res;
  }
  const moved = req.cookies.has(STAY_COOKIE) ? null : movedPath(pathname);
  return moved === null ? NextResponse.next() : NextResponse.redirect(`${jayverseVerexUrl()}${moved}${search}`, 307);
}

// Pages only: not the API proxy, Next's own files or anything with an extension.
export const config = { matcher: ["/((?!backend/|_next/|.*\\.[a-z0-9]+$).*)"] };
