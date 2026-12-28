// Deliberately recognize only literal inspections and the exit-status idioms
// actually used by Pi. Unrecognized shell scripts remain unknown.
const file = /(?:[^\s"'|&;<>`$()\\*?\[\]{}#-][^\s"'|&;<>`$()\\*?\[\]{}#]*|"[^"$`\\]+"|'[^']+')/.source;
const cat = new RegExp(String.raw`^cat\s+(?:--\s+)?${file}$`);
const sed = new RegExp(String.raw`^sed\s+-n\s+(?:'\d+(?:,\d+)?p'|"\d+(?:,\d+)?p"|\d+(?:,\d+)?p)\s+${file}$`);
const isInspection = (statement: string) => cat.test(statement) || sed.test(statement);
const gitRead = /^(?:git status(?: --(?:short|branch)| -sb)*|git diff --(?:stat|shortstat|name-only|name-status)|git log -\d+ --oneline|git branch --show-current|git show(?:\s+(?:--(?:stat|name-only|name-status|oneline)|[A-Za-z0-9_./:@^~+=,-]+))*)$/;
const gitHunks = new RegExp(String.raw`^git diff --unified=\d+ --(?:\s+${file})+\s+\|\s+grep -E '[^'\n]+'\s+\|\s+head -\d+` + "$");
// Only literal grep/file diagnostics and bounded output pipes are read-only evidence.
const limitOutput = String.raw`(?:\s+\|\s+(?:head|tail)(?:\s+(?:-\d+|-n\s+\d+))?)?`;
const paths = String.raw`(?:\s+${file})+`;
const grepOptions = String.raw`(?:-[nREiFvrIlHhcosq]+|-[ABC]\d+|-[ABC]\s+\d+)`;
// grep can print context with options on either side of the pattern; literal glob paths are safe for reading.
const grepPaths = String.raw`(?:\s+(?:${file}|[A-Za-z0-9_./-]*\*[A-Za-z0-9_./*-]*))+`;
const grep = new RegExp(String.raw`^grep\s+(?:${grepOptions}\s+)*(?:--\s+)?\x27[^\x27\n]+\x27(?:\s+${grepOptions})*${grepPaths}${limitOutput}` + "$");
const rg = new RegExp(String.raw`^rg\s+(?:${grepOptions}\s+)*(?:--\s+)?\x27[^\x27\n]+\x27(?:\s+${grepOptions})*${grepPaths}${limitOutput}` + "$");
const gitGrep = new RegExp(String.raw`^git\s+grep\s+(?:${grepOptions}\s+)*(?:--\s+)?\x27[^\x27\n]+\x27(?:\s+${grepOptions})*${grepPaths}${limitOutput}` + "$");
const listing = new RegExp(String.raw`^(?:pwd|(?:ls|wc|stat|file)(?:\s+-[A-Za-z]+)*(?:\s+${file})*)$`);
const peek = new RegExp(String.raw`^(?:head|tail)\s+(?:-\d+|-n\s+\d+)${paths}` + "$");
const gitFiles = new RegExp(String.raw`^git diff --${paths}${limitOutput}` + "$");
function readOnly(line: string) {
  const command = line.replace(/\s+\|\|\s+true$/, "").replace(/\s+2>\s*\/dev\/null$/, "");
  return isInspection(command) || grep.test(command) || rg.test(command) || gitGrep.test(command) || listing.test(command) || peek.test(command) || gitRead.test(command) || gitHunks.test(command) || gitFiles.test(command) || /^echo '[^'\n]*'$/.test(command);
}

function statements(command: string, andChain = false): string[] | undefined {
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
    if (command.startsWith("&&", i)) {
      if (!andChain) return undefined;
      const part = command.slice(start, i).trim();
      if (!part) return undefined;
      parts.push(part);
      start = i + 2;
      i++;
      continue;
    }
    if (c === "`" || c === "#" || "(){}".includes(c) || command.startsWith("<<", i) ||
      (c === "&" && command.slice(i - 2, i + 2) !== "2>&1")) return undefined;
    if (c === ";" || c === "\n") {
      if (andChain) return undefined;
      const part = command.slice(start, i).trim();
      if (part) parts.push(part);
      start = i + 1;
    }
  }
  if (quote) return undefined;
  const last = command.slice(start).trim();
  if (last) parts.push(last);
  else if (andChain) return undefined;
  if (parts.some(p => /^(?:if|then|else|elif|fi|for|while|until|case|esac|do|done|function)\b/.test(p))) return undefined;
  return parts;
}

const tempLog = String.raw`(?:/(?:private/)?tmp/[A-Za-z0-9_./-]+\.log|/dev/null)`;
const redirect = new RegExp(String.raw`\s+>\s*${tempLog}(?:\s+2>&1)?$`);
const verify = /^(?:npm(?:\s+--prefix(?:=|\s+)[^\s]+)?\s+(?:run\s+)?(?:test|typecheck|lint|build)(?::[\w-]+)?(?:\s+--prefix(?:=|\s+)[^\s]+)?|(?:pnpm|yarn|bun)\s+(?:run\s+)?(?:test|typecheck|lint|build)(?::[\w-]+)?|deno\s+(?:test|check|lint)|node\s+--test|cargo\s+(?:test|check|clippy|build)|go\s+test|(?:python3?\s+-m\s+)?(?:pytest|unittest)|uv\s+run\s+pytest|tsc\s+--noEmit|npx\s+tsc\s+(?:--noEmit|(?:-p|--project)\s+\S+\s+--noEmit)|(?:\.\/)?(?:gradlew|mvnw)\s+(?:test|check)|mvn\s+test|dotnet\s+test|make\s+(?:test|check)|git\s+diff\s+--check|(?:bash\s+)?(?:\.\/)?scripts\/(?:[\w-]+-(?:probe|check|test)|test|check|lint|verify|probe)\.sh)(?:\s|$)/;
function validationCommand(line: string, verifyCommands: readonly string[] = []) {
  const command = line.replace(redirect, "").trim();
  if (/[|&;<>`$\n]/.test(command)) return undefined;
  const configured = verifyCommands.some(prefix => command === prefix || command.startsWith(prefix + " "));
  if (verify.test(command) || configured || (/^cargo\s+fmt(?:\s|$)/.test(command) && /(?:^|\s)--check(?:\s|$)/.test(command))) return command;
  return undefined;
}

type Step = { command?: string; prefix: string };
type Verification = { direct: string } | { steps: Step[]; requireSuccess?: boolean };
export type BashEvidence = { inspection: boolean; onlyInspection: boolean; verification?: Verification };

// The explicit-status form binds each marker to the immediately preceding
// command's $?; diagnostic-only logging is allowed, arbitrary scripts are not.
const assignment = /^([A-Za-z_]\w*)=\$\?$/;
const echoStatus = /^echo "([A-Za-z][A-Za-z0-9 _-]{0,63}) exit=\$([A-Za-z_]\w*)"$/;
const diagnostic = new RegExp(String.raw`^(?:tail\s+-\d+\s+${tempLog}|grep\s+(?:-[nE]+\s+)*'[^'\n]+'\s+${tempLog}(?:\s+\|\s+head\s+-\d+)?)$`);
function reportedVerification(command: string, verifyCommands: readonly string[] = []): Verification | undefined {
  const lines = command.split(/\r?\n/).map(line => line.trim()).filter(Boolean);
  const steps: Step[] = [], labels = new Set<string>();
  let variable: string | undefined;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    if (i === 0 && /^set -e(?:uo pipefail)?$/.test(line)) continue;
    const validated = validationCommand(line, verifyCommands);
    const formatter = /^cargo\s+fmt(?:\s+--all)?$/.test(line);
    if (validated || formatter) {
      const capture = assignment.exec(lines[i + 1] ?? "");
      const marker = echoStatus.exec(lines[i + 2] ?? "");
      if (!capture || !marker || capture[1] !== marker[2] || labels.has(marker[1]!)) return undefined;
      variable = capture[1]!;
      labels.add(marker[1]!);
      steps.push({ command: validated, prefix: marker[1]! + " exit=" });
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
  return steps.length ? { steps } : undefined;
}

// A single known verifier followed by $? capture, read-only output, and an
// explicit exit with that same status needs no text marker to prove its result.
function propagatedVerification(parts: string[] | undefined, verifyCommands: readonly string[] = []) {
  if (!parts || parts.length < 3) return undefined;
  const command = validationCommand(parts[0]!, verifyCommands);
  const capture = assignment.exec(parts[1]!);
  if (!command || !capture) return undefined;
  const status = "$" + capture[1];
  const last = parts.at(-1);
  if (last !== "exit " + status && last !== `exit "${status}"`) return undefined;
  const statusEcho = /^echo "(?:[A-Za-z_][A-Za-z0-9_ -]{0,63}=)?\$([A-Za-z_]\w*)"$/;
  return parts.slice(2, -1).every(part => readOnly(part) || statusEcho.exec(part)?.[1] === capture[1]) ? command : undefined;
}

// A single verifier with an immediately captured and uniquely printed exit code.
function reportedSingleVerification(parts: string[] | undefined, verifyCommands: readonly string[] = []): Verification | undefined {
  if (parts?.length !== 3) return undefined;
  const command = validationCommand(parts[0]!, verifyCommands);
  const capture = assignment.exec(parts[1]!);
  const marker = /^echo "EXIT_CODE=\$([A-Za-z_]\w*)"$/.exec(parts[2]!);
  if (command && capture && capture[1] === marker?.[1]) {
    return { steps: [{ command, prefix: "EXIT_CODE=" }], requireSuccess: true };
  }
  return undefined;
}

function verificationChain(command: string, verifyCommands: readonly string[] = []) {
  const parts = statements(command, true);
  if (!parts || parts.length < 2) return undefined;
  const commands = parts.map(part => validationCommand(part, verifyCommands));
  // The aggregate exit status proves the AND-chain outcome, not which step failed.
  return commands.every(Boolean) ? commands.join(" && ") : undefined;
}

// A leading directory change makes the repository of the verification command
// explicit. Keep the full command so it can only be cleared by rerunning the same check.
function chainedVerification(command: string, verifyCommands: readonly string[] = []) {
  const trimmed = command.trim();
  const match = /^cd\s+(?:"([^"\n]+)"|'([^'\n]+)'|([^\s;&|<>`$()]+))\s*&&\s*([^\n]+)$/.exec(trimmed);
  if (!match) return undefined;
  const rest = match[4]!.trim();
  const validated = validationCommand(rest, verifyCommands) ?? verificationChain(rest, verifyCommands);
  return validated ? trimmed : undefined;
}

export function observeBash(command: string, verifyCommands: readonly string[] = []): BashEvidence {
  const parts = statements(command);
  const direct = validationCommand(command, verifyCommands) ?? propagatedVerification(parts, verifyCommands) ?? verificationChain(command, verifyCommands) ?? chainedVerification(command, verifyCommands);
  const verification = direct ? { direct } : reportedSingleVerification(parts, verifyCommands) ?? reportedVerification(command, verifyCommands);
  return {
    inspection: !!parts?.some(part => isInspection(part.replace(/\s+\|\|\s+true$/, ""))),
    onlyInspection: !!parts?.length && parts.every(readOnly),
    verification: verification ?? (/^cargo\s+fmt(?:\s+--all)?$/.test(command.trim()) ? { steps: [{ prefix: "" }] } : undefined),
  };
}

export function verificationResults(plan: Verification, result: unknown, isError: boolean): { command?: string; passed?: boolean }[] {
  if ("direct" in plan) return [{ command: plan.direct, passed: !isError }];
  const content = (result as { content?: unknown } | undefined)?.content;
  const text = Array.isArray(content)
    ? content.filter(block => block?.type === "text" && typeof block.text === "string").map(block => block.text).join("\n")
    : "";
  const lines = text.split(/\r?\n/);
  return plan.steps.map(({ command, prefix }) => {
    if (!command) return {}; // a known formatter may modify source
    if (plan.requireSuccess && isError) return { command };
    const matches = lines.filter(line => line.startsWith(prefix));
    const status = matches.length === 1 ? matches[0]!.slice(prefix.length) : "";
    return { command, passed: /^\d{1,3}$/.test(status) && Number(status) <= 255 ? Number(status) === 0 : undefined };
  });
}
