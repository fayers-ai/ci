const test = require("node:test");
const assert = require("node:assert");
const { execFileSync } = require("node:child_process");

test("the default just recipe depends on lint, biome and test", () => {
	const out = execFileSync("just", ["--dump", "--dump-format", "json"], {
		encoding: "utf8",
	});
	const deps = JSON.parse(out).recipes.default.dependencies.map(
		(d) => d.recipe,
	);
	assert.deepStrictEqual(deps, ["lint", "biome", "test"]);
});
