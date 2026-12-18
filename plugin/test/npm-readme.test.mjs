import "./temp.mjs";
import { test } from "node:test";
import assert from "node:assert/strict";
import { npmReadme } from "../../tools/npm-readme.mjs";

test("the npm README pins relative links and images to the tag and leaves absolute and anchor links alone", () => {
  const out = npmReadme('<img src="assets/a.png"> <a href="LICENSE">L</a> [Install](docs/INSTALL.md#req) ![s](assets/s.png) [x](https://e.com) [y](#top)', "v1.2.3");
  assert.equal(out, '<img src="https://raw.githubusercontent.com/clockgrove/pendulum/v1.2.3/assets/a.png"> <a href="https://github.com/clockgrove/pendulum/blob/v1.2.3/LICENSE">L</a> [Install](https://github.com/clockgrove/pendulum/blob/v1.2.3/docs/INSTALL.md#req) ![s](https://raw.githubusercontent.com/clockgrove/pendulum/v1.2.3/assets/s.png) [x](https://e.com) [y](#top)');
});
