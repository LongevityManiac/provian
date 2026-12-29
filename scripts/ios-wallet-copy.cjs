'use strict';

// Build-time only. Keep shared translations and their generated sources intact for other
// clients. Replace just the affected phrases so later edits to surrounding text (especially
// recovery, settlement and fees) carry through. Fail the build if a phrase has moved.
const edits = {
  en: {
    onboarding: ['Send, receive, and swap', 'Send and receive'],
    fees: ['Every swap,', 'Posting and messaging'],
    chains: [', and swap between Solana and the EVM chains', ''],
    tagline: 'Send, receive, and buy',
    activity: [', swaps, and receives', ' and receives'],
  },
  es: {
    onboarding: ['Envía, recibe e intercambia', 'Envía y recibe'],
    fees: ['Cada intercambio,', 'Publicar y enviar'],
    chains: [', e intercambia entre Solana y las cadenas EVM', ''],
    tagline: 'Envía, recibe y compra',
    activity: [', swaps y recepciones', ' y recepciones'],
  },
  fr: {
    onboarding: ['Envoyez, recevez et échangez', 'Envoyez et recevez'],
    fees: ['Chaque échange,', 'Publier et envoyer'],
    chains: [', et échangez entre Solana et les chaînes EVM', ''],
    tagline: 'Envoyez, recevez et achetez',
    activity: [', échanges et réceptions', ' et réceptions'],
  },
  hi: {
    onboarding: ['भेजें, पाएँ और स्वैप करें', 'भेजें और पाएँ'],
    fees: ['हर स्वैप पर,', 'Commons में पोस्ट'],
    chains: [', और Solana तथा EVM चेन के बीच स्वैप करें', ''],
    tagline: 'भेजें, पाएँ और खरीदें',
    activity: [', स्वैप और उन लोगों', ' और उन लोगों'],
  },
  id: {
    onboarding: ['Kirim, terima, dan tukar', 'Kirim dan terima'],
    fees: ['Setiap swap,', 'Posting dan kirim'],
    chains: [', serta tukar antara Solana dan jaringan EVM', ''],
    tagline: 'Kirim, terima, dan beli',
    activity: [', swap, dan penerimaan', ' dan penerimaan'],
  },
  ja: {
    onboarding: ['送金、受け取り、スワップ', '送金と受け取り'],
    fees: ['スワップには、', 'コモンズでの投稿'],
    chains: ['保有・送信でき、Solana と EVM チェーンの間でスワップできます', '保有・送信できます'],
    tagline: '送金、受け取り、購入',
    activity: ['送金、スワップ、そして', '送金と'],
  },
  ko: {
    onboarding: ['보내고, 받고, 스왑하세요', '보내고 받으세요'],
    fees: ['모든 스왑', '커먼즈에서 게시'],
    chains: ['보유·전송하고, Solana와 EVM 체인 간에 스왑할 수 있습니다', '보유·전송할 수 있습니다'],
    tagline: '보내기, 받기, 구매',
    activity: ['전송, 스왑, 그리고', '전송과'],
  },
  pt: {
    onboarding: ['Envie, receba e troque', 'Envie e receba'],
    fees: ['Todo swap,', 'Postar e enviar'],
    chains: [', e troque entre a Solana e as redes EVM', ''],
    tagline: 'Envie, receba e compre',
    activity: [', swaps e recebimentos', ' e recebimentos'],
  },
  sw: {
    onboarding: ['Tuma, pokea, na badilisha', 'Tuma na upokee'],
    fees: ['Kila ubadilishaji,', 'Kuchapisha na'],
    chains: [', na ubadilishe kati ya Solana na minyororo ya EVM', ''],
    tagline: 'Tuma, pokea na ununue',
    activity: [', swaps, na kupokea', ' na kupokea'],
  },
  tl: {
    onboarding: ['Magpadala, tumanggap, at mag-swap', 'Magpadala at tumanggap'],
    fees: ['Bawat swap,', 'Kailangan ng 15 PVT'],
    chains: [', at magpalit sa pagitan ng Solana at ng mga EVM chain', ''],
    tagline: 'Magpadala, tumanggap, at bumili',
    activity: [', swap, at pagtanggap', ' at pagtanggap'],
  },
  vi: {
    onboarding: ['Gửi, nhận và hoán đổi', 'Gửi và nhận'],
    fees: ['Mỗi lần hoán đổi,', 'Đăng bài và nhắn'],
    chains: [', và hoán đổi giữa Solana và các chuỗi EVM', ''],
    tagline: 'Gửi, nhận và mua',
    activity: [', hoán đổi và nhận', ' và nhận'],
  },
  zh: {
    onboarding: ['发送、接收和兑换', '发送和接收'],
    fees: ['每次兑换，', '在 Commons 发布'],
    chains: ['，并在 Solana 与 EVM 链之间兑换', ''],
    tagline: '转账、收款与购买',
    activity: ['转账、兑换，以及', '转账以及'],
  },
};

function replaceOnce(source, [before, after], filename) {
  if (source.split(before).length !== 2) throw new Error('Review iOS wallet copy in ' + filename);
  return source.replace(before, after);
}

// Remove only messages produced by the excluded exchange engines.
const engineErrors = [
  'm7ff710d09344', 'md7b3a11b06d5', 'm6e95e664d647',
  'm462b9dcfb0a5', 'm3caa1f1ea19c', 'm74bc267fab40', 'm48ae0ee50b71',
  'mf5e0e5f1721c', 'mb43dec7c02c0', 'm5c81e09f90bd', 'me05f26a7ca26',
  'md25c5a6de2ce', 'm5aca65eb8d05', 'mb4dfaf386a19',
];

function transformIOSCopy(filename, source) {
  if (filename === 'src/i18n/locales/enOnboardingNarrative.ts') {
    // English applies this override after loading its locale.
    return replaceOnce(source, edits.en.onboarding, filename);
  }
  if (filename === 'src/screens/Settings/helpFaq.generated.ts') {
    const item = /\{\s*"questionKey":\s*"help\.faq\.howSwap",\s*"answerKey":\s*"help\.faq\.howSwapA"\s*\},/;
    const updated = source.replace(item, '');
    if (updated === source || updated.includes('help.faq.howSwap')) throw new Error('Review iOS FAQ structure');
    return updated;
  }
  if (filename === 'src/core/earn/EarningSurfaceRegistry.ts') {
    // Only the phone's examples. Preserve matching of existing records and the evidence
    // types of outside wallets, where transfers are observed independently on-chain.
    const example = /(id: 'wallet_activity',\s*group: 'phone',\s*icon: 'wallet-outline',\s*peTypes: \[\s*\{ actionType: 'send' \},)\s*\{ actionType: 'swap' \},/;
    const updated = source.replace(example, '$1');
    if (updated === source) throw new Error('Review iOS wallet earning examples');
    return updated;
  }
  const match = /^src\/i18n\/(locales|narrative)\/([^/]+)\.json$/.exec(filename);
  if (!match) return source;
  const edit = edits[match[2]];
  if (!edit) throw new Error('Missing iOS translations for ' + filename);
  const copy = JSON.parse(source);
  if (match[1] === 'narrative') {
    const key = 'onboarding.unified.walletFeaturesSubtext';
    copy[key] = replaceOnce(copy[key], edit.onboarding, filename);
    return JSON.stringify(copy);
  }
  const { unified } = copy.onboarding;
  unified.walletFeaturesSubtext = replaceOnce(unified.walletFeaturesSubtext, edit.onboarding, filename);
  const { faq } = copy.help;
  delete faq.howSwap;
  delete faq.howSwapA;
  faq.supportedChainsA = replaceOnce(faq.supportedChainsA, edit.chains, filename);
  const [start, end] = edit.fees;
  const from = faq.isProvianFreeA.indexOf(start);
  const to = faq.isProvianFreeA.indexOf(end);
  if (from < 0 || to <= from || !/0[.,]25\s*%/.test(faq.isProvianFreeA.slice(from, to))) {
    throw new Error('Review iOS fee disclosure in ' + filename);
  }
  faq.isProvianFreeA = faq.isProvianFreeA.slice(0, from) + faq.isProvianFreeA.slice(to);
  const wallet = copy.earn.surfaces.wallet_activity;
  wallet.tagline = edit.tagline;
  wallet.description = replaceOnce(wallet.description, edit.activity, filename);
  delete copy.dashboard.swap;
  delete copy.peArchive.swapForUsdc;
  delete copy.swap;
  for (const key of engineErrors) delete copy.uiErrors[key];
  return JSON.stringify(copy);
}

module.exports = { transformIOSCopy };
