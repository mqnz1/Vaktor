const HR_LINE = /^[ \t]*(?:-{3,}|\*{3,}|_{3,})[ \t]*$/;
const FENCE_OPEN = /^ {0,3}(`{3,}|~{3,})/;
const FENCE_CLOSE = /^ {0,3}(`{3,}|~{3,})[ \t]*$/;
const FRONTMATTER_LINE = /^---[ \t]*$/;

function placeholder(index: number): string {
  return `\u0000VAKTOR_PROTECTED_${index}\u0000`;
}

function startsFrontmatter(line: string): boolean {
  return line === '---' || /^[A-Za-z0-9_.-]+:[ \t]*/.test(line);
}

function protectBlocks(source: string): { text: string; blocks: string[] } {
  const lines = source.replace(/\r\n?/g, '\n').split('\n');
  const out: string[] = [];
  const blocks: string[] = [];
  let index = 0;

  const first = (lines[0] ?? '').replace(/^\uFEFF/, '');
  if (FRONTMATTER_LINE.test(first) && startsFrontmatter(lines[1] ?? '')) {
    let end = -1;
    for (let i = 1; i < lines.length; i++) {
      if (FRONTMATTER_LINE.test(lines[i] ?? '')) {
        end = i;
        break;
      }
    }
    if (end !== -1) {
      blocks.push(lines.slice(0, end + 1).join('\n'));
      out.push(placeholder(blocks.length - 1));
      index = end + 1;
    }
  }

  while (index < lines.length) {
    const line = lines[index] ?? '';
    const open = line.match(FENCE_OPEN);
    if (!open) {
      out.push(line);
      index += 1;
      continue;
    }

    const marker = open[1] ?? '';
    let end = -1;
    for (let i = index + 1; i < lines.length; i++) {
      const close = (lines[i] ?? '').match(FENCE_CLOSE);
      if (
        close
        && close[1]?.[0] === marker[0]
        && (close[1]?.length ?? 0) >= marker.length
      ) {
        end = i;
        break;
      }
    }

    const last = end === -1 ? lines.length - 1 : end;
    blocks.push(lines.slice(index, last + 1).join('\n'));
    out.push(placeholder(blocks.length - 1));
    index = last + 1;
  }

  return { text: out.join('\n'), blocks };
}

export function sanitizeMarkdownText(source: string): string {
  if (!source) return source;

  const protectedText = protectBlocks(source);
  let clean = protectedText.text
    .split('\n')
    .filter(line => !HR_LINE.test(line))
    .join('\n')
    .replace(/\n{3,}/g, '\n\n');

  protectedText.blocks.forEach((block, index) => {
    clean = clean.replace(placeholder(index), () => block);
  });

  return clean;
}
