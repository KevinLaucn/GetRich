import { foregroundMail } from '../../../../../contracts/http/routes.mjs';
import { randomUUID } from 'node:crypto';

const receiptWait = 2000;
const pingInterval = 15_000;

// The push dispatcher owns routing. A live authenticated foreground page gets
// first refusal; a stale connection or missing receipt falls back to Web Push.
export function createMailForeground({ wait = receiptWait } = {}) {
  const streams = new Map();
  const pending = new Map();

  function close(device) {
    streams.get(device)?.close();
  }

  return {
    connect(device, session, res, isAuthorized) {
      close(device);
      const receipts = new Set();
      let ping;
      const stream = {
        session,
        res,
        receipts,
        close() {
          if (streams.get(device) !== stream) return;
          streams.delete(device);
          clearInterval(ping);
          for (const id of receipts) pending.get(id)?.finish(false);
          if (!res.writableEnded) res.end();
        },
        valid: isAuthorized,
      };
      streams.set(device, stream);
      res.writeHead(200, {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-store, no-transform',
        'X-Accel-Buffering': 'no',
        'X-Content-Type-Options': 'nosniff',
      });
      res.on('close', stream.close);
      res.write(': ready\n\n');
      ping = setInterval(() => {
        if (isAuthorized()) res.write(': ping\n\n');
        else stream.close();
      }, pingInterval);
      ping.unref();
    },
    close,
    offer(device, content) {
      const stream = streams.get(device);
      if (!stream || !stream.valid()) {
        stream?.close();
        return Promise.resolve(false);
      }
      if (stream.res.writableNeedDrain || stream.receipts.size >= 8) return Promise.resolve(false);
      const receipt = randomUUID();
      const event = foregroundMail.safeParse({ ...content, receipt });
      if (!event.success) {
        console.error('Invalid mail foreground event contract');
        return Promise.resolve(false);
      }
      return new Promise((resolve) => {
        const timeout = setTimeout(() => finish(false), wait);
        const finish = (shown) => {
          clearTimeout(timeout);
          pending.delete(receipt);
          stream.receipts.delete(receipt);
          resolve(shown);
        };
        pending.set(receipt, { device, stream, finish });
        stream.receipts.add(receipt);
        try {
          stream.res.write(`event: mail\ndata: ${JSON.stringify(event.data)}\n\n`);
        } catch { finish(false); }
      });
    },
    acknowledge(device, session, receipt) {
      const item = pending.get(receipt);
      if (!item || item.device !== device || item.stream.session !== session || !item.stream.valid()) return false;
      item.finish(true);
      return true;
    },
  };
}
