/**
 * Developer support page config — the single place the owner fills in.
 *
 * Fill `handle` for a method to make it appear on /support. A method with an
 * empty handle never renders, so nothing can ship as a dead or invented handle.
 * For link methods (PayPal, Ko-fi) put the full https:// URL in `handle`.
 */

export type SupportMethodId = 'instapay' | 'vodafone_cash' | 'paypal' | 'kofi';

export interface SupportMethod {
  id: SupportMethodId;
  /** 'handle' shows a copyable address/number; 'link' opens a payment URL. */
  kind: 'handle' | 'link';
  labelEn: string;
  labelAr: string;
  /** EMPTY until the owner fills it in. Never guess or invent this value. */
  handle: string;
  handleLabelEn: string;
  handleLabelAr: string;
  noteEn: string;
  noteAr: string;
  /** Preset amounts shown as chips, in the method's own currency. */
  presets: number[];
  currencyEn: string;
  currencyAr: string;
}

export const SUPPORT_METHODS: SupportMethod[] = [
  {
    id: 'vodafone_cash',
    kind: 'handle',
    labelEn: 'Vodafone Cash',
    labelAr: 'فودافون كاش',
    // The owner published this number himself (relayed 2:29 AM Dec 29) and was
    // told it would be visible to anyone who opens the page.
    handle: '01032779297',
    handleLabelEn: 'Wallet number',
    handleLabelAr: 'رقم المحفظة',
    noteEn: 'Send from any Egyptian wallet. The number is the wallet itself.',
    noteAr: 'من أي محفظة مصرية. الرقم هو المحفظة نفسها.',
    presets: [50, 100, 250, 500],
    currencyEn: 'EGP',
    currencyAr: 'ج.م',
  },
  // To add another method later, copy one entry above and fill its `handle`
  // (a full https:// URL for link methods). An entry with an empty handle never
  // renders, so a half-filled method cannot go live by accident.
];

/** Only methods the owner has actually filled in are allowed to render. */
export function visibleSupportMethods(methods: SupportMethod[] = SUPPORT_METHODS): SupportMethod[] {
  return methods.filter((m) => typeof m.handle === 'string' && m.handle.trim().length > 0);
}

export const SUPPORT_PURPOSE = {
  en: 'Support keeps the studio online and the free models running: hosting, database, and the time spent shipping the next feature.',
  ar: 'الدعم بيخلّي الاستوديو شغال والموديلات المجانية متاحة: الاستضافة، قاعدة البيانات، والوقت اللي بيتصرف على الميزة الجاية.',
};

export const SUPPORT_AMOUNTS_NOTE = {
  en: 'Amounts are suggestions only. Any amount is welcome, and the transfer happens in your own banking app.',
  ar: 'المبالغ اقتراحات بس. أي مبلغ مرحّب بيه، والتحويل بيتم من تطبيق البنك بتاعك.',
};
