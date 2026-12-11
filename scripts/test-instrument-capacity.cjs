const assert = require("node:assert/strict");
const fs = require("node:fs");
const ts = require("typescript");
const Module = require("node:module");

const source = fs.readFileSync("src/lib/instrument-capacity.ts", "utf8");
const compiled = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 } }).outputText;
const mod = new Module("instrument-capacity", module);
mod.filename = "instrument-capacity.js";
mod.paths = module.paths;
mod._compile(compiled, mod.filename);
const { splitInstrumentInterval, fitsTechnicianCapacity, monthlyCoinAllocation } = mod.exports;
const hour = 3_600_000;
const at = (text) => Date.parse(text);

const acrossWeek = splitInstrumentInterval(at("2026-12-13T23:00:00+08:00"), at("2026-12-14T01:30:00+08:00"));
assert.deepEqual(acrossWeek, [
  { day: "2026-12-13", week: "2026-12-07", milliseconds: hour },
  { day: "2026-12-14", week: "2026-12-14", milliseconds: 1.5 * hour },
]);
assert.equal(fitsTechnicianCapacity([{day:"2026-12-14",week:"2026-12-14",milliseconds:7 * hour}], [{day:"2026-12-14",week:"2026-12-14",milliseconds:hour}]), true);
assert.equal(fitsTechnicianCapacity([{day:"2026-12-14",week:"2026-12-14",milliseconds:7 * hour}], [{day:"2026-12-14",week:"2026-12-14",milliseconds:hour + 1}]), false);
const week = Array.from({length:5}, (_, i) => ({day:`2026-12-${14+i}`,week:"2026-12-14",milliseconds:8 * hour}));
assert.equal(fitsTechnicianCapacity(week, [{day:"2026-12-19",week:"2026-12-14",milliseconds:1}]), false);
assert.throws(() => splitInstrumentInterval(NaN, 1), /invalid_time_range/);
const allocation = monthlyCoinAllocation(2026, 12, 2, ["student-b", "student-a", "student-c"]);
assert.equal(Object.values(allocation).reduce((sum, value) => sum + value, 0), 23 * 8 * hour);
assert.deepEqual(allocation, monthlyCoinAllocation(2026, 12, 2, ["student-c", "student-b", "student-a"]));
assert.deepEqual(monthlyCoinAllocation(2026, 12, 2, []), {});
console.log("Instrument capacity checks passed");
