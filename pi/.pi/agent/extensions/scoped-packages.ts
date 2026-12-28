/**
 * Scoped packages.
 *
 * Loads packages from the `scopedPackages` setting when `--scopes`
 * names one of their scopes. Packages in `packages` load in every run.
 *
 *   "scopedPackages": [
 *     { "source": "npm:pi-open-artifacts", "scopes": ["oa", "data"] }
 *   ]
 *
 *   pi-bolt --scopes oa,data
 */
import {
    existsSync,
    mkdirSync,
    readFileSync,
    readdirSync,
    realpathSync,
    statSync,
} from "node:fs";
import { dirname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import {
    getAgentDir,
    type ExtensionAPI,
} from "@earendil-works/pi-coding-agent";

type ScopedPackage = { source: string; scopes: string[]; settingsFile: string };
type ResourceDirs = { skills: string[]; prompts: string[]; themes: string[] };

function readJson(file: string): any {
    try {
        return JSON.parse(readFileSync(file, "utf8"));
    } catch {
        return undefined;
    }
}

function scopedPackages(files: string[]): ScopedPackage[] {
    const list: ScopedPackage[] = [];
    for (const file of files) {
        const entries = readJson(file)?.scopedPackages;
        if (!Array.isArray(entries)) continue;
        for (const entry of entries) {
            if (typeof entry?.source !== "string") continue;
            const scopes = Array.isArray(entry.scopes)
                ? entry.scopes.filter((s: unknown) => typeof s === "string")
                : [];
            list.push({
                source: entry.source,
                scopes,
                settingsFile: realpathSync(file),
            });
        }
    }
    return list;
}

function npmName(spec: string): string {
    const at = spec.lastIndexOf("@");
    return at > 0 ? spec.slice(0, at) : spec;
}

async function packageDir(
    pi: ExtensionAPI,
    pkg: ScopedPackage,
    agentDir: string,
): Promise<string | undefined> {
    if (pkg.source.startsWith("npm:")) {
        const spec = pkg.source.slice("npm:".length);
        const root = join(agentDir, "scopes");
        const dir = join(root, "node_modules", npmName(spec));
        if (!existsSync(join(dir, "package.json"))) {
            mkdirSync(root, { recursive: true });
            const result = await pi.exec(
                "npm",
                ["install", "--prefix", root, "--no-audit", "--no-fund", spec],
                { timeout: 180_000 },
            );
            if (result.code !== 0)
                throw new Error(
                    result.stderr.trim() || `npm install ${spec} failed`,
                );
        }
        return existsSync(join(dir, "package.json")) ? dir : undefined;
    }
    if (pkg.source.includes(":"))
        throw new Error(`unsupported source ${pkg.source}`);
    const dir = resolve(dirname(pkg.settingsFile), pkg.source);
    return existsSync(dir) ? dir : undefined;
}

function filesIn(path: string): string[] {
    if (!existsSync(path)) return [];
    if (statSync(path).isFile()) return [path];
    const index = ["index.ts", "index.js"]
        .map((name) => join(path, name))
        .find(existsSync);
    if (index) return [index];
    const files: string[] = [];
    for (const item of readdirSync(path, { withFileTypes: true })) {
        if (item.name.startsWith(".") || item.name === "node_modules") continue;
        const full = join(path, item.name);
        if (item.isFile() && /\.(ts|js)$/.test(item.name)) files.push(full);
        else if (item.isDirectory()) files.push(...filesIn(full));
    }
    return files;
}

function extensionFiles(dir: string): string[] {
    const manifest = readJson(join(dir, "package.json"))?.pi?.extensions;
    const roots =
        Array.isArray(manifest) && manifest.length > 0
            ? manifest.map((item: unknown) => resolve(dir, String(item)))
            : [join(dir, "extensions")];
    return roots.flatMap(filesIn);
}

function resourceDirs(dir: string): ResourceDirs {
    const manifest = readJson(join(dir, "package.json"))?.pi ?? {};
    const pick = (key: keyof ResourceDirs): string[] => {
        const declared = manifest[key];
        const paths = Array.isArray(declared)
            ? declared.map((item: unknown) => resolve(dir, String(item)))
            : [join(dir, key)];
        return paths.filter(existsSync);
    };
    return {
        skills: pick("skills"),
        prompts: pick("prompts"),
        themes: pick("themes"),
    };
}

function splitScopes(value: string): string[] {
    return value
        .split(",")
        .map((scope) => scope.trim())
        .filter(Boolean);
}

/** The flag value is not readable in the factory, so read it from argv. */
function scopesFromArgv(argv: string[]): string[] {
    for (let i = 0; i < argv.length; i++) {
        const arg = argv[i];
        if (arg === "--scopes") {
            const next = argv[i + 1];
            if (next !== undefined && !next.startsWith("-") && !next.startsWith("@"))
                return splitScopes(next);
        } else if (arg.startsWith("--scopes=")) {
            return splitScopes(arg.slice("--scopes=".length));
        }
    }
    return [];
}

export default async function (pi: ExtensionAPI) {
    pi.registerFlag("scopes", {
        type: "string",
        description: "Scopes to load, comma separated",
    });

    const found: ResourceDirs = { skills: [], prompts: [], themes: [] };
    pi.on("resources_discover", () => ({
        skillPaths: found.skills,
        promptPaths: found.prompts,
        themePaths: found.themes,
    }));

    // Load in the factory, before session_start, so loaded packages see the
    // session events as other packages do.
    const wanted = new Set(scopesFromArgv(process.argv));
    if (wanted.size === 0) return;

    const agentDir = getAgentDir();
    const file = join(agentDir, "settings.json");
    if (!existsSync(file)) return;

    for (const pkg of scopedPackages([file])) {
        if (!pkg.scopes.some((scope) => wanted.has(scope))) continue;
        try {
            const dir = await packageDir(pi, pkg, agentDir);
            if (!dir) continue;
            for (const entry of extensionFiles(dir)) {
                const factory = (await import(pathToFileURL(entry).href)).default;
                if (typeof factory === "function") await factory(pi);
            }
            const dirs = resourceDirs(dir);
            found.skills.push(...dirs.skills);
            found.prompts.push(...dirs.prompts);
            found.themes.push(...dirs.themes);
        } catch (error) {
            console.error(
                `scoped-packages: ${pkg.source}: ${(error as Error).message}`,
            );
        }
    }
}
