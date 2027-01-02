"use strict";
const assert = require('node:assert/strict');
global.window = {};
require('../app-base.js');
for (const key of ['wuerfelVolumen', 'wuerfelOberflaeche', 'quaderVolumen', 'quaderOberflaeche']) {
  for (const diff of [1, 2, 3]) {
    for (let i = 0; i < 100; i++) {
      const ex = window.MB.GEN[key](diff);
      const match = ex.svg.match(/<path class="shape-outline" d="M ([\d.]+) ([\d.]+) L ([\d.]+) ([\d.]+) L ([\d.]+) ([\d.]+) L ([\d.]+) ([\d.]+) Z"/);
      assert.ok(match, key + ': Vorderfläche fehlt');
      const x = +match[1], y = +match[2], width = +match[3] - x, height = +match[6] - y;
      assert.ok(x >= 0 && y >= 0 && x + width <= 300 && y + height <= 220, key + ': außerhalb des SVG');
      if (key.startsWith('wuerfel')) assert.ok(width >= 95 && height >= 95, key + ': Würfel zu klein');
      assert.ok(width > 0 && height > 0);
    }
  }
}
console.log('KOERPER_GRAFIK_OK (1200 Fälle)');