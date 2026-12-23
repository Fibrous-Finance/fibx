// Prints a CycloneDX SBOM of the built package to stdout; the release workflow
// attaches it. `npm sbom` cannot write this one: it reads the dependency tree,
// where the bundled packages and the build tools are all devDependencies.

import { bundledPackages, licenseOf, readJson } from "./bundled-packages.mjs";

const purl = (name, version) => `pkg:npm/${name.replaceAll("@", "%40")}@${version}`;

function licenses(license) {
	if (!license) return undefined;
	if (/ (AND|OR|WITH) /.test(license)) return [{ expression: license }];
	// "SEE LICENSE IN <file>" is npm's form for a licence with no SPDX id.
	if (license.startsWith("SEE LICENSE")) return [{ license: { name: license } }];
	return [{ license: { id: license } }];
}

function component(type, pkg) {
	const ref = purl(pkg.name, pkg.version);
	return {
		type,
		"bom-ref": ref,
		name: pkg.name,
		version: pkg.version,
		licenses: licenses(licenseOf(pkg)),
		purl: ref,
	};
}

const packages = bundledPackages();
if (packages.length === 0) {
	console.error("sbom: no bundled package was found");
	process.exit(1);
}

const root = component("application", readJson("package.json"));
const components = packages.map(([, pkg]) => component("library", pkg));

console.log(
	JSON.stringify(
		{
			$schema: "http://cyclonedx.org/schema/bom-1.6.schema.json",
			bomFormat: "CycloneDX",
			specVersion: "1.6",
			version: 1,
			metadata: { timestamp: new Date().toISOString(), component: root },
			components,
			// One file holds them all, so fibx contains each of them directly.
			dependencies: [{ ref: root.purl, dependsOn: components.map(({ purl }) => purl) }],
		},
		null,
		2
	)
);
