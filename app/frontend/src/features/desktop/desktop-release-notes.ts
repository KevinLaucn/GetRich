export type DesktopReleaseNotes = {
  body: string;
  sourceUrl?: string;
  licenseUrl?: string;
};

function safeHttpsUrl(value: string): string | undefined {
  try {
    const url = new URL(value);
    return url.protocol === 'https:' && !url.username && !url.password ? url.href : undefined;
  } catch {
    return undefined;
  }
}

/**
 * The updater manifest's notes contain optional legal/source metadata.
 * Keep it accessible, but never pass it off as the release changelog.
 * All non-metadata lines remain literal text (no HTML interpretation).
 */
export function parseDesktopReleaseNotes(
  notes: string | null | undefined,
  version: string,
): DesktopReleaseNotes {
  const result: DesktopReleaseNotes = { body: '' };
  const lines = (notes ?? '').replace(/\r\n?/g, '\n').trim().split('\n');
  const body = [];
  for (const [index, line] of lines.entries()) {
    if (index === 0 && line.trim() === `GetRich ${version}`) continue;
    const source = /^Client source:\s*(\S+)\s*$/i.exec(line);
    const license = /^Licenses:\s*(\S+)\s*$/i.exec(line);
    if (source) {
      result.sourceUrl ??= safeHttpsUrl(source[1]);
      continue;
    }
    if (license) {
      result.licenseUrl ??= safeHttpsUrl(license[1]);
      continue;
    }
    body.push(line);
  }
  result.body = body.join('\n').trim();
  return result;
}

export type ReleaseNoteBlock =
  { kind: 'heading' | 'paragraph'; text: string } | { kind: 'list'; items: string[] };

/** Support the project's actual CHANGELOG heading/bullet convention only.
 * Raw markup and all other content remain plain text. */
export function releaseNoteBlocks(body: string): ReleaseNoteBlock[] {
  const blocks: ReleaseNoteBlock[] = [];
  let paragraph: string[] = [];
  let list: string[] = [];
  const flush = () => {
    if (paragraph.length) blocks.push({ kind: 'paragraph', text: paragraph.join('\n') });
    if (list.length) blocks.push({ kind: 'list', items: list });
    paragraph = [];
    list = [];
  };
  for (const line of body.split('\n')) {
    const heading = /^#{1,6}\s+(.+)$/.exec(line.trim());
    const bullet = /^[-*+]\s+(.+)$/.exec(line.trim());
    if (!line.trim()) {
      flush();
    } else if (heading) {
      flush();
      blocks.push({ kind: 'heading', text: heading[1] });
    } else if (bullet) {
      if (paragraph.length) flush();
      list.push(bullet[1]);
    } else {
      if (list.length) flush();
      paragraph.push(line);
    }
  }
  flush();
  return blocks;
}
