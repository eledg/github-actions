// Picks the pnpm version to offer: the highest stable release that is no newer
// than the `latest` dist-tag and was published at least `minDays` days ago.
// Prints the current version instead when that pick is not newer than it, so
// the action never downgrades and treats "nothing newer" as a no-op.
//
// Usage: node select-version.js <npm-view-json> <current-version> <min-days>
// where the JSON is `npm view pnpm time dist-tags --json`.
const fs = require("node:fs");

const [metaPath, current, minDaysArg = "0"] = process.argv.slice(2);
const minDays = Number(minDaysArg);
if (!metaPath || !current || !Number.isFinite(minDays) || minDays < 0) {
  console.error("usage: select-version.js <npm-view-json> <current-version> <min-days>");
  process.exit(1);
}

const STABLE = /^(\d+)\.(\d+)\.(\d+)$/;
const parse = (v) => STABLE.exec(v)?.slice(1).map(Number);
const compare = (a, b) => {
  const [x, y] = [parse(a), parse(b)];
  for (let i = 0; i < 3; i++) if (x[i] !== y[i]) return x[i] - y[i];
  return 0;
};

const meta = JSON.parse(fs.readFileSync(metaPath, "utf8"));
const latest = meta["dist-tags"]?.latest;
if (!parse(latest)) {
  console.error(`npm returned no stable latest dist-tag (got '${latest}')`);
  process.exit(1);
}

const cutoff = Date.now() - minDays * 86_400_000;
const candidates = Object.entries(meta.time ?? {})
  .filter(([v, published]) => parse(v) && compare(v, latest) <= 0 && Date.parse(published) <= cutoff)
  .map(([v]) => v)
  .sort(compare);

const target = candidates.at(-1);
if (!target) {
  console.error(`No pnpm release is ${minDays} days old yet; staying on ${current}.`);
  process.stdout.write(current);
} else if (parse(current) && compare(target, current) <= 0) {
  console.error(`Newest release at least ${minDays} days old is ${target}; not newer than ${current}.`);
  process.stdout.write(current);
} else {
  process.stdout.write(target);
}
