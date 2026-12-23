export const REQUIRED_SKIP_SHELL_COMMANDS: readonly string[] = [
  "lordOfAgent.attach",
  "lordOfAgent.nextPending",
];

export interface SkipShellInspectInput {
  globalValue?: string[];
  workspaceValue?: string[];
  workspaceFolderValue?: string[];
}

export interface SkipShellEvaluation {
  nextGlobalValue: string[];
  missingInGlobal: string[];
  optedOutCommands: string[];
  needsGlobalUpdate: boolean;
  workspaceShadowed: boolean;
  shadowingScope: "workspace" | "workspaceFolder" | null;
  shadowingCommands: string[];
}

function dedupeStrings(items: readonly string[] | undefined): string[] {
  const result: string[] = [];
  const seen = new Set<string>();
  for (const raw of items ?? []) {
    if (typeof raw !== "string") {
      continue;
    }
    const trimmed = raw.trim();
    if (!trimmed || seen.has(trimmed)) {
      continue;
    }
    seen.add(trimmed);
    result.push(trimmed);
  }
  return result;
}

/**
 * Evaluate VS Code `terminal.integrated.commandsToSkipShell` across scopes.
 * Preserves explicit `-cmdId` opt-outs and detects workspace array shadowing.
 */
export function evaluateSkipShellConfig(
  inspectResult: SkipShellInspectInput,
  requiredCommands: readonly string[] = REQUIRED_SKIP_SHELL_COMMANDS
): SkipShellEvaluation {
  const dedupedGlobal = dedupeStrings(inspectResult.globalValue);
  const globalSet = new Set(dedupedGlobal);
  const optedOutCommands: string[] = [];
  const missingInGlobal: string[] = [];
  const nextGlobalValue = [...dedupedGlobal];

  for (const cmd of requiredCommands) {
    if (globalSet.has(`-${cmd}`)) {
      optedOutCommands.push(cmd);
      continue;
    }
    if (!globalSet.has(cmd)) {
      missingInGlobal.push(cmd);
      nextGlobalValue.push(cmd);
      globalSet.add(cmd);
    }
  }

  const optedOutSet = new Set(optedOutCommands);
  let shadowingScope: "workspace" | "workspaceFolder" | null = null;
  let effectiveLayer: string[] | null = null;

  if (Array.isArray(inspectResult.workspaceFolderValue)) {
    shadowingScope = "workspaceFolder";
    effectiveLayer = dedupeStrings(inspectResult.workspaceFolderValue);
  } else if (Array.isArray(inspectResult.workspaceValue)) {
    shadowingScope = "workspace";
    effectiveLayer = dedupeStrings(inspectResult.workspaceValue);
  }

  const shadowingCommands: string[] = [];
  if (effectiveLayer !== null) {
    const layerSet = new Set(effectiveLayer);
    for (const cmd of requiredCommands) {
      if (optedOutSet.has(cmd) || layerSet.has(`-${cmd}`)) {
        continue;
      }
      if (!layerSet.has(cmd)) {
        shadowingCommands.push(cmd);
      }
    }
  }

  return {
    nextGlobalValue,
    missingInGlobal,
    optedOutCommands,
    needsGlobalUpdate: missingInGlobal.length > 0,
    workspaceShadowed: shadowingCommands.length > 0,
    shadowingScope: shadowingCommands.length > 0 ? shadowingScope : null,
    shadowingCommands,
  };
}
