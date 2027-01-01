// The network map (package MAP; DESIGN 5.5): buildMap and layoutMap are pure and tested with node (test/map), drawMap touches the page.
// Not in parts.json yet.
"use strict";

// stub: MAP
// data: GET /api/v1/map; now: ms. -> { nodes: [{ id, kind, title, lines, via, mark }], links: [{ from, to, medium, text, level, extra }], notes }
function buildMap(data, now) { return { nodes: [], links: [], notes: [] }; }

// -> { width, height, box: { id: { x, y, w, h } }, path: [{ d, medium, level, label }] }
function layoutMap(map) { return { width: 0, height: 0, box: {}, path: [] }; }

// Only createElementNS, textContent and classes: the page's CSP forbids style=
function drawMap(svg, map, layout) { }

if (typeof module !== "undefined") module.exports = { buildMap, layoutMap };
