import { strict as assert } from "node:assert";
import { mkdtemp, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { BlocklistScreening } from "../src/adapters.js";

const addrs = (n: number) => Array.from({ length: n }, (_, i) => "0x" + i.toString(16).padStart(40, "0"));

test("the sanctions list reports its age, and a refresh that loses most entries is refused and reported", async () => {
  const file = join(await mkdtemp(join(tmpdir(), "recievr-list-")), "list.json");
  await writeFile(file, JSON.stringify(addrs(10)));
  const old = new Date(Date.now() - 40 * 3_600_000);
  await utimes(file, old, old);
  const refused: string[] = [];
  const list = new BlocklistScreening(file, -1, (r) => refused.push(r));
  assert.equal(list.size, 10);
  assert.ok(list.ageHours()! > 39 && list.ageHours()! < 41, "a 40 hour old file reads as 40 hours old");

  await writeFile(file, JSON.stringify(addrs(3)));
  assert.equal(await list.isFlagged("arbitrum", addrs(10)[9]!), true, "the old list stays in force");
  assert.equal(refused.length, 1);
  assert.match(refused[0]!, /shrank from 10 to 3/);

  await writeFile(file, JSON.stringify(addrs(12)));
  assert.equal(await list.isFlagged("arbitrum", addrs(12)[11]!), true, "a good refresh is taken");
  assert.ok(list.ageHours()! < 1);
  assert.equal(new BlocklistScreening(null).ageHours(), null);
});
