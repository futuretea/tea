import xterm from "@xterm/headless";

const { Terminal } = xterm;

export interface VirtualTerminalRenderResult {
  readonly rows: string[];
  readonly wrappedRows: number[];
  readonly maxRenderedWidth: number;
}

/**
 * Feeds ANSI-encoded lines into a real headless VT100/xterm terminal emulator and reads back
 * the rendered character grid, reporting any unintended line wraps at the requested column width.
 */
export async function renderInVirtualTerminal(
  lines: readonly string[],
  options: { cols: number; rows?: number },
): Promise<VirtualTerminalRenderResult> {
  const rowCount = options.rows ?? Math.max(24, lines.length * 2 + 4);
  const term = new Terminal({
    cols: options.cols,
    rows: rowCount,
    allowProposedApi: true,
    convertEol: false,
    scrollback: Math.max(100, lines.length * 3),
  });

  try {
    const payload = lines.join("\r\n");
    await new Promise<void>((resolve) => {
      term.write(payload, () => resolve());
    });

    const buffer = term.buffer.active;
    const totalUsed = buffer.baseY + buffer.cursorY + 1;
    const rows: string[] = [];
    const wrappedRows: number[] = [];
    let maxRenderedWidth = 0;

    for (let y = 0; y < totalUsed; y += 1) {
      const line = buffer.getLine(y);
      if (!line) continue;
      if (line.isWrapped) wrappedRows.push(y);
      const text = line.translateToString(true);
      rows.push(text);
      if (text.length > maxRenderedWidth) maxRenderedWidth = text.length;
    }

    return { rows, wrappedRows, maxRenderedWidth };
  } finally {
    term.dispose();
  }
}
