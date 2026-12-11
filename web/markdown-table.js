// Small, dependency-free Markdown-table parser. It intentionally accepts only
// header + divider tables, so ordinary prose containing a pipe stays prose.
(() => {
  function splitRow(line) {
    const value = String(line || "").trim();
    if (!value.includes("|")) return null;
    const parts = [], cell = [];
    let escaped = false, inCode = false;
    for (const char of value) {
      if (escaped) { cell.push(char); escaped = false; }
      else if (char === "\\") { cell.push(char); escaped = true; }
      else if (char === "`") { cell.push(char); inCode = !inCode; }
      else if (char === "|" && !inCode) { parts.push(cell.join("").trim()); cell.length = 0; }
      else cell.push(char);
    }
    parts.push(cell.join("").trim());
    if (value.startsWith("|")) parts.shift();
    if (value.endsWith("|")) parts.pop();
    return parts.length ? parts : null;
  }
  const isDivider = (cell) => /^:?-{3,}:?$/.test(cell.trim());
  function parseTableAt(lines, start) {
    const headers = splitRow(lines[start]);
    const divider = splitRow(lines[start + 1]);
    if (!headers?.length || !divider || headers.length !== divider.length || !divider.every(isDivider)) return null;
    const rows = [];
    let nextIndex = start + 2;
    while (nextIndex < lines.length) {
      const cells = splitRow(lines[nextIndex]);
      if (!cells) break;
      rows.push(Array.from({ length: headers.length }, (_, index) => cells[index] || ""));
      nextIndex += 1;
    }
    return { table: { headers, rows }, nextIndex };
  }
  function allTables(source) {
    const lines = String(source || "").replace(/\r\n/g, "\n").split("\n");
    const tables = [];
    let fenced = false;
    for (let index = 0; index < lines.length;) {
      if (/^\s*```/.test(lines[index])) { fenced = !fenced; index += 1; continue; }
      const parsed = fenced ? null : parseTableAt(lines, index);
      if (parsed) { tables.push(parsed.table); index = parsed.nextIndex; } else index += 1;
    }
    return tables;
  }
  globalThis.LocalHubMarkdown = { parseTableAt, allTables };
})();
