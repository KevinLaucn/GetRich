export type DemoChatAuthor = 'operator' | 'visitor';

type DemoChatHistoryTuple = [
  author: DemoChatAuthor,
  time: string,
  text: string,
  daysAgo?: number,
  mockReadByVisitor?: boolean,
];

export interface DemoChatHistoryMessage {
  id: string;
  author: DemoChatAuthor;
  time: string;
  text: string;
  daysAgo: number | undefined;
  mockReadByVisitor: boolean | undefined;
}

// The original inquiry is still the first message; this is preview history,
// separate from user replies persisted in localStorage.
const histories: Record<string, DemoChatHistoryTuple[]> = {
  'LT-001': [
    ['operator', '16:11', '可以。400 克白色手工纸适合活版，细小文字建议先用深色油墨试印。您想试名片还是邀请函？', 1, true],
    ['visitor', '16:13', '想试 90 × 54 mm 的名片，自然毛边。可以和暖象牙色一起寄吗？'],
    ['operator', '16:19', '可以，我放两种颜色各两张。方便的话把标志 PDF 发来，我先帮您看看细线够不够粗。', 1, true],
    ['visitor', '09:05', '谢谢，标志是线稿，我午后发您矢量 PDF。', 0],
    ['operator', '09:22', '好的。您也可以把想用的纸色和正反面做法一起标在图上。', 0, false],
  ],
  'LT-003': [
    ['operator', '14:31', '可以做。请问是 3 × 3 英寸，还是 90 × 90 mm？两种尺寸都可以保留自然毛边。'],
    ['visitor', '14:36', '3 × 3 英寸。背面是黑色活版，四边不烫金。'],
    ['operator', '14:43', '收到，按 250 张、正面哑光金箔、背面黑色活版报价。先发 PDF 校样给您确认。'],
    ['visitor', '15:02', '可以。正面标志想比原稿再小一点，我稍后标个尺寸。'],
  ],
  'LT-008': [
    ['operator', '10:31', '可以，两种纸样会分别标注克重，一起寄出。', undefined, true],
    ['visitor', '10:33', '谢谢，麻烦再放一张印有深色图片的样张，想对比反光。'],
  ],
  'LT-IG-03': [
    ['operator', '10:13', '没问题。我会在自然光下拍一组照片，和报价一起发给您。'],
    ['visitor', '10:15', '好，最好能看到深色底和白色文字交界的地方。'],
  ],
  'LT-WA-01': [
    ['operator', '09:44', '可以，运费和打样费也会单列。'],
  ],
  'LT-WX-03': [
    ['operator', '09:19', '收到，先核对内页文件，封面暂时不制版。'],
  ],
  'LT-IG-01': [
    ['operator', '13:24', '80 张可以做。要订空白桌卡自己写名字，还是发名单给我们分别印？'],
    ['visitor', '13:40', '逐张印名字，暖象牙色最好。婚礼是五月十六日。'],
    ['operator', '13:52', '明白。请先发三五个名字样例，我用长短不同的名字排一版让您看。'],
  ],
  'LT-FB-01': [
    ['operator', '10:32', '可以。请问数量、纸色，以及是否需要双面印刷？'],
    ['visitor', '10:45', '200 张，白色。背面只印网站，正面想用盲压标志。'],
    ['operator', '11:02', '收到。盲压效果取决于标志细节，您发个原始矢量稿，我先确认再报价。'],
  ],
  'LT-WX-01': [
    ['operator', '10:14', '好，目前还没有制版，我们先暂停旧稿。改好后帮我确认一下新日期。'],
    ['visitor', '10:23', '好的，只改仪式日期和 RSVP 截止日期，其余保持不变。'],
  ],
};

export function demoChatHistory(id: string): DemoChatHistoryMessage[] {
  return (histories[id] ?? []).map(([author, time, text, daysAgo, mockReadByVisitor], i) => ({
    id: 'demo-' + i, author, time, text, daysAgo, mockReadByVisitor,
  }));
}
