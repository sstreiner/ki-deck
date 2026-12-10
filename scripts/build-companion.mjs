#!/usr/bin/env node
// Packs the Kiro companion extension (extension/) into a .vsix that `kiro --install-extension`
// accepts. A .vsix is a zip: [Content_Types].xml, extension.vsixmanifest, extension/*.
// Run after `npm run build`, which bundles extension/dist/extension.js.
// No dependencies beyond Node.js (scripts/lib/zip.mjs writes the archive).

import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { zip } from "./lib/zip.mjs";

const REPO = join(dirname(fileURLToPath(import.meta.url)), "..");
const EXT = join(REPO, "extension");
const pkg = JSON.parse(readFileSync(join(EXT, "package.json"), "utf8"));
const FILES = ["package.json", "dist/extension.js"];
const out = join(EXT, `${pkg.name}-${pkg.version}.vsix`);

for (const f of FILES) {
  if (!existsSync(join(EXT, f))) {
    console.error(`missing extension/${f}: run npm run build first`);
    process.exit(1);
  }
}

const xml = (s) => s.replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]);

const contentTypes = `<?xml version="1.0" encoding="utf-8"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension=".json" ContentType="application/json"/><Default Extension=".js" ContentType="application/javascript"/><Default Extension=".vsixmanifest" ContentType="text/xml"/></Types>
`;

const manifest = `<?xml version="1.0" encoding="utf-8"?>
<PackageManifest Version="2.0.0" xmlns="http://schemas.microsoft.com/developer/vsx-schema/2011" xmlns:d="http://schemas.microsoft.com/developer/vsx-schema-design/2011">
  <Metadata>
    <Identity Language="en-US" Id="${xml(pkg.name)}" Version="${xml(pkg.version)}" Publisher="${xml(pkg.publisher)}" />
    <DisplayName>${xml(pkg.displayName)}</DisplayName>
    <Description xml:space="preserve">${xml(pkg.description)}</Description>
    <Categories>Other</Categories>
    <Properties>
      <Property Id="Microsoft.VisualStudio.Code.Engine" Value="${xml(pkg.engines.vscode)}" />
      <Property Id="Microsoft.VisualStudio.Code.ExtensionKind" Value="workspace" />
    </Properties>
  </Metadata>
  <Installation>
    <InstallationTarget Id="Microsoft.VisualStudio.Code" />
  </Installation>
  <Dependencies />
  <Assets>
    <Asset Type="Microsoft.VisualStudio.Code.Manifest" Path="extension/package.json" Addressable="true" />
  </Assets>
</PackageManifest>
`;

writeFileSync(
  out,
  zip([
    { name: "[Content_Types].xml", data: contentTypes },
    { name: "extension.vsixmanifest", data: manifest },
    ...FILES.map((f) => ({ name: `extension/${f}`, data: readFileSync(join(EXT, f)) })),
  ]),
);
console.log(`${relative(REPO, out)}  (${pkg.publisher}.${pkg.name} ${pkg.version})`);
