import { dayAt } from '../../lib/local-date.ts';

const customer = { name: 'Claire Morgan', email: 'claire@northline.example' };
const studio = { name: 'Hua Yin Studio', email: 'studio@huayin.example' };
const subject = 'Cotton business cards: quote, proof and shipping';
type ExchangeTuple = [number, string, boolean, string, string, string[]?];
const exchange: ExchangeTuple[] = [
  [
    9,
    '09:14',
    false,
    'Hi! Could you quote 250 square business cards on ivory cotton stock? I’d like gold foil for the logo and plain edges. I’ve attached the artwork.',
    '你好！请问 250 张象牙色棉纸方形名片多少钱？标志想做金箔，边缘保持素边。设计稿已附上。',
    ['Northline_Business-Card_Artwork.pdf'],
  ],
  [
    9,
    '15:42',
    true,
    'Hi Claire, 250 cards in 600 gsm ivory cotton with gold foil on the front and plain edges are US$175. We’ll send a PDF proof before printing.',
    '你好，Claire！250 张 600 克象牙色棉纸名片，正面烫金、素边，报价 175 美元。印刷前我们会发 PDF 校样。',
    ['Northline_Quote.pdf'],
  ],
  [
    8,
    '10:06',
    false,
    'That works for me. The phone number on the back should end in 4180, not 4810. Please keep the rest of the artwork as supplied.',
    '这个价格可以。背面电话号码的尾号应该是 4180，不是 4810。其余内容请按原稿保留。',
  ],
  [
    7,
    '14:35',
    true,
    'Here’s the first proof with the new phone number. Please check the spelling and the QR code. The gold overlay marks the foil area.',
    '这是更新了电话号码的第一版校样。请检查拼写和二维码，图中的金色叠层标出了烫箔区域。',
    ['Northline_Proof_v1.pdf'],
  ],
  [
    6,
    '08:51',
    false,
    'The phone number is right and the QR code scans. Could you move the logo slightly higher? The vertical spacing feels a little tight.',
    '电话号码正确，二维码也能扫。能把标志稍微往上移一点吗？现在上下间距有点紧。',
  ],
  [
    6,
    '16:24',
    true,
    'I moved the logo up and left a little more room around the QR code. Here’s the revised proof. We’ll use this version once you approve it.',
    '我把标志上移了，也给二维码周围多留了一些空间。这是修改后的校样，你确认后我们就按这版制作。',
    ['Northline_Proof_v2.pdf'],
  ],
  [
    5,
    '11:12',
    false,
    'Approved. Please go ahead with v2. Could you send the tracking number when the cards ship?',
    '已确认，请按第二版制作。名片发货后能把运单号发给我吗？',
  ],
  [
    2,
    '17:06',
    true,
    'Your cards shipped today. The carrier link will update after the first scan. I’ve attached a photo of the finished cards so you can see the foil before the parcel arrives.',
    '你的名片今天发出了，承运商首次扫描后，物流链接就会更新。我也附了一张成品照，包裹送到前你可以先看烫箔效果。',
    ['Northline_Finished-Cards.jpg'],
  ],
  [
    0,
    '04:07',
    false,
    'Thanks! I got the tracking email and the foil looks great in the photo. I’ll let you know when the cards arrive.',
    '谢谢！我收到物流邮件了，照片上的烫箔效果很好。名片收到后我会告诉你。',
  ],
];

export function printOrderThread(now: Date, accountId: string) {
  return exchange.map(([daysAgo, clock, outgoing, body, translationZh, files = []], index) => {
    const sender = outgoing ? studio : customer;
    const receiver = outgoing ? customer : studio;
    const latest = index === exchange.length - 1;
    const quotedText =
      index > 0 ? `${receiver.name} wrote:\n\n${exchange[index - 1][3]}` : undefined;
    return {
      id: `MAIL-THREAD-PRINT-${index + 1}`,
      accountId,
      threadId: 'northline-cotton-cards-demo',
      from: sender.name,
      fromEmail: sender.email,
      to: receiver.email,
      toName: outgoing ? receiver.name : '我',
      name: subject,
      body,
      translationZh,
      quotedText,
      files,
      clock,
      date: dayAt(now, daysAgo),
      direction: outgoing ? 'outgoing' : 'incoming',
      folder: outgoing ? '已发送' : latest ? '收件箱' : '已归档',
      tag: 'Proof',
      unread: latest,
      star: false,
    };
  });
}
