"use strict";
const assert = require("node:assert/strict");
global.window = {};
require("../app-base.js");
const types = new Set();
for (const diff of [1, 2, 3]) {
  for (let i = 0; i < 300; i++) {
    const ex = window.MB.GEN.kreisdiagramm(diff);
    const rows = [...ex.svg.matchAll(/<text class="dim-label" x="178" y="\d+">([^<]+): (\d+)<\/text>/g)];
    assert.equal(rows.length, diff === 1 ? 3 : diff === 2 ? 4 : 5);
    const counts = rows.map(r => +r[2]);
    const total = counts.reduce((a, b) => a + b, 0);
    const name = rows.find(r => ex.question.includes(r[1]));
    types.add(ex.badge);
    if (ex.badge.includes('Absolute')) assert.equal(ex.answer, +name[2]);
    if (ex.badge.includes('Gesamt')) assert.equal(ex.answer, total);
    if (ex.badge.includes('Relative')) assert.equal(ex.answer, Math.round(+name[2] / total * 100));
    if (ex.badge.includes('Bruch')) {
      const [a, b] = ex.answer.split('/').map(Number);
      assert.equal(a / b, +name[2] / total);
    }
    if (ex.badge.includes('Vergleich')) {
      const biggest = rows[counts.indexOf(Math.max(...counts))];
      assert.equal(ex.answer, biggest[1]);
      assert.ok(ex.explanation.includes(String(Math.round(Math.max(...counts) / total * 100)) + ' %'));
    }
    if (ex.inputType === 'mc') assert.equal(ex.choices[ex.correctIndex], ex.answer);
  }
}
assert.equal(types.size, 5);
console.log('KREISDIAGRAMM_OK (900 Fälle, 5 Typen)');