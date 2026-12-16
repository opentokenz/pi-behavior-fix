// Deliberately recognize only literal inspections and the exit-status idioms
// actually used by Pi. Unrecognized shell scripts remain unknown.
const file = /(?:[^\s"'|&;<>`$()\\*?\[\]{}#-][^\s"'|&;<>`$()\\*?\[\]{}#]*|"[^"$`\\]+"|'[^']+')/.source;
const cat = new RegExp(String.raw`^cat\s+(?:--\s+)?${file}$`);
const sed = new RegExp(String.raw`^sed\s+-n\s+(?:'\d+(?:,\d+)?p'|"\d+(?:,\d+)?p"|\d+(?:,\d+)?p)\s+${file}$`);
const isInspection = (statement: string) => cat.test(statement) || sed.test(statement);
const gitRead = /^(?:git status(?: --(?:short|branch)| -sb)*|git diff --(?:stat|shortstat|name-only|name-status)|git log -\d+ --oneline)$/;
const gitHunks = new RegExp(String.raw`^git diff --unified=\d+ --(?:\s+${file})+\s+\|\s+grep -E '[^'\n]+'\s+\|\s+head -\d+` + "$");
// Only literal grep/file diagnostics and bounded output pipes are read-only evidence.
const limitOutput = String.raw`(?:\s+\|\s+(?:head|tail)(?:\s+(?:-\d+|-n\s+\d+))?)?`;
const paths = String.raw`(?:\s+${file})+`;
const grepOptions = String.raw`(?:-[nREiFvrIlHhcosq]+|-[ABC]\d+|-[ABC]\s+\d+)`;
// grep can print context with options on either side of the pattern; literal glob paths are safe for reading.
const grepPaths = String.raw`(?:\s+(?:${file}|[A-Za-z0-9_./-]*\*[A-Za-z0-9_./*-]*))+`;
const grep = new RegExp(String.raw`^grep\s+(?:${grepOptions}\s+)*(?:--\s+)?\x27[^\x27\n]+\x27(?:\s+${grepOptions})*${grepPaths}${limitOutput}` + "$");
const peek = new RegExp(String.raw`^(?:head|tail)\s+(?:-\d+|-n\s+\d+)${paths}` + "$");
const gitFiles = new RegExp(String.raw`^git diff --${paths}${limitOutput}` + "$");
function readOnly(line: string) {
  const command = line.replace(/\s+\|\|\s+true$/, "").replace(/\s+2>\s*\/dev\/null$/, "");
  return isInspection(command) || grep.test(command) || peek.test(command) || gitRead.test(command) || gitHunks.test(command) || gitFiles.test(command) || /^echo '[^'\n]*'$/.test(command);
}

function statements(command: string): string[] | undefined {
  const parts: string[] = [];
  let quote = "", start = 0;
  for (let i = 0; i < command.length; i++) {
    const c = command[i]!;
    if (c === "\\" && quote !== "'") {
      if (command[i + 1] === "\n" || i + 1 === command.length) return undefined;
      i++;
      continue;
    }
    if (quote) {
      if (c === quote) quote = "";
      else if (quote === '"' && (c === "`" || command.startsWith("$(", i))) return undefined;
      continue;
    }
    if (c === "'" || c === '"') { quote = c; continue; }
    // Do not interpret conditionals, here-docs, expansions, or shell comments.
    if (c === "`" || c === "#" || "(){}".includes(c) || command.startsWith("<<", i) ||
      command.startsWith("&&", i) || c === "&") return undefined;
    if (c === ";" || c === "\n") {
      const part = command.slice(start, i).trim();
      if (part) parts.push(part);
      start = i + 1;
    }
  }
  if (quote) return undefined;
  const last = command.slice(start).trim();
  if (last) parts.push(last);
  if (parts.some(p => /^(?:if|then|else|elif|fi|for|while|until|case|esac|do|done|function)\b/.test(p))) return undefined;
  return parts;
}

const tempLog = String.raw`(?:/(?:private/)?tmp/[A-Za-z0-9_./-]+\.log|/dev/null)`;
const redirect = new RegExp(String.raw`\s+>\s*${tempLog}(?:\s+2>&1)?$`);
const verify = /^(?:npm\s+(?:run\s+)?(?:test|typecheck|lint|build)(?::[\w-]+)?|(?:pnpm|yarn)\s+(?:run\s+)?(?:test|typecheck|lint|build)(?::[\w-]+)?|node\s+--test|cargo\s+(?:test|check|clippy|build)|go\s+test|(?:python3?\s+-m\s+)?pytest|tsc\s+--noEmit|make\s+(?:test|check)|git\s+diff\s+--check|(?:bash\s+)?(?:\.\/)?scripts\/(?:[\w-]+-(?:probe|check|test)|test|check|lint|verify|probe)\.sh)(?:\s|$)/;
function validationCommand(line: string) {
  const command = line.replace(redirect, "").trim();
  if (/[|&;<>`$\n]/.test(command)) return undefined;
  if (verify.test(command) || (/^cargo\s+fmt(?:\s|$)/.test(command) && /(?:^|\s)--check(?:\s|$)/.test(command))) return command;
  return undefined;
}

type Step = { command?: string; label: string };
type Verification = { direct: string } | { steps: Step[] };
export type BashEvidence = { inspection: boolean; onlyInspection: boolean; verification?: Verification };

// The explicit-status form binds each marker to the immediately preceding
// command's $?; diagnostic-only logging is allowed, arbitrary scripts are not.
const assignment = /^([A-Za-z_]\w*)=\$\?$/;
const echoStatus = /^echo "([A-Za-z][A-Za-z0-9 _-]{0,63}) exit=\$([A-Za-z_]\w*)"$/;
const diagnostic = new RegExp(String.raw`^(?:tail\s+-\d+\s+${tempLog}|grep\s+(?:-[nE]+\s+)*'[^'\n]+'\s+${tempLog}(?:\s+\|\s+head\s+-\d+)?)$`);
function reportedVerification(command: string): Verification | undefined {
  const lines = command.split(/\r?\n/).map(line => line.trim()).filter(Boolean);
  const steps: Step[] = [], labels = new Set<string>();
  let variable: string | undefined;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    if (i === 0 && /^set -e(?:uo pipefail)?$/.test(line)) continue;
    const validated = validationCommand(line);
    const formatter = /^cargo\s+fmt(?:\s+--all)?$/.test(line);
    if (validated || formatter) {
      const capture = assignment.exec(lines[i + 1] ?? "");
      const marker = echoStatus.exec(lines[i + 2] ?? "");
      if (!capture || !marker || capture[1] !== marker[2] || labels.has(marker[1]!)) return undefined;
      variable = capture[1]!;
      labels.add(marker[1]!);
      steps.push({ command: validated, label: marker[1]! });
      i += 2;
      continue;
    }
    if (!variable) return undefined;
    if (diagnostic.test(line) || readOnly(line)) continue;
    if (line === `exit "$${variable}"` && i === lines.length - 1) continue;
    const guard = /^if \[ "\$([A-Za-z_]\w*)" -ne 0 \]; then (.+?)(?:; else (.+))?; fi$/.exec(line);
    if (guard?.[1] === variable) {
      // Accept only explicit read-only diagnostic branches or a final exit with the captured status.
      const branches = [guard[2]!, ...(guard[3] ? [guard[3]] : [])];
      if (branches.every(branch => {
        const body = statements(branch);
        return body?.length && body.every((part, j) => readOnly(part) || diagnostic.test(part) ||
          (j === body.length - 1 && part === `exit "$${variable}"`));
      })) continue;
    }
    return undefined;
  }
  return steps.some(step => step.command) ? { steps } : undefined;
}

export function observeBash(command: string): BashEvidence {
  const parts = statements(command);
  const direct = validationCommand(command);
  return {
    inspection: !!parts?.some(part => isInspection(part.replace(/\s+\|\|\s+true$/, ""))),
    onlyInspection: !!parts?.length && parts.every(readOnly),
    verification: direct ? { direct } : reportedVerification(command),
  };
}

export function verificationResults(plan: Verification, result: unknown, isError: boolean): { command?: string; passed?: boolean }[] {
  if ("direct" in plan) return [{ command: plan.direct, passed: !isError }];
  const content = (result as { content?: unknown } | undefined)?.content;
  const text = Array.isArray(content)
    ? content.filter(block => block?.type === "text" && typeof block.text === "string").map(block => block.text).join("\n")
    : "";
  const lines = text.split(/\r?\n/);
  return plan.steps.map(({ command, label }) => {
    if (!command) return {}; // a known formatter may modify source
    const prefix = label + " exit=";
    const matches = lines.filter(line => line.startsWith(prefix));
    const status = matches.length === 1 ? matches[0]!.slice(prefix.length) : "";
    return { command, passed: /^\d{1,3}$/.test(status) && Number(status) <= 255 ? Number(status) === 0 : undefined };
  });
}
