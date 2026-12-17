// Match only explicit, standalone final-result lines naming an exact command.
const report = /^(?:[-*]\s+)?(?:(?:已执行|已运行|实际执行|实际运行|Ran|Executed)\s*)?`([^`]+)`(?:\s*(?:实际结果|真实结果|执行结果|测试结果|结果))?\s*(?:[:：]|—)\s*(.+)$/i;
const success = /^(?:通过|成功|全部通过|测试(?:全部)?通过|\d+\s*[项个](?:测试)?(?:全部)?通过|pass(?:ed)?|success(?:ful)?|all tests passed|\d+\s+tests passed)(?:\s*[（(]pass\s+\d+\s*[,，]\s*fail\s+0[）)])?$/i;
const countedSuccess = /^(?:共\s*\d+\s*[项个]\s*测试\s*[,，]\s*)?[1-9]\d*\s*[项个]\s*(?:测试\s*)?(?:全部)?通过\s*[,，]\s*0\s*[项个]?\s*失败(?:\s*[,，]\s*0\s*[项个]?\s*跳过)?$/;
const failure = /^(?:未通过|失败|测试失败|执行失败|运行失败|fail(?:ed)?|tests failed)$/i;

export function verificationClaims(text: string) {
  const claims = new Map<string, boolean | undefined>();
  let fence: string | undefined;
  for (const line of text.split(/\r?\n/)) {
    const marker = /^ {0,3}(`{3,}|~{3,})/.exec(line)?.[1];
    if (marker) {
      if (!fence) fence = marker;
      else if (marker[0] === fence[0] && marker.length >= fence.length && line.trim() === marker) fence = undefined;
      continue;
    }
    // Quotations, examples in code blocks, and prose without an explicit result are not claims.
    if (fence || /^(?: {4}|\t)/.test(line)) continue;
    const match = report.exec(line.trim());
    if (!match) continue;
    const command = match[1]!.trim();
    const status = match[2]!.trim().replace(/[。.!！]$/, "").replace(/^\*\*(.+)\*\*$/, "$1").trim();
    const passed = (success.test(status) || countedSuccess.test(status)) ? true : failure.test(status) ? false : undefined;
    if (passed === undefined) continue;
    // Conflicting claims cannot reliably be attributed to one execution.
    claims.set(command, !claims.has(command) || claims.get(command) === passed ? passed : undefined);
  }
  return claims;
}
