// Spell check for English while editing text, offline: which words of a text are misspelled, and what was probably meant. It
// knows WordNet's words (words.json, written by scripts/build-dictionary.mjs), the small words of
// dictionary-extra.js and the ones below. Nothing leaves the device.
import { ABBREVIATIONS, CONTRACTIONS, FUNCTION_WORDS, IRREGULAR } from "./dictionary-extra.js";
import { baseForms, normalize } from "./dictionary.js";

/** Common words neither WordNet nor dictionary-extra.js has. */
const MORE_WORDS = new Set(`else something anything everything someone anyone everyone nobody somebody anybody everybody whoever whichever whomever
whenever wherever herein thereof therein thereby whereby wherein hereby albeit versus versa etc amongst alongside whilst atop beside besides
undergone overridden redone undone rewritten foregone outgrown okay hello hey hi thanks oneself ourself youre
online offline login logout signup email emails app apps blog blogs blogger website websites webpage webpages homepage internet intranet wifi
username usernames metadata dataset datasets database databases namespace namespaces keyword keywords runtime middleware backend frontend
fullscreen workflow workflows lifecycle screenshot screenshots smartphone smartphones startup startups touchscreen podcast podcasts selfie
hashtag chatbot chatbots cybersecurity cyber phishing blockchain fintech biometric storytelling unsubscribe unsubscribed unsubscribes
tokenize tokenizer iterator iterators codebase whitespace checkbox checkboxes dropdown popup tooltip hyperlink hyperlinks plugin plugins
timestamp timestamps thumbnail thumbnails filename filenames foundational transformative infographic infographics stakeholder stakeholders
walkthrough walkthroughs coworker coworkers healthcare childcare wellbeing sustainability teammate teammates onboarding dataflow
predefined subset subsets convolutional preprint cryptocurrency cryptocurrencies multimedia crowdfunding ecommerce rideshare emoji emojis
pdf html url usb gps faq todo vs stats info admin config bio intro photo photos demo demos vlog reusability scalability
parentheses synopses diagnoses emphases syntheses inline standalone hotline timezone timezones wildcard wildcards widescreen heatmap repo dev params
modulator transceiver baseband multi autonomously reputational underrepresented customization handbook`.split(/\s+/));

/** Misspellings that the rules below take for a word (or that are one, but hardly ever the one meant). */
const MISSPELLED = { __proto__: null, calender: "calendar", grammer: "grammar", humourous: "humorous", wether: "whether", publically: "publicly", therefor: "therefore",
  writting: "writing", untill: "until", goed: "went", runned: "ran", eated: "ate", childs: "children", buyed: "bought", teached: "taught", catched: "caught", thinked: "thought",
  arguement: "argument", noticable: "noticeable", changable: "changeable", managable: "manageable", alot: "a lot", teh: "the", hte: "the", adn: "and",
  thier: "their", recieve: "receive", wich: "which", seperate: "separate", definately: "definitely",
  tounge: "tongue", basicly: "basically", comming: "coming", incidently: "incidentally", supercede: "supersede", truely: "truly" };

const PREFIX = /^(?:non|un|re|pre|sub|mis|over|under|micro|multi|co|inter|auto|hyper|meta|super|self|bio|geo|cyber|trans)(?=[a-z]{4})/;
const Z_FOR_S = /is(?=(?:e|ed|es|er|ers|ing|ation|ations|able)$)/; // organise → organize
// endings that make another word: [ending, what stood there]
const ENDINGS = [["ability", ["", "e"]], ["able", ["", "e"]], ["ally", ["al", ""]], ["ly", [""]], ["ness", [""]], ["ful", [""]], ["less", [""]], ["ity", ["", "e"]], ["al", [""]], ["like", [""]]];
const DOUBLING = /(?:^|[^aeiou])[aeiou][bdfgklmnprtvz]$/; // stop, begin: one vowel, one consonant
// longer verbs whose last syllable is stressed, so they double too
const STRESSED = new Set(`begin occur prefer refer confer infer defer transfer deter incur recur concur admit commit permit submit omit emit transmit
control compel expel propel repel patrol regret forget equip rebel excel acquit allot abhor upset reset unzip`.split(/\s+/));
const VOWEL_END = /[aeiou][^aeiou]*[aeiou]/; // more than one syllable, roughly

/** Whether `word` is `stem` + ing/ed/er with a consonant that should have been doubled (begining, stoped). */
function lacksDouble(word, stem) {
  const end = word.slice(stem.length);
  return word.startsWith(stem) && /^(?:ing|ed|er|est)$/.test(end) && DOUBLING.test(stem) && (STRESSED.has(stem) || !VOWEL_END.test(stem));
}

/** The words to look at in `text`, as {word, start, end}: not names, codes, addresses or anything with a digit in it. */
export function wordsIn(text) {
  const out = [];
  for (const m of text.matchAll(/\S+/g)) {
    if (/[\d_@\\/<>=+*|~^$%#&{}[\]\p{Co}\ufffd]|\w\.\w|\w\(/u.test(m[0])) continue; // (the last two: a letter the PDF has no text for)
    for (const w of m[0].matchAll(/\p{L}+(?:['’]\p{L}+)*/gu)) {
      // shortcut: a capitalised word may be a name, so it's only marked when it's a well-known mistake
      if (w[0].length < 3 || /[^a-z'’]/.test(w[0].slice(1)) || !/^[A-Za-z]/.test(w[0])) continue;
      out.push({ word: w[0], start: m.index + w.index, end: m.index + w.index + w[0].length });
    }
  }
  return out;
}

const ALPHABET = "abcdefghijklmnopqrstuvwxyz";
/** Every word one slip away from `word`: two letters swapped, one doubled or dropped, one wrong. Likeliest first. */
function* oneSlip(word) {
  for (let i = 0; i < word.length - 1; i++) yield word.slice(0, i) + word[i + 1] + word[i] + word.slice(i + 2);
  for (let i = 0; i < word.length; i++) yield word.slice(0, i) + word[i] + word.slice(i);
  for (let i = 0; i < word.length; i++) yield word.slice(0, i) + word.slice(i + 1);
  for (let i = 0; i < word.length; i++) for (const c of ALPHABET) yield word.slice(0, i) + c + word.slice(i + 1);
  for (let i = 0; i <= word.length; i++) for (const c of ALPHABET) yield word.slice(0, i) + c + word.slice(i);
}

const MOST = 5; // suggestions
const LONG = 14; // letters; two slips in a longer word take too long to look for
const FOREIGN = 0.6; // more unknown words than this and the text isn't in English
const FEW = 4; // words; too few to tell a language

/** @param {string[]} list words.json: every word, the ones with the most meanings first */
export function createSpelling(list) {
  const rank = new Map(list.map((w, i) => [w, i]));
  const small = [FUNCTION_WORDS, ABBREVIATIONS, CONTRACTIONS, IRREGULAR];
  const own = new Set(); // what the user added
  const isListed = (w) => rank.has(w) || MORE_WORDS.has(w) || small.some((t) => Object.hasOwn(t, w));
  // (began and children take no more endings)
  const isInflected = (w) => isListed(w) || baseForms(w).some((form) => isListed(form) && !lacksDouble(w, form)
    && !(Object.hasOwn(IRREGULAR, form) && !IRREGULAR[form].includes(form) && !w.startsWith(`${form}'`)));

  function isKnown(raw) {
    const word = normalize(raw);
    if (own.has(word)) return true;
    if (word in MISSPELLED) return false;
    const spellings = [word, word.replace(Z_FOR_S, "iz")];
    if (spellings.some(isInflected)) return true;
    const bases = [spellings[1], spellings[1].replace(PREFIX, "")];
    return bases.some((base) => isInflected(base) || ENDINGS.some(([end, befores]) => base.endsWith(end) && befores.some((before) => {
      const stem = base.slice(0, -end.length) + before;
      // (noticeable, changeable: after c and g the e stays)
      return stem.length > 3 && isListed(stem) && !(before === "e" && /[cg]e$/.test(stem) && end.startsWith("ab"));
    })));
  }

  /** What `raw` was probably meant to be, likeliest first. */
  function suggest(raw) {
    const word = normalize(raw);
    const placeOf = (w) => Math.min(...baseForms(w).map((f) => rank.get(f) ?? (isListed(f) ? 0 : Infinity)));
    const known = (words) => [...new Set(words)].filter((w) => w.length > 1 && w !== word && isInflected(w) && !(w in MISSPELLED));
    const slips = [...new Set(oneSlip(word))];
    let found = known(slips);
    const swapped = new Set(known([...oneSlip(word)].slice(0, 2 * word.length - 1))); // two swapped or one not doubled: the usual slips
    if (!found.length && word.length > 4 && word.length <= LONG) {
      // shortcut: two slips are looked for only among words with the same first letter
      found = known(slips.filter((w) => w[0] === word[0]).flatMap((w) => [...oneSlip(w)]));
    }
    found.sort((a, b) => swapped.has(b) - swapped.has(a) || (b[0] === word[0]) - (a[0] === word[0]) || isListed(b) - isListed(a) || placeOf(a) - placeOf(b));
    const all = [...new Set([MISSPELLED[word], ...found].filter(Boolean))].slice(0, MOST);
    return /^[A-Z]/.test(raw) ? all.map((w) => w[0].toUpperCase() + w.slice(1)) : all;
  }

  return {
    isKnown,
    suggest,
    /** The misspelled words of `text`, as wordsIn gives them; none when it isn't English. */
    check(text) {
      const words = wordsIn(text);
      const wrong = words.filter(({ word }) => (/^[A-Z]/.test(word) ? word.toLowerCase() in MISSPELLED && !own.has(word.toLowerCase()) : !isKnown(word)));
      return words.length >= FEW && wrong.length > words.length * FOREIGN ? [] : wrong;
    },
    /** From now on `raw` is right. */
    accept(raw) { own.add(normalize(raw)); },
  };
}
