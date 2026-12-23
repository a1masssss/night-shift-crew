/**
 * The Scout source for functions declared with too many parameters.
 *
 * A file is parsed with the TypeScript compiler and never matched as text. The compiler of
 * TypeScript 7 is a program of its own: `typescript/sync` runs it beside this process and asks
 * it for the tree of one text at a time (`createSourceFile`). A scan starts it once and stops
 * it when the scan ends, and a checkout without source files never starts it.
 *
 * What counts as a function:
 *
 * - a function declaration, at the top of a file or nested in another function;
 * - a method declaration of a class;
 * - an arrow function or a function expression that is the initialiser of a variable.
 *
 * A constructor, a signature without a body (an overload, an abstract method, an ambient
 * function, a member of an interface or a type) and an inline callback are not counted.
 */

import { createHash } from "node:crypto";
import { join, resolve } from "node:path";
import {
  type ArrowFunction,
  type FunctionDeclaration,
  type FunctionExpression,
  isArrowFunction,
  isClassLikeDeclaration,
  isFunctionDeclaration,
  isFunctionExpression,
  isIdentifier,
  isMethodDeclaration,
  isVariableDeclaration,
  type MethodDeclaration,
  type Node,
  type ParameterDeclaration,
  type SourceFile,
} from "typescript/ast";
import { API } from "typescript/sync";
import { DEFAULT_LIMITS } from "../config.ts";
import type { BacklogItem } from "../item.ts";
import { sourceFiles } from "./long-files.ts";
import { DISK_FILES, type RepoFiles } from "./repo-files.ts";
import { oneLine, place, type WorkSource } from "./source.ts";

/** The source's name in the configuration, and what its ids start with. */
export const TOO_MANY_PARAMETERS_SOURCE = "too-many-parameters";

/** One function or method with a body, as a file declares it. */
export interface DeclaredFunction {
  /** Its name as the file writes it; the method of a named class is `Class.method`. */
  readonly name: string;
  /** The line its name is on, counted from 1. */
  readonly line: number;
  /** Its parameters: a rest or a destructured parameter is one, a `this` pseudo-parameter none. */
  readonly parameters: number;
}

/** The name of a default export that is a function without a name. */
export const UNNAMED_FUNCTION = "default";

/** The kinds of node whose parameters are counted. */
type FunctionNode = FunctionDeclaration | MethodDeclaration | ArrowFunction | FunctionExpression;

/** A function of the tree: its node, its name and the node its line is read from. */
interface Declaration {
  readonly node: FunctionNode;
  readonly name: string;
  readonly anchor: Node;
}

function functionDeclaration(node: Node): Declaration | undefined {
  if (!isFunctionDeclaration(node)) return undefined;
  return { node, name: node.name?.text ?? UNNAMED_FUNCTION, anchor: node.name ?? node };
}

/** A method of a class. The method of an object literal is an inline callback and is none. */
function classMethod(node: Node, file: SourceFile): Declaration | undefined {
  if (!isMethodDeclaration(node) || !isClassLikeDeclaration(node.parent)) return undefined;
  const method = node.name.getText(file);
  const owner = node.parent.name?.text;
  return { node, name: owner === undefined ? method : `${owner}.${method}`, anchor: node.name };
}

/** A variable whose initialiser is itself an arrow function or a function expression. */
function variableFunction(node: Node, file: SourceFile): Declaration | undefined {
  if (!isVariableDeclaration(node) || node.initializer === undefined) return undefined;
  const value = node.initializer;
  if (!isArrowFunction(value) && !isFunctionExpression(value)) return undefined;
  return { node: value, name: node.name.getText(file), anchor: node.name };
}

/** True for the `this` pseudo-parameter, which types the receiver and takes no argument. */
function isThisParameter(parameter: ParameterDeclaration): boolean {
  return isIdentifier(parameter.name) && parameter.name.text === "this";
}

/** The function a node declares, or undefined when it declares none that is counted. */
function declaredFunction(node: Node, file: SourceFile): DeclaredFunction | undefined {
  const found =
    functionDeclaration(node) ?? classMethod(node, file) ?? variableFunction(node, file);
  // Without a body it is a signature: the function that takes the arguments is elsewhere.
  if (found?.node.body === undefined) return undefined;
  return {
    name: found.name,
    line: file.getLineAndCharacterOfPosition(found.anchor.getStart(file)).line + 1,
    parameters: found.node.parameters.filter((parameter) => !isThisParameter(parameter)).length,
  };
}

/** The functions and methods a parsed file declares, in the order of the file. */
export function declaredFunctions(file: SourceFile): DeclaredFunction[] {
  const found: DeclaredFunction[] = [];
  const visit = (node: Node): void => {
    const declared = declaredFunction(node, file);
    if (declared) found.push(declared);
    node.forEachChild(visit);
  };
  visit(file);
  return found;
}

/** Reads the functions of TypeScript texts. The compiler runs beside it until it is closed. */
export interface FunctionReader {
  /** The functions and methods a text declares, in the order of the text. */
  functionsOf(text: string): DeclaredFunction[];
  /** Stops the compiler. */
  close(): void;
}

/** The file name every text is parsed under: only `.ts` files are scanned, and no path is read. */
const PARSED_AS = "/too-many-parameters.ts";

/** Starts the TypeScript compiler and reads functions with it. Close the reader after use. */
export function openFunctionReader(): FunctionReader {
  const api = new API({});
  return {
    functionsOf: (text) => {
      const parsed = api.createSourceFile(PARSED_AS, text);
      try {
        return declaredFunctions(parsed.sourceFile);
      } finally {
        parsed.dispose();
      }
    },
    close: () => api.close(),
  };
}

/** The functions declared with more parameters than a function may have. */
export function tooManyParameters(
  functions: readonly DeclaredFunction[],
  maxParameters: number,
): DeclaredFunction[] {
  return functions.filter((declared) => declared.parameters > maxParameters);
}

/** The functions of one file that have too many parameters. */
export interface TooManyParametersFile {
  /** The file's path in the repository, with `/` between its parts. */
  readonly file: string;
  readonly functions: readonly DeclaredFunction[];
}

const HASH_CHARS = 12;

/**
 * The id of a file's item: the source's name and a hash of the file's path in the repository.
 * No function name, line number, count or threshold is part of it, so the file keeps its id
 * while its functions change. The hash keeps the id safe in a branch name whatever the path
 * holds.
 */
export function tooManyParametersId(file: string): string {
  const digest = createHash("sha256").update(file).digest("hex");
  return [TOO_MANY_PARAMETERS_SOURCE, digest.slice(0, HASH_CHARS)].join("-");
}

/** With the files that are too long: a refactoring, nothing is broken or untested. */
const TOO_MANY_PARAMETERS_PRIORITY = 4;

function functionCount(count: number): string {
  return count === 1 ? "1 function" : `${count} functions`;
}

/** The item of one file: it lists the file's functions and asks for their options objects. */
export function tooManyParametersItem(
  found: TooManyParametersFile,
  maxParameters: number,
): BacklogItem {
  const count = functionCount(found.functions.length);
  return {
    id: tooManyParametersId(found.file),
    source: TOO_MANY_PARAMETERS_SOURCE,
    title: oneLine(`Group the parameters of ${count} in ${found.file} into an options object`),
    detail: [
      `${found.file} declares ${count} with more parameters than the threshold of ${maxParameters}:`,
      ...found.functions.map(
        (declared) =>
          `- ${declared.name} (${place(found.file, declared.line)}): ${declared.parameters} parameters`,
      ),
      "Group the parameters of each of them into one options object, a single typed parameter whose properties are the old parameters, and update every call site in the repository to pass that object, so that behaviour is unchanged and the tests still pass.",
    ].join("\n"),
    priority: TOO_MANY_PARAMETERS_PRIORITY,
  };
}

/** The most items one scan yields unless the options say otherwise. */
export const DEFAULT_TOO_MANY_PARAMETERS_LIMIT = 50;

/** What the source is given: the checkout to scan, its threshold and, for tests, its fakes. */
export interface TooManyParametersSourceOptions {
  /** The target repository's checkout. */
  readonly repoPath: string;
  /**
   * The most parameters a function may be declared with and be no work
   * (`limits.maxFunctionParameters`). @default 4
   */
  readonly maxParameters?: number;
  /** The most items of one scan, in the order of their paths. @default 50 */
  readonly limit?: number;
  /** Lists the directories and reads the source files. @default the disk */
  readonly files?: RepoFiles;
  /** Starts the reader of one scan, which the scan closes. @default the TypeScript compiler */
  readonly open?: () => FunctionReader;
}

/** What one scan works with. */
interface Scan {
  readonly root: string;
  readonly files: RepoFiles;
  readonly reader: FunctionReader;
  readonly maxParameters: number;
  readonly limit: number;
}

/** One item for each of the files that has a function over the threshold, up to the limit. */
async function scanFiles(scan: Scan, paths: readonly string[]): Promise<BacklogItem[]> {
  const items: BacklogItem[] = [];
  for (const file of paths) {
    if (items.length >= scan.limit) break;
    const declared = scan.reader.functionsOf(await scan.files.read(join(scan.root, file)));
    const functions = tooManyParameters(declared, scan.maxParameters);
    if (functions.length > 0) {
      items.push(tooManyParametersItem({ file, functions }, scan.maxParameters));
    }
  }
  return items;
}

/**
 * The source files below `src/` that declare a function or a method with more parameters than
 * a function may have, one item for each file, in the order of the paths.
 */
export function tooManyParametersSource(options: TooManyParametersSourceOptions): WorkSource {
  const settings = {
    root: resolve(options.repoPath),
    files: options.files ?? DISK_FILES,
    maxParameters: options.maxParameters ?? DEFAULT_LIMITS.maxFunctionParameters,
    limit: options.limit ?? DEFAULT_TOO_MANY_PARAMETERS_LIMIT,
  };
  const open = options.open ?? openFunctionReader;
  return {
    name: TOO_MANY_PARAMETERS_SOURCE,
    collect: async () => {
      const paths = await sourceFiles(settings.root, settings.files);
      if (paths.length === 0) return [];
      const reader = open();
      try {
        return await scanFiles({ ...settings, reader }, paths);
      } finally {
        reader.close();
      }
    },
  };
}
