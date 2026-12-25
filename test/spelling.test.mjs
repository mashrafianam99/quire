import test from "node:test";
import assert from "node:assert/strict";
import { buildShards, wordList } from "../scripts/build-dictionary.mjs";
import { createSpelling, wordsIn } from "../src/spelling.js";

const words = wordList(buildShards());
const wrongIn = (text, spelling = createSpelling(words)) => spelling.check(text).map((w) => w.word);

test("ordinary English has nothing wrong with it: inflected, irregular, joined and British words too", () => {
  assert.deepEqual(wrongIn("The children were running because everyone thought the organisation's biggest colour programme had stopped. "
    + "We've recognised that something underlying wasn't interpretable, reusable or predefined, and the cities' studies happened anyway."), []);
});

test("misspelled words are found where they are, with what was meant first", () => {
  const spelling = createSpelling(words);
  const text = "We will definately recieve the begining of teh lettr, and it occured to them that the other people had stoped.";
  assert.deepEqual(wrongIn(text), ["definately", "recieve", "begining", "teh", "lettr", "occured", "stoped"]);
  for (const { word, start, end } of spelling.check(text)) assert.equal(text.slice(start, end), word);
  const meant = { definately: "definitely", recieve: "receive", begining: "beginning", teh: "the", occured: "occurred", stoped: "stopped", Freind: "Friend", accomodate: "accommodate", lenght: "length" };
  for (const [wrong, right] of Object.entries(meant)) assert.equal(spelling.suggest(wrong)[0], right);
});

test("names, code, addresses and numbers aren't checked, and neither is another language", () => {
  assert.deepEqual(wordsIn("Rahim wrote get_value(xs) at foo@bar.com, www.exmple.com, C:/usrs and 4thh for HTTPX").map((w) => w.word), ["Rahim", "wrote", "and", "for"]);
  assert.deepEqual(wrongIn("Rahim met Karima in Dhaka with a friend"), []);
  assert.deepEqual(wrongIn("penelitian ini bertujuan untuk menganalisis penerapan kecerdasan buatan"), []);
});

test("a word with a letter the PDF has no text for isn't checked", () => {
  assert.deepEqual(wrongIn(`Three quar\u{f0002}ters of them and the wri\ufffdtten words are here`), []);
});

test("a word the user adds is right from then on", () => {
  const spelling = createSpelling(words);
  assert.deepEqual(wrongIn("We opened the quirelet for them", spelling), ["quirelet"]);
  spelling.accept("Quirelet");
  assert.deepEqual(wrongIn("We opened the quirelet for them", spelling), []);
});
