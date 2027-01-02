/* Fakten-, Sprach- und Rechenregression für die beiden Wander-Generatoren. */
"use strict";
const assert = require("node:assert/strict");
global.window = {};
require("../app-base.js");

for (const key of ["textaufgabeWandern", "textaufgabeWandertag"]) {
  for (const diff of [1, 2, 3]) {
    for (let i = 0; i < 300; i++) {
      const ex = window.MB.GEN[key](diff);
      const match = ex.question.match(/starten (?:sie )?auf (\d+) m Seehöhe und erreichen den Gipfel auf (\d+) m Seehöhe/);
      assert.ok(match, `${key}: Höhenangaben fehlen: ${ex.question}`);
      assert.equal(ex.answer, Number(match[2]) - Number(match[1]));
      assert.ok(ex.answer > 0);
      assert.ok(!/wandern in den/i.test(ex.question), ex.question);
      assert.match(ex.question, /Höhenunterschied/);
      if (key === "textaufgabeWandern") {
        assert.match(ex.question, /auf den Großglockner/);
        assert.equal(Number(match[2]), 3798);
        assert.match(ex.question, /vereinfachten Rechenaufgabe/);
      } else {
        assert.match(ex.question, /fiktiven Aufgabe/);
      }
    }
  }
}
console.log("WANDERAUFGABEN_OK (1800 Fälle)");