// The page Cloudflare Pages serves, with status 404, for an unknown address. Without it, Pages answers every unknown
// address with the home page and status 200.
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

import { isHosted } from "../../../scripts/deploy.mjs";

const html = await readFile(new URL("../404.html", import.meta.url), "utf8");

test("404.html is published by the build", () => {
  assert.equal(isHosted("404.html"), true);
});

test("404.html is a plain page that says it was not found, says it is fictional and links home", () => {
  assert.match(html, /^<!doctype html>\n<html lang="en"( data-copy="[a-z]+")?>/);
  assert.equal(html.match(/<h1>/g)?.length, 1);
  assert.match(html, /<h1>Page not found<\/h1>/);
  assert.match(html, /<title>[^<]*fictional[^<]*<\/title>/);
  assert.match(html, /href="\/">Go to /);
  assert.doesNotMatch(html, /<script|\son[a-z]+=|https?:\/\//i);
});

test("404.html carries its own policy and root addresses, because it is served at any depth", () => {
  // The header rules of the build name real paths, so an unknown address gets the policy from the page alone.
  assert.match(html, /<meta http-equiv="Content-Security-Policy" content="default-src 'none'; [^"]*">/);
  assert.doesNotMatch(html, /script-src|connect-src/);
  for (const [, target] of html.matchAll(/\s(?:href|src)="([^"]*)"/g)) {
    assert.match(target, /^[/#]/, target);
  }
});
