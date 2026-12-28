import { dayAt, monthAt } from '../../lib/local-date.ts';
import { printOrderThread } from './print-order-thread.ts';
import { defaultMailAccount } from './mail-accounts.ts';

export const demoMailSignature = (address: string): string =>
  `Best regards,<br><strong>Hua Yin Studio</strong><br><a href="mailto:${address}">${address}</a>`;

type DatePeriod = 'today' | 'yesterday' | 'week' | 'month' | 'previous' | 'older';
type ThreadTuple = [DatePeriod, string, string, string, string, string, boolean, (string | null)?, string?];

export interface MailSeedMessage {
  id: string;
  from: string;
  fromEmail: string;
  to: string;
  toName: string;
  name: string;
  body: string;
  translationZh?: string;
  tag?: string;
  accountId: string;
  threadId?: string;
  cc?: string;
  bcc?: string;
  unread: boolean;
  important?: boolean;
  folder: string;
  date: string;
  time?: string;
  clock: string;
  direction: string;
  star: boolean;
  files: string[];
  labels?: string[];
  tracking?: 'opened' | 'pending' | null;
  trackingOpenedAt?: string | null;
  [key: string]: unknown;
}

const fixtureClocks = ['15:20', '11:35', '10:08', '09:42', '08:26', '16:07'];
const fixtureAccount = defaultMailAccount.id;
const weddingThread = 'olive-oak-wedding-proof';
const studioAddress = defaultMailAccount.email;
const knownSenders: Record<string, string> = {
  'Maya Chen': 'maya@mayachen.example',
  'Olive & Oak Events': 'events@oliveandoak.example',
};
const outgoingRecipients: Record<string, [string, string]> = {
  'YX-003': ['Claire Morgan', 'claire@northline.example'],
  'YX-004': ['Cedar House Weddings', 'hello@cedar-house-weddings.example'],
};

function fixtureSenderAddress(name: string): string {
  const slug = name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-|-$/g, '');
  return knownSenders[name] ?? `hello@${slug}.example`;
}
const workflowExamples: Record<string, string[]> = {
  'YX-002': ['待回复'],
  'YX-003': ['跟进'],
};
const weddingHistory = [
  {
    id: 'MAIL-THREAD-OLIVE-01',
    daysAgo: 6,
    clock: '09:18',
    from: 'Olive & Oak Events',
    fromEmail: 'events@oliveandoak.example',
    to: studioAddress,
    toName: '我',
    name: 'Ivory wedding invitations: first brief',
    body: 'Could you make 120 invitations on ivory cotton stock? Plain edges, please. We have attached the first version of the artwork for a proof.',
    translationZh:
      '你们能用象牙色棉纸做 120 张请柬吗？请保留素边。我们已附上第一版设计稿，请用它来打样。',
    folder: '已归档',
    direction: 'incoming',
    files: ['Olive-and-Oak-original-artwork.pdf'],
  },
  {
    id: 'MAIL-THREAD-OLIVE-02',
    daysAgo: 4,
    clock: '14:40',
    from: 'Hua Yin Studio',
    fromEmail: studioAddress,
    to: 'events@oliveandoak.example',
    toName: 'Olive & Oak Events',
    name: 'First ivory invitation proof',
    body: 'Here is the first proof on ivory stock. Please check the venue, date and spacing before we prepare the print run.',
    translationZh: '这是象牙色纸的第一版校样。正式印刷前，请确认场地、日期和版面间距。',
    folder: '已发送',
    direction: 'outgoing',
    tracking: 'opened' as const,
    trackingOpenedAt: new Date(Date.now() - 2 * 60 * 60 * 1000).toISOString(),
    files: ['Olive-and-Oak-first-proof.pdf'],
  },
  {
    id: 'MAIL-THREAD-OLIVE-03',
    daysAgo: 2,
    clock: '11:05',
    from: 'Hua Yin Studio',
    fromEmail: studioAddress,
    to: 'events@oliveandoak.example',
    toName: 'Olive & Oak Events',
    name: 'Re: first ivory invitation proof',
    body: 'We can update the venue and date without changing the paper or edges. Please send the final artwork when ready.',
    translationZh: '我们可以更新场地和日期，纸张和边缘处理不用改。最终设计稿准备好后请发给我们。',
    folder: '已发送',
    direction: 'outgoing',
    tracking: 'pending' as const,
    files: [],
  },
];
const threads: ThreadTuple[] = [
  [
    'today',
    'Maya Chen',
    'Quote for square cotton business cards',
    'Hi! Could you quote 250 square business cards on cotton stock? Please price plain edges and gold foil edges separately.',
    '你好！请问 250 张方形棉纸名片多少钱？麻烦分别报一下素边和烫金边的价格。',
    'Quote',
    true,
    null,
  ],
  [
    'today',
    'Olive & Oak Events',
    'Updated wedding invitation artwork',
    'We changed the venue name and the date. Please use the attached version. The ivory paper and plain edges are unchanged.',
    '我们修改了场地名称和日期，请使用附件里的版本。象牙色纸和素边不变。',
    'Artwork',
    false,
    'Olive-and-Oak_Invitation-Proof.pdf',
  ],
  [
    'yesterday',
    'Hua Yin Studio',
    'Northline business cards: second proof',
    'Here is the second proof. Please confirm the spacing on the front and the phone number on the back before we print.',
    '这是第二版校样。印刷前请确认正面的间距和背面的电话号码。',
    'Proof',
    false,
    'Northline_Card-Proof-v2.pdf',
    '已发送',
  ],
  [
    'yesterday',
    'Hua Yin Studio',
    'Forest-green envelopes: sample lead time',
    'I’m checking when the green paper arrives. Once the stock is confirmed, I’ll share the sample and production timeline.',
    '我在确认绿色纸张的到货时间。库存确认后，我会告诉你打样和生产的时间安排。',
    'Samples',
    false,
    null,
    '草稿',
  ],
  [
    'yesterday',
    'Leah Morgan',
    'Cotton card proof: new phone number',
    'Please use the phone number in this second proof. No changes to the front logo, foil finish or paper stock.',
    '请使用第二版校样中的电话号码。正面标志、烫箔效果和纸张都不变。',
    'Proof',
    true,
    'Leah-Morgan_Card-Proof-v2.pdf',
  ],
  [
    'yesterday',
    'Cedar House Weddings',
    'Can we add 30 invitation sets?',
    'We’ve just confirmed our guest count. Could we add 30 matching sets and keep the original dispatch date?',
    '我们刚确认来宾人数。可以加做 30 套相同的请柬，并保持原定发货日期吗？',
    'Order change',
    true,
  ],
  [
    'week',
    'Rowan Field Photography',
    'Matte copper foil approved',
    'The forest-green stock looks right. Please use matte copper on the front and keep the silver foil on the reverse.',
    '墨绿色纸张没问题。请正面用哑光铜箔，背面保留银箔。',
    'Proof',
    false,
    'Rowan-Field_Card-Artwork.pdf',
  ],
  [
    'week',
    'Harbor Florals',
    'Quote request: 500 square hang tags',
    'We need 500 square tags, 60 × 60 mm, with letterpress on one side and a blank back. Could you share a quote?',
    '我们需要 500 张 60 × 60 毫米的方形吊牌，单面活版印刷，背面留白。请报个价。',
    'Quote',
    true,
  ],
  [
    'week',
    'North Pier Books',
    'Reorder: A5 and A6 handmade paper',
    'The natural-white paper worked well for our photos. Could we order another 50 packs in each size?',
    '自然白纸很适合我们的照片。A5 和 A6 可以各再订 50 包吗？',
    'Stock',
    false,
  ],
  [
    'week',
    'Paper Lane Studio',
    'Outlined artwork and spot color reference',
    'The attached file has all text outlined. Could you double-check the clear space around the QR code?',
    '附件里的文字都已转曲。能再确认一下二维码周围的留白吗？',
    'Artwork',
    true,
    'Paper-Lane_Outlined-Artwork.pdf',
  ],
  [
    'week',
    'Juniper Coffee',
    'Two colorways for the loyalty cards',
    'We need 125 per colorway. If the background looks different on press, please send a daylight photo first.',
    '每个配色需要 125 张。如果实际印出的背景色有差异，请先拍一张自然光下的照片给我。',
    'Proof',
    false,
  ],
  [
    'week',
    'Northline Studio',
    'Second proof approved for production',
    'All names, phone numbers and QR codes have been checked. Please go ahead and print the second proof.',
    '姓名、电话号码和二维码都核对过了。请按第二版校样印刷。',
    'Production',
    false,
    'Northline_Approved-Proof.pdf',
  ],
  [
    'week',
    'Anika Bell',
    'New delivery address for the reprint',
    'Please hold the shipment until we confirm the new delivery address. I’ll send the unit number this afternoon.',
    '请先别发货，等我们确认新地址。我今天下午会把单元号发给你。',
    'Shipping',
    true,
  ],
  [
    'month',
    'Olive & Oak Events',
    'Can the place cards ship with the invitations?',
    'If the place cards are ready by Thursday, could you ship everything together so we only have one parcel to receive?',
    '如果席位卡能在周四前做好，可以和请柬一起发货吗？这样我们只需要收一个包裹。',
    'Shipping',
    false,
  ],
  [
    'month',
    'Weststone Creative',
    'Blind emboss samples received',
    'The paper feels great. Could you move the embossed border slightly inward on the next proof?',
    '纸张手感很好。下一版校样能把盲压浮雕边框稍微往里移一点吗？',
    'Samples',
    false,
  ],
  [
    'month',
    'Page One Press',
    'Sleeve artwork and trim line',
    'Bleed and spot colors are on separate layers. Please leave the trim guide visible on the PDF proof.',
    '出血和专色在不同图层。请在 PDF 校样里保留裁切参考线。',
    'Artwork',
    true,
    'Page-One_Sleeve-Proof.pdf',
  ],
  [
    'previous',
    'Mila Rose',
    'Has the tracking updated?',
    'We haven’t seen a new tracking scan since the parcel left the hub. Do you have an estimated delivery date?',
    '包裹离开转运中心后，物流就没有新的扫描记录了。能查一下预计送达日期吗？',
    'Shipping',
    false,
  ],
  [
    'previous',
    'Alder Studio',
    'Keep the paper spec for the next run',
    'Please keep the 600 gsm ivory stock with plain edges on file for the next reorder.',
    '请保存 600 克象牙色纸、素边的规格，方便下次加印。',
    'Stock',
    false,
  ],
  [
    'previous',
    'Linden Gallery',
    'Final invitation artwork for our records',
    'The exhibition has closed. Please keep a copy of the final artwork for a future rerun.',
    '展览已经结束。请留一份最终设计稿，以后可能还会加印。',
    'Archive',
    false,
    'Linden-Gallery_Final-Artwork.pdf',
    '已归档',
  ],
  [
    'older',
    'Coastline Photography',
    'Sample pack arrived, thank you',
    'The white stocks feel quite different in person. We’ll order after we settle on a size.',
    '实物里这几种白纸的手感差别挺大。我们选定尺寸后再下单。',
    'Samples',
    false,
  ],
  [
    'older',
    'Iris North',
    'Confirming the trial postcard specs',
    'Let’s start with 50 cards printed on one side. We’ll discuss the full run after seeing the first batch.',
    '先试做 50 张单面印刷的卡片。看到这批实物后，我们再谈正式订单。',
    'Quote',
    false,
  ],
  [
    'older',
    'Harvest Studio',
    'Go ahead with the original artwork',
    'No design changes are needed. Please ship as soon as the batch is ready and send the tracking number when you have it.',
    '设计不用修改。请在这批货做好后尽快发出，有运单号了也请发给我。',
    'Shipping',
    false,
  ],
];
const printStudio = { name: 'ChnPrint Studio', email: 'chnprint@studio.example' };
const printStudioMessages: Array<[string, number, string, boolean, string, string]> = [
  ['paper', 1, '16:32', false, '纸张', '想给这批画册换一种更厚实的封面纸，有推荐吗？'],
  ['paper', 0, '09:12', true, 'Re: 纸张', '封面推荐哑粉纸，250g 和 300g 都有现货。需要我们先寄纸样吗？'],
  ['paper', 0, '10:24', false, 'Re: 纸张', '250g 和 300g 的哑粉纸可以各寄一份吗？麻烦把两种纸的报价也发我一下。'],
  ['proof', 5, '11:49', false, '画册打样', '这是更新后的画册文件，想先做一本样册。'],
  ['proof', 3, '13:05', true, 'Re: 画册打样', '收到。内页颜色按上次确认的色样来，封面纸定下来后两天可以出样。'],
  ['binding', 9, '15:00', false, '装订方式确认', '内页 32 页，建议用骑马钉还是胶装？'],
  ['binding', 8, '10:30', true, 'Re: 装订方式确认', '这批页数少，推荐骑马钉，可以完全摊开。'],
  ['binding', 7, '11:18', false, 'Re: 装订方式确认', '好，就按骑马钉打样。'],
];

function printStudioThreads(now: Date): MailSeedMessage[] {
  return printStudioMessages.map(([topic, days, clock, outgoing, name, body]) => ({
    id: `MAIL-CHNPRINT-${topic}-${days}-${clock.replace(':', '')}`,
    accountId: fixtureAccount,
    threadId: `chnprint-${topic}`,
    from: outgoing ? defaultMailAccount.name : printStudio.name,
    fromEmail: outgoing ? studioAddress : printStudio.email,
    to: outgoing ? printStudio.email : studioAddress,
    toName: outgoing ? printStudio.name : '我',
    name,
    body,
    folder: outgoing ? '已发送' : days === 0 ? '收件箱' : '已归档',
    direction: outgoing ? 'outgoing' : 'incoming',
    date: dayAt(now, days),
    clock,
    star: false,
    unread: !outgoing && days === 0,
    files: [],
  }));
}

export function mailSeed(now: Date = new Date()): MailSeedMessage[] {
  const today = dayAt(now, 0);
  const elapsed = Number(today.slice(-2));
  const dates: Record<DatePeriod, string> = {
    today,
    yesterday: dayAt(now, 1),
    week: dayAt(now, 3),
    month: elapsed >= 8 ? monthAt(now, 0, Math.max(1, elapsed - 8)) : monthAt(now, 1, 4),
    previous: monthAt(now, 1, 12),
    older: monthAt(now, 2, 20),
  };
  const base = threads.map(
    ([period, from, name, body, translationZh, tag, unread, file, folder = '收件箱'], i) => {
      const id = i < 4 ? 'YX-00' + (i + 1) : 'MAIL-DEMO-' + (i - 4);
      const outgoing = folder === '已发送' || folder === '草稿';
      const [toName, to] = outgoingRecipients[id] ?? ['我', studioAddress];
      return {
        id,
        from,
        fromEmail: outgoing ? studioAddress : fixtureSenderAddress(from),
        to,
        toName,
        name,
        body,
        translationZh,
        tag,
        accountId: fixtureAccount,
        threadId: i === 1 ? weddingThread : undefined,
        cc: i === 1 ? 'proofs@oliveandoak.example' : undefined,
        unread,
        important: i === 0 || i === 3,
        folder,
        date: dates[period],
        clock: fixtureClocks[i % fixtureClocks.length],
        direction: outgoing ? 'outgoing' : 'incoming',
        star: i === 1 || i === 4 || i === 10,
        files: file ? [file] : [],
      };
    },
  );
  return [
    ...base.map((message) =>
      workflowExamples[message.id] ? { ...message, labels: workflowExamples[message.id] } : message,
    ),
    ...printOrderThread(now, fixtureAccount),
    ...printStudioThreads(now),
    ...weddingHistory.map(({ daysAgo, ...message }) => ({
      ...message,
      accountId: fixtureAccount,
      threadId: weddingThread,
      date: dayAt(now, daysAgo),
      tag: 'Artwork',
      unread: false,
      star: false,
    })),
  ];
}

export const demoMailStorageKey = 'fcj-mail';

export function readDemoMail(): MailSeedMessage[] {
  const seed = mailSeed();
  try {
    const raw = localStorage.getItem(demoMailStorageKey);
    const cached: unknown = raw ? JSON.parse(raw) : null;
    if (Array.isArray(cached)) {
      const cachedItems = cached as MailSeedMessage[];
      const byId = new Map(cachedItems.map((x) => [x.id, x]));
      const ids = new Set(seed.map((x) => x.id));
      return [
        ...cachedItems.filter((x) => !ids.has(x.id)),
        ...seed.map((x) => {
          const old = byId.get(x.id);
          if (!old) return x;
          const editedDraft = x.folder === '草稿' && old.time === '刚刚';
          return {
            ...x,
            folder: old.folder ?? x.folder,
            unread: old.unread ?? x.unread,
            star: old.star ?? x.star,
            labels: old.labels ?? x.labels,
            previousFolder: old.previousFolder,
            muted: old.muted,
            snoozeUntil: old.snoozeUntil,
            taskAdded: old.taskAdded,
            ...(editedDraft
              ? {
                  to: old.to,
                  cc: old.cc,
                  bcc: old.bcc,
                  kind: old.kind,
                  signature: old.signature,
                  recipientNames: old.recipientNames,
                  localAttachments: old.localAttachments,
                  scheduleAt: old.scheduleAt,
                  localDelivery: old.localDelivery,
                  fromEmail: old.fromEmail,
                  fromName: old.fromName,
                  accountId: old.accountId,
                  senderAccountId: old.senderAccountId,
                  threadId: old.threadId,
                  name: old.name,
                  body: old.body,
                  editorState: old.editorState,
                  quotedText: old.quotedText,
                  date: old.date,
                  time: old.time,
                  clock: old.clock,
                  files: old.files,
                }
              : {}),
          };
        }),
      ];
    }
  } catch {}
  return seed;
}
