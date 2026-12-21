// Which paths of this website forward to the Jayverse site, and which stay.
import { test } from "node:test";
import assert from "node:assert/strict";
import { isOperatorPage, jayverseVerexUrl, moveMode, movedPath } from "../src/lib/jayverse-move";

test("off unless the setting says notice or forward", () => {
  for (const v of [undefined, "", "true", "on", "FORWARD"]) assert.equal(moveMode(v as string), "off");
  assert.equal(moveMode("notice"), "notice");
  assert.equal(moveMode("forward"), "forward");
});

test("every visitor path has its screen there", () => {
  const moved: [string, string][] = [
    ["/", ""],
    ["/market/eth-above-10k-2026", "/market/eth-above-10k-2026"],
    ["/group/fed-2026", "/group/fed-2026"],
    ["/portfolio", "/portfolio"],
    ["/portfolio/", "/portfolio"],
    ["/funding", "/funding"],
    ["/docs", "/docs"],
    ["/docs/settlement", "/docs/settlement"],
    ["/docs/networks", "/docs/how-to"],
    ["/docs/wallets", "/docs/how-to"],
    ["/how-to", "/docs/how-to"],
  ];
  for (const [from, to] of moved) assert.equal(movedPath(from), to, from);
});

test("operator pages, the API proxy and unknown paths stay", () => {
  for (const p of ["/create", "/admin/mm", "/backend/config", "/market", "/market/a/b", "/icon.svg"]) assert.equal(movedPath(p), null, p);
  assert.ok(isOperatorPage("/create") && isOperatorPage("/admin/mm"));
  assert.ok(!isOperatorPage("/") && !isOperatorPage("/administrator") && !isOperatorPage("/market/create"));
});

test("the address has no slash at its end", () => {
  assert.equal(jayverseVerexUrl("http://localhost:3100/live/verex/"), "http://localhost:3100/live/verex");
  assert.equal(jayverseVerexUrl(""), "https://www.jaylabs.xyz/live/verex");
});
