import { realpathSync } from "node:fs";
import path from "node:path";
import { type Node, type SourceFile, SyntaxKind } from "typescript/unstable/ast";
import {
	isCallExpression,
	isExportDeclaration,
	isExternalModuleReference,
	isIdentifier,
	isImportDeclaration,
	isImportEqualsDeclaration,
	isImportTypeNode,
	isLiteralTypeNode,
	isNoSubstitutionTemplateLiteral,
	isStringLiteral,
} from "typescript/unstable/ast/is";
import { API, type Project } from "typescript/unstable/async";

export const FORBIDDEN_PACKAGE = "@oh-my-pi/pi-coding-agent";

const FORBIDDEN_FILES = `/node_modules/${FORBIDDEN_PACKAGE}/`;
const CODE_FILE = /\.[cm]?[jt]sx?$/;

export type IsolationViolation =
	| {
			readonly kind: "forbidden";
			readonly file: string;
			readonly line: number;
			readonly specifier: string;
			readonly chain: readonly string[];
	  }
	| { readonly kind: "computed"; readonly file: string; readonly line: number; readonly chain: readonly string[] };

export type IsolationInput = {
	readonly root: string;
	readonly scope: readonly string[];
	readonly sources: readonly string[];
};

function lineOf(node: Node): number {
	const file = node.getSourceFile();
	return file.getLineAndCharacterOfPosition(node.getStart(file)).line + 1;
}

function moduleReferences(source: SourceFile): Node[] {
	const found: Node[] = [];
	const visit = (node: Node): void => {
		if (isImportDeclaration(node)) found.push(node.moduleSpecifier);
		else if (isExportDeclaration(node) && node.moduleSpecifier !== undefined) found.push(node.moduleSpecifier);
		else if (isImportEqualsDeclaration(node) && isExternalModuleReference(node.moduleReference))
			found.push(node.moduleReference.expression);
		else if (isImportTypeNode(node)) found.push(isLiteralTypeNode(node.argument) ? node.argument.literal : node.argument);
		else if (
			isCallExpression(node) &&
			(node.expression.kind === SyntaxKind.ImportKeyword || (isIdentifier(node.expression) && node.expression.text === "require")) &&
			node.arguments[0] !== undefined
		)
			found.push(node.arguments[0]);
		node.forEachChild(visit);
	};
	visit(source);
	return found;
}

async function moduleFile(project: Project, reference: Node, specifier: string, from: string): Promise<string | undefined> {
	const symbol = await project.checker.getSymbolAtLocation(reference);
	for (const handle of symbol?.declarations ?? []) {
		const declaration = await handle.resolve(project);
		if (declaration?.kind === SyntaxKind.SourceFile) return declaration.getSourceFile().fileName;
	}
	try {
		return Bun.resolveSync(specifier, path.dirname(from));
	} catch {
		return undefined;
	}
}

function matching(root: string, patterns: readonly string[]): string[] {
	return patterns.flatMap((pattern) => {
		const files = [...new Bun.Glob(pattern).scanSync({ cwd: root })].map((file) => file.split(path.sep).join("/")).sort();
		if (files.length === 0) throw new Error(`isolation gate: ${pattern} matches no file under ${root}`);
		return files;
	});
}

export async function checkIsolation(input: IsolationInput): Promise<IsolationViolation[]> {
	const root = realpathSync(input.root);
	const entries = matching(root, input.scope);
	const sources = matching(root, input.sources);
	const config = path.join(root, ".isolation-gate.tsconfig.json");
	const text = JSON.stringify({ extends: "./tsconfig.json", include: [], files: sources });
	const api = new API({
		cwd: root,
		fs: {
			readFile: (file) => (file === config ? text : undefined),
			fileExists: (file) => (file === config ? true : undefined),
		},
	});
	try {
		const project = (await api.updateSnapshot({ openProjects: [config] })).getProject(config);
		if (project === undefined) throw new Error(`isolation gate: TypeScript opened no project for ${config}`);
		const chains = new Map<string, readonly string[]>(entries.map((file) => [file, [file]]));
		const queue = [...entries];
		const violations: IsolationViolation[] = [];
		for (let file = queue.shift(); file !== undefined; file = queue.shift()) {
			const chain = chains.get(file) ?? [file];
			const absolute = path.join(root, file);
			const source = await project.program.getSourceFile(absolute);
			if (source === undefined) throw new Error(`isolation gate: ${chain.join(" → ")} reaches ${file}, which no program source covers`);
			for (const reference of moduleReferences(source)) {
				const specifier = isStringLiteral(reference) || isNoSubstitutionTemplateLiteral(reference) ? reference.text : undefined;
				const line = lineOf(reference);
				if (specifier === undefined) {
					violations.push({ kind: "computed", file, line, chain });
					continue;
				}
				const target = await moduleFile(project, reference, specifier, absolute);
				if (
					specifier === FORBIDDEN_PACKAGE ||
					specifier.startsWith(`${FORBIDDEN_PACKAGE}/`) ||
					target?.replaceAll("\\", "/").includes(FORBIDDEN_FILES) === true
				) {
					violations.push({ kind: "forbidden", file, line, specifier, chain });
					continue;
				}
				if (target === undefined || !CODE_FILE.test(target)) continue;
				const local = path.relative(root, realpathSync(target)).split(path.sep).join("/");
				if (local.startsWith("..") || local.split("/").includes("node_modules") || chains.has(local)) continue;
				chains.set(local, [...chain, local]);
				queue.push(local);
			}
		}
		return violations.sort((left, right) => (left.file === right.file ? left.line - right.line : left.file < right.file ? -1 : 1));
	} finally {
		await api.close();
	}
}
