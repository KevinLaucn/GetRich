import assert from 'node:assert/strict';
import test from 'node:test';
import { unzipSync } from 'fflate';
import {
  formatMailAttachmentSize,
  makeMailAttachmentZip,
} from '../../app/frontend/src/features/mail/mail-attachment-download.ts';

test('all attachments are stored once using portable flat names and exact bytes', async () => {
  const names = ['../logo.png', '../Logo.PNG', 'CON.txt', '档案.pdf'];
  const files = names.map((filename, i) => ({ filename, id: String(i), byteSize: 2 }));
  const zip = await makeMailAttachmentZip(
    files,
    async (id) => new Blob([Uint8Array.of(0, Number(id))]),
    new AbortController().signal,
  );
  const data = unzipSync(new Uint8Array(await zip.arrayBuffer()));
  assert.deepEqual(Object.keys(data), ['_logo.png', '_Logo (2).PNG', '_CON.txt', '档案.pdf']);
  assert.deepEqual([...data['档案.pdf']], [0, 3]);
  assert.equal(formatMailAttachmentSize(1536), '1.5 KB');
  assert.equal(formatMailAttachmentSize(0), '0 B');
});

test('rejects limits before downloading and stops after a failure or cancellation', async () => {
  const controller = new AbortController();
  let requests = 0;
  const fail = async () => {
    requests++;
    throw new Error('offline');
  };
  const entry = { filename: 'doc.pdf', id: '1' };
  await assert.rejects(
    makeMailAttachmentZip([{ ...entry, byteSize: 65 * 1024 ** 2 }], fail, controller.signal),
    /请单独下载/,
  );
  assert.equal(requests, 0);
  await assert.rejects(makeMailAttachmentZip([entry, entry], fail, controller.signal), /offline/);
  controller.abort();
  await assert.rejects(makeMailAttachmentZip([entry], fail, controller.signal), {
    name: 'AbortError',
  });
  assert.equal(requests, 1);
});
