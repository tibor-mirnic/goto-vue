import { posix } from 'node:path';
import ts from '@typescript/typescript6';

import {
  type Workspace,
  type WorkspacePackage,
  taskDependencyFields,
  taskDependencyPaths,
  workspaceDependency
} from './workspace.ts';

export const vueTypeTool = 'tooling/vueTsc.cjs';

const property = (expression: ts.Expression | undefined, name: string) => {
  while (expression && ts.isParenthesizedExpression(expression)) expression = expression.expression;
  if (!expression || !ts.isObjectLiteralExpression(expression)) return undefined;
  for (const member of expression.properties) {
    if (
      ts.isPropertyAssignment(member) &&
      (ts.isIdentifier(member.name) || ts.isStringLiteral(member.name)) &&
      member.name.text === name
    ) {
      return member.initializer;
    }
  }
};

const literal = (expression: ts.Expression | undefined): string | undefined => {
  if (!expression) return undefined;
  if (ts.isAsExpression(expression)) return literal(expression.expression);
  return ts.isStringLiteralLike(expression) ? expression.text : undefined;
};

const elements = (expression: ts.Expression | undefined) =>
  expression && ts.isArrayLiteralExpression(expression) ? expression.elements : [];

const configObject = (expression: ts.Expression | undefined) => {
  if (
    expression &&
    ts.isCallExpression(expression) &&
    ts.isIdentifier(expression.expression) &&
    expression.expression.text === 'defineConfig'
  ) {
    expression = expression.arguments[0];
  }
  if (expression && ts.isArrowFunction(expression)) {
    const { body } = expression;
    return ts.isBlock(body) ? body.statements.find(ts.isReturnStatement)?.expression : body;
  }
  return expression;
};

const readConfig = (content: string) => {
  // Parse the selected revision as data. Vite's config loader would execute historical code.
  const source = ts.createSourceFile('vite.config.ts', content, ts.ScriptTarget.Latest);
  const constants = new Map<string, ts.Expression>();
  for (const statement of source.statements) {
    if (!ts.isVariableStatement(statement) || !(statement.declarationList.flags & ts.NodeFlags.Const)) continue;
    for (const declaration of statement.declarationList.declarations) {
      if (ts.isIdentifier(declaration.name) && declaration.initializer) {
        constants.set(declaration.name.text, declaration.initializer);
      }
    }
  }
  const config = configObject(source.statements.find(ts.isExportAssignment)?.expression);
  return { tasks: property(property(config, 'run'), 'tasks'), constants };
};

const commandWord = String.raw`(?:"[^"\\]*"|'[^']*'|[\w@./:^=+*-][\w@./:^#=+*-]*)`;
const simpleCommand = new RegExp(String.raw`^\s*${commandWord}(?:\s+${commandWord})*\s*$`);
const commandTokens = new RegExp(commandWord, 'g');

const commandSegments = (command: string) => {
  const segments: string[] = [];
  let start = 0;
  for (const token of command.matchAll(/"(?:[^"\\]|\\.)*"|'[^']*'|&&/g)) {
    if (token[0] === '&&') {
      segments.push(command.slice(start, token.index));
      start = token.index + token[0].length;
    }
  }
  return [...segments, command.slice(start)];
};

const runTask = (words: readonly string[]) => {
  let index = 2;
  let filter: string | undefined;
  while (words[index]?.startsWith('--')) {
    const option = words[index++];
    if (option === '--cache' || option === '--no-cache') continue;
    if (option === '--concurrency-limit' && /^\d+$/.test(words[index] ?? '')) index++;
    else if (option === '--filter' && words[index]) filter = words[index++];
    else return undefined;
  }
  return { task: words[index], filter };
};

const runsVueTypeTool = (args: readonly string[], directory: string, unresolved: string) => {
  const isVueTypeTool = (argument: string | undefined) =>
    argument !== undefined && !posix.isAbsolute(argument) && posix.join(directory, argument) === vueTypeTool;

  for (let index = 0; index < args.length; index++) {
    const argument = args[index];
    if (argument === '--') return isVueTypeTool(args[index + 1]);
    if (argument === '-' || !argument.startsWith('-')) return isVueTypeTool(argument);
    if (/^--(?:enable-source-maps|no-warnings|trace-warnings|max-old-space-size=\d+)$/.test(argument)) continue;
    if (/^--(?:import|require)=.+$/.test(argument)) continue;
    if (argument === '--import' || argument === '--require' || argument === '-r') {
      const value = args[index + 1];
      if (value && !value.startsWith('-')) {
        index++;
        continue;
      }
    }
    // Unknown option arity or execution mode can change which argument is the entry point.
    if (args.slice(index + 1).some(isVueTypeTool)) {
      throw new Error(
        `${unresolved} Unsupported Node option ${argument.split('=', 1)[0]} before a possible entry point.`
      );
    }
    return false;
  }
  return false;
};

export const vueTypeConsumerPaths = (
  workspace: Workspace,
  app: string,
  dependencies: ReadonlyMap<string, readonly string[]>
) => {
  const consumers = new Map<string, readonly string[]>();
  const visited = new Set<string>();
  const configs = new Map<string, ReturnType<typeof readConfig>>();
  // The app Dockerfiles all invoke the package's build task. Use the same entry point for earlier revisions.
  const queue = [{ owner: workspace.packages.get(app)!, task: 'build', path: [app], required: false }];
  const enqueue = (owner: WorkspacePackage | undefined, reference: string, path: string[], required = true) => {
    const [name, task] = reference.split('#');
    const target = task ? workspace.packages.get(name) : owner;
    if (!target) {
      if (required) throw new Error(`Cannot resolve production task ${reference} reached from ${path.join(' -> ')}.`);
      return;
    }
    const targetName = target.manifest.name;
    queue.push({
      owner: target,
      task: task ?? name,
      path: path.at(-1) === targetName ? path : [...path, targetName],
      required
    });
  };
  for (const { owner, task, path, required } of queue) {
    const { directory, manifest } = owner;
    const key = `${directory}#${task}`;
    if (visited.has(key)) continue;
    let config = configs.get(directory);
    if (!config) {
      config = readConfig(workspace.readFile(`${directory}/vite.config.ts`) ?? '');
      configs.set(directory, config);
    }
    const definition = property(config.tasks, task);
    const script = manifest.scripts?.[task];
    const unresolved = `Cannot resolve production task ${manifest.name}#${task} in ${directory} for Vue build impact.`;
    if (script === undefined && definition === undefined) {
      if (required) throw new Error(unresolved);
      continue;
    }
    visited.add(key);
    const command = property(definition, 'command') ?? definition;
    const expressions = command && ts.isArrayLiteralExpression(command) ? command.elements : [command];
    const sources = script === undefined ? expressions.map(literal) : [script];
    for (const source of sources) {
      if (source === undefined || property(definition, 'cwd')) throw new Error(unresolved);
      for (const segment of commandSegments(source)) {
        if (!simpleCommand.test(segment)) {
          if (/^\s*(?:vp\s+run|node)(?:\s|$)/.test(segment)) throw new Error(unresolved);
          continue;
        }
        const words = (segment.match(commandTokens) ?? []).map((word) => word.replace(/^(['"])(.*)\1$/, '$2'));
        const [program, argument] = words;
        if (program === 'node' && runsVueTypeTool(words.slice(1), directory, unresolved) && !consumers.has(directory)) {
          consumers.set(directory, dependencies.get(directory) ?? path);
        }
        if (program !== 'vp' || argument !== 'run') continue;
        const run = runTask(words);
        if (!run?.task || (run.filter && run.filter !== `${manifest.name}^...`)) throw new Error(unresolved);
        if (run.filter === undefined) {
          enqueue(owner, run.task, path);
          continue;
        }
        for (const [targetDirectory, dependencyPath] of taskDependencyPaths(workspace, manifest.name)) {
          if (dependencyPath.length < 2) continue;
          enqueue(
            workspace.directories.get(targetDirectory),
            run.task,
            [...path, ...dependencyPath.slice(1, -1)],
            false
          );
        }
      }
    }
    const dependsOn = property(definition, 'dependsOn');
    const dependenciesExpression =
      dependsOn && ts.isIdentifier(dependsOn) ? config.constants.get(dependsOn.text) : dependsOn;
    if (dependsOn && (!dependenciesExpression || !ts.isArrayLiteralExpression(dependenciesExpression))) {
      throw new Error(unresolved);
    }
    for (const dependency of elements(dependenciesExpression)) {
      const reference = literal(dependency);
      if (reference) {
        enqueue(owner, reference, path);
        continue;
      }
      const dependencyTask = literal(property(dependency, 'task'));
      const from = property(dependency, 'from');
      const fields = from && ts.isArrayLiteralExpression(from) ? from.elements : [from];
      if (!dependencyTask) throw new Error(unresolved);
      for (const field of fields) {
        const dependencyField = taskDependencyFields.find((candidate) => candidate === literal(field));
        if (!dependencyField) throw new Error(unresolved);
        for (const [name, specifier] of Object.entries(manifest[dependencyField] ?? {})) {
          enqueue(workspaceDependency(workspace, owner, name, specifier), dependencyTask, path, false);
        }
      }
    }
  }
  return consumers;
};
