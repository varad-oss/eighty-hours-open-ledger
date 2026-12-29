// What the page says about the assistant and the member's words. Chat messages, and the short results the assistant
// reads, leave this device: the page's free AI server and on to a model provider, or the member's own provider.
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

import { AssistantMount } from "../site.js";

const here = (/** @type {string} */ p) => new URL(`../${p}`, import.meta.url);
const en = JSON.parse(await readFile(here("i18n/en.json"), "utf8"));
const es = JSON.parse(await readFile(here("i18n/es.json"), "utf8"));
const dicts = { en, es };

const SAYS = {
  en: { server: /free AI server/, provider: /model provider/, own: /your own provider/, warn: /do not type a (one-time )?code or your (whole|full) notice/i },
  es: { server: /servidor de IA gratuito/i, provider: /proveedor del modelo/i, own: /su propio proveedor/i, warn: /no escriba (aqu[ií] )?(un c[oó]digo|ning[uú]n c[oó]digo)/i },
};

for (const lang of /** @type {const} */ (["en", "es"])) {
  test(`${lang}: the chat intro says where chat text goes and what not to type into it`, () => {
    const intro = dicts[lang]["chat.intro"];
    for (const [what, pattern] of Object.entries(SAYS[lang])) {
      assert.match(intro, pattern, `chat.intro must say: ${what}`);
    }
  });

  test(`${lang}: the greeting is translated and warns too`, () => {
    const greeting = dicts[lang]["chat.greeting"];
    assert.ok(greeting, "chat.greeting");
    assert.match(greeting, lang === "en" ? /AI server/ : /servidor de IA/);
    assert.match(greeting, lang === "en" ? /do not type a code or your whole notice/i : /no escriba un c[oó]digo ni su aviso completo/i);
  });

  test(`${lang}: no line says nothing ever leaves the device, or that the AI can never see what is typed`, () => {
    const d = dicts[lang];
    const text = Object.values(d).join("\n");
    const forbidden = lang === "en"
      ? [/Everything stays on this device/i, /Nothing leaves this browser/i, /sends nothing to anyone/i, /never sees your signed statements/i, /no AI model sees it/i]
      : [/Todo se queda en este dispositivo/i, /Nada sale de este navegador/i, /no env[ií]a nada a nadie/i, /nunca ve sus (declaraciones|constancias)/i, /ning[uú]n modelo de IA lo ve/i];
    for (const pattern of forbidden) {
      assert.doesNotMatch(text, pattern);
    }
    assert.match(d["principle.local"], lang === "en" ? /chat/ : /chat/);
    assert.match(d["principle.body"], lang === "en" ? /type in the chat/ : /escriba en el chat/);
    assert.match(d["dialog.vault.sentence"], lang === "en" ? /already/ : /ya /);
    assert.match(d["consent.vault.sends"], lang === "en" ? /already/ : /ya /);
    assert.match(d["data.body"], /IA|AI/);
  });
}

test("the text in index.html and in site.js before the dictionaries load is the English dictionary's", async () => {
  const html = await readFile(here("app.html"), "utf8");
  for (const key of ["principle.body", "principle.local", "notice.name.hint", "chat.intro", "data.body", "data.confirm.text"]) {
    const found = new RegExp(`data-i18n="${key.replace(/\./g, "\\.")}"[^>]*>([^<]*)<`).exec(html);
    assert.equal(found?.[1], en[key], key);
  }
  assert.equal(AssistantMount.GREETING, en["chat.greeting"]);
  for (const key of ["title", "sentence", "confirm", "decline"]) {
    assert.equal(AssistantMount.DIALOGS.vault_write[key], en[`dialog.vault.${key}`], key);
  }
});

test("the assistant's instructions and tool words do not promise that it never sees a typed code", async () => {
  const hocon = await readFile(here("hours_wallet.hocon"), "utf8");
  assert.doesNotMatch(hocon, /You never see it/);
  const actions = await readFile(here("site-actions.js"), "utf8");
  assert.match(actions, /already sent to the AI server/);
});

test("the limit drill says which limit it shows: repeat calls for one question, not money and not model tokens", () => {
  assert.equal(en["proof.drill.limit.title"], "Asked twice for one question");
  assert.match(en["proof.drill.limit.what"], /limits repeat calls/);
  assert.match(en["proof.drill.limit.what"], /not money or model tokens/);
  assert.equal(es["proof.drill.limit.title"], "Consultado dos veces para una sola pregunta");
  assert.match(es["proof.drill.limit.what"], /limita las consultas repetidas/);
  assert.match(es["proof.drill.limit.what"], /no el dinero ni los tokens del modelo/);
});
