import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";

const manifest = JSON.parse(readFileSync("scripts/browser-dependencies.json", "utf8"));
const discovered = new Set();
function inspect(dir) {
  for (const file of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, file.name).replaceAll("\\", "/");
    if (file.isDirectory()) {
      const entry = manifest.find((e) => e.directory === path);
      if (entry) {
        assert.ok(entry.source && entry.version, path);
        const digest = createHash("sha256");
        for (const name of readdirSync(path).sort()) {
          const child = join(path, name);
          assert.ok(statSync(child).isFile(), child);
          digest.update(name + "\0");
          digest.update(createHash("sha256").update(readFileSync(child)).digest("hex") + "\n");
        }
        assert.equal(digest.digest("hex"), entry.sha256, path);
        discovered.add(entry);
        continue;
      }
      inspect(path);
      continue;
    }
    if (path.startsWith("public/vendor/")) {
      const entry = manifest.find((e) => e.path === path);
      assert.ok(entry?.source && entry.version, path);
      const bytes = readFileSync(path);
      assert.equal(createHash("sha256").update(bytes).digest("hex"), entry.sha256, path);
      if (entry.package === "pdfjs-dist" && /\.m?js$/.test(path))
        assert.ok(bytes.includes(entry.version), path);
      discovered.add(entry);
    } else if (/\.(js|html|mjs)$/.test(path)) {
      const src = readFileSync(path, "utf8");
      for (const match of src.matchAll(
        /<script\b[^>]*\bsrc=["'](https?:\/\/[^"']+)["'][^>]*>|import\s*\(\s*["'](https?:\/\/[^"']+)["']\s*\)|(?:import|export)\s+(?:[^"'`]*?\sfrom\s+)?["'](https?:\/\/[^"']+)["']|new\s+(?:Shared)?Worker\s*\(\s*["'](https?:\/\/[^"']+)["']|importScripts\s*\(\s*["'](https?:\/\/[^"']+)["']/gi
      )) {
        const url = match[1] || match[2] || match[3] || match[4] || match[5];
        const entry = manifest.find((e) => e.url === url && e.entry === path);
        assert.ok(entry, path + " loads an unlisted dependency: " + url);
        if (entry.package) assert.ok(url.includes("/npm/" + entry.package + "@" + entry.version));
        if (entry.integrity && match[1])
          assert.ok(match[0].includes('integrity="' + entry.integrity + '"'));
        discovered.add(entry);
      }
    }
  }
}
inspect("public");
assert.equal(discovered.size, manifest.length, "Unused or duplicate dependency record");
const pdfApp = readFileSync("public/app.js", "utf8");
const pdfVersions = new Set(
  manifest.filter((e) => e.package === "pdfjs-dist").map((e) => e.version)
);
assert.equal(pdfVersions.size, 1, "PDF.js main module and worker must share one version");
const [pdfVersion] = pdfVersions;
if (pdfVersion === "3.11.174") {
  const calls = [...pdfApp.matchAll(/\bpdfjs\.getDocument\s*\(([^)]*)\)/g)];
  assert.equal(calls.length, 1, "Review every PDF.js document-loading call");
  assert.match(calls[0][1], /\bisEvalSupported\s*:\s*false\b/);
} else {
  const pdfRoot = `/vendor/pdfjs/${pdfVersion}/`;
  for (const file of ["pdf.min.mjs", "pdf.worker.min.mjs"]) {
    assert.ok(
      manifest.some((e) => e.path === "public" + pdfRoot + file),
      file
    );
  }
  assert.ok(pdfApp.includes(`import('${pdfRoot}pdf.min.mjs')`));
  assert.ok(pdfApp.includes(`PDF_VENDOR_ROOT = '${pdfRoot}'`));
  assert.ok(pdfApp.includes("workerSrc = PDF_VENDOR_ROOT + 'pdf.worker.min.mjs'"));
  assert.doesNotMatch(
    pdfApp + readFileSync("public/index.html", "utf8"),
    /pdf(?:\.worker)?\.min\.js\b/
  );
}
if (process.argv.includes("--advisories")) {
  const versions = {};
  for (const e of manifest)
    if (e.package) versions[e.package] = [...new Set([...(versions[e.package] || []), e.version])];
  const res = await fetch("https://registry.npmjs.org/-/npm/v1/security/advisories/bulk", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(versions)
  });
  assert.ok(res.ok, "Browser advisory lookup failed: " + res.status);
  for (const [pkg, list] of Object.entries(await res.json()))
    for (const advisory of list) {
      console.log(pkg, advisory.severity, advisory.title, advisory.url);
      if (
        pkg === "pdfjs-dist" &&
        advisory.url.endsWith("/GHSA-wgrm-67xf-hhpq") &&
        versions[pkg].length === 1 &&
        versions[pkg][0] === "3.11.174"
      ) {
        console.log("PDF.js loading uses the workaround in the upstream advisory");
        continue;
      }
      if (["high", "critical"].includes(advisory.severity)) process.exitCode = 1;
    }
}
console.log("Verified browser dependency inventory:", discovered.size);
