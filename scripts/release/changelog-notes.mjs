import assert from 'node:assert/strict';

// The multiline `$` regex anchor matches the end of every line, not just the
// end of the file. Parse version headings explicitly to retain every paragraph.
export function extractChangelogNotes(changelogText, targetVersion) {
  const lines = changelogText.replace(/\r\n?/g, '\n').split('\n');
  const heading = /^## \[([^\]]+)\](?:\s|$)/;
  const start = lines.findIndex((line) => heading.exec(line)?.[1] === targetVersion);
  if (start < 0) return '';
  const next = lines.findIndex((line, index) => index > start && heading.test(line));
  return lines.slice(start + 1, next < 0 ? undefined : next).join('\n').trim();
}

export function requireChangelogNotes(changelogText, version) {
  const notes = extractChangelogNotes(changelogText, version);
  assert.ok(notes, `Missing release notes for exact version ${version} in CHANGELOG.md`);
  return notes;
}

export function releaseChangesFromArtifact(artifactText) {
  const lines = artifactText.replace(/\r\n?/g, '\n').split('\n');
  const notice = lines.findIndex(line => line.trim() === '## Client source and license notices');
  const changes = lines.slice(0, notice < 0 ? undefined : notice).join('\n').trim();
  assert.ok(changes, 'RELEASE_NOTES.md contains no actual version changes');
  return changes;
}
