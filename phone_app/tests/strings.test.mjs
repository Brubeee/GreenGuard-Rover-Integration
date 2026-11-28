import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { activeLanguage, applyStaticTranslations, CORE_TRANSLATION_KEYS, loadLanguage, saveLanguage, STRINGS, translate } from "../strings.mjs";

test("English, Hindi, and Gujarati have keyed coverage for every core workflow string", () => {
  const keys = Object.keys(STRINGS.en.messages).sort();
  for (const locale of ["hi", "gu"]) {
    assert.deepEqual(Object.keys(STRINGS[locale].messages).sort(), keys, locale + " key coverage");
    for (const key of CORE_TRANSLATION_KEYS) {
      assert.notEqual(STRINGS[locale].messages[key], STRINGS.en.messages[key], locale + "." + key + " must be translated");
    }
  }
  assert.ok(STRINGS.hi.preview && STRINGS.gu.preview);
  assert.match(STRINGS.hi.note, /preview|पूर्वावलोकन/i);
  assert.match(STRINGS.gu.note, /preview|પૂર્વાવલોકન/i);
});

test("selected locale is persisted and invalid or unavailable storage safely falls back", () => {
  const values = new Map();
  const storage = { getItem: (key) => values.get(key) ?? null, setItem: (key, value) => values.set(key, value) };
  assert.equal(loadLanguage(storage), "en");
  assert.equal(saveLanguage(storage, "gu"), true);
  assert.equal(loadLanguage(storage), "gu");
  assert.equal(saveLanguage(storage, "invalid"), false);
  assert.equal(loadLanguage({ getItem() { throw new Error("storage blocked"); } }), "en");
  assert.equal(saveLanguage({ setItem() { throw new Error("storage full"); } }, "hi"), false);
});

test("translation variables preserve the user's field name and localized text", () => {
  const fieldName = "North East / કપાસ";
  assert.equal(translate("hi", "draftFieldLabel", { field: fieldName }), "इस खेत में सहेजा जाएगा: " + fieldName);
  assert.equal(activeLanguage("gu").lang, "gu");
  assert.equal(activeLanguage("unsupported").lang, "en");
});

test("the app's static translation apply path resolves each home visit guide key", async () => {
  const html = await readFile(new URL("../index.html", import.meta.url), "utf8");
  const keys = [...html.matchAll(/data-i18n="(visitGuide(?:Title|Choose|Notice|Save))"/g)].map((match) => match[1]);
  assert.deepEqual(keys, ["visitGuideTitle", "visitGuideChoose", "visitGuideNotice", "visitGuideSave"]);

  for (const locale of ["en", "hi", "gu"]) {
    const elements = keys.map((key) => ({ dataset: { i18n: key }, textContent: key }));
    const root = { querySelectorAll: (selector) => selector === "[data-i18n]" ? elements : [] };
    applyStaticTranslations(root, locale);
    for (const element of elements) {
      assert.equal(element.textContent, translate(locale, element.dataset.i18n), `${locale}.${element.dataset.i18n} uses the applied translation`);
      assert.notEqual(element.textContent, element.dataset.i18n, `${locale}.${element.dataset.i18n} must not show the raw key`);
    }
  }
});
