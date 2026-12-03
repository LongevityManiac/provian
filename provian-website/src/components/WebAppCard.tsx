'use client'
// The web app (app.provian.ai) beside the store buttons, the "Add your phone" link beside the
// App Store card, and, in the App Store card while the iPhone app is in review, the way to use
// Provian on an iPhone today: one tap into the web app on an iPhone or iPad, a QR code that opens it
// on a computer. The site is English; these lines follow the visitor's browser language in the
// app's twelve languages, because they lead into the app, which speaks all twelve.
import { useEffect, useState } from 'react'
import { ArrowUpRight } from 'lucide-react'
import QRCode from 'qrcode'
import { WEB_APP_URL } from '@/lib/webAppLinks'

export { WEB_APP_URL }
export const ADD_PHONE_URL = 'https://app.provian.ai/add-phone'

type Copy = {
  title: string
  body: string
  open: string
  addPhoneLead: string
  addPhone: string
  iphoneNow: string
  ipadNow: string
  iosNote: string
  qrLead: string
  qrBody: string
  qrAlt: string
}

export const WEB_APP_COPY: Record<string, Copy> = {
  en: {
    title: 'In your browser',
    body: 'Use Provian in any browser, on your phone or your computer: the same wallet and account as the phone app, unlocked with a passkey and your PIN.',
    open: 'Open in your browser',
    addPhoneLead: 'Already using Provian in your browser?',
    addPhone: 'Add your phone',
    iphoneNow: 'Use Provian on your iPhone now',
    ipadNow: 'Use Provian on your iPad now',
    iosNote: 'It opens in Safari. Add it to your Home Screen before you make your wallet, so the wallet stays on this device.',
    qrLead: 'Use Provian on your iPhone now',
    qrBody: 'Scan this code with your iPhone\'s camera to open Provian in Safari.',
    qrAlt: 'QR code that opens app.provian.ai',
  },
  es: {
    title: 'En tu navegador',
    body: 'Usa Provian en cualquier navegador, en tu teléfono o tu computadora: la misma billetera y la misma cuenta que en la app del teléfono, desbloqueadas con una llave de acceso y tu PIN.',
    open: 'Abrir en tu navegador',
    addPhoneLead: '¿Ya usas Provian en tu navegador?',
    addPhone: 'Agregar tu teléfono',
    iphoneNow: 'Usa Provian en tu iPhone ahora',
    ipadNow: 'Usa Provian en tu iPad ahora',
    iosNote: 'Se abre en Safari. Agrégalo a tu pantalla de inicio antes de crear tu billetera, para que la billetera se quede en este dispositivo.',
    qrLead: 'Usa Provian en tu iPhone ahora',
    qrBody: 'Escanea este código con la cámara de tu iPhone para abrir Provian en Safari.',
    qrAlt: 'Código QR que abre app.provian.ai',
  },
  fr: {
    title: 'Dans votre navigateur',
    body: 'Utilisez Provian dans n’importe quel navigateur, sur votre téléphone ou votre ordinateur : le même portefeuille et le même compte que dans l’application mobile, déverrouillés avec une clé d’accès et votre code PIN.',
    open: 'Ouvrir dans votre navigateur',
    addPhoneLead: 'Vous utilisez déjà Provian dans votre navigateur ?',
    addPhone: 'Ajouter votre téléphone',
    iphoneNow: 'Utilisez Provian sur votre iPhone dès maintenant',
    ipadNow: 'Utilisez Provian sur votre iPad dès maintenant',
    iosNote: 'Il s’ouvre dans Safari. Ajoutez-le à votre écran d’accueil avant de créer votre portefeuille, pour que le portefeuille reste sur cet appareil.',
    qrLead: 'Utilisez Provian sur votre iPhone dès maintenant',
    qrBody: 'Scannez ce code avec l’appareil photo de votre iPhone pour ouvrir Provian dans Safari.',
    qrAlt: 'Code QR qui ouvre app.provian.ai',
  },
  pt: {
    title: 'No seu navegador',
    body: 'Use o Provian em qualquer navegador, no celular ou no computador: a mesma carteira e a mesma conta do app do celular, desbloqueadas com uma chave de acesso e o seu PIN.',
    open: 'Abrir no navegador',
    addPhoneLead: 'Já usa o Provian no navegador?',
    addPhone: 'Adicionar seu telefone',
    iphoneNow: 'Use o Provian no seu iPhone agora',
    ipadNow: 'Use o Provian no seu iPad agora',
    iosNote: 'Ele abre no Safari. Adicione-o à Tela de Início antes de criar sua carteira, para que a carteira fique neste dispositivo.',
    qrLead: 'Use o Provian no seu iPhone agora',
    qrBody: 'Escaneie este código com a câmera do seu iPhone para abrir o Provian no Safari.',
    qrAlt: 'Código QR que abre app.provian.ai',
  },
  hi: {
    title: 'आपके ब्राउज़र में',
    body: 'किसी भी ब्राउज़र में Provian इस्तेमाल करें, अपने फ़ोन या कंप्यूटर पर: फ़ोन ऐप वाला ही वॉलेट और खाता, पासकी और आपके PIN से खुलता है।',
    open: 'ब्राउज़र में खोलें',
    addPhoneLead: 'क्या आप पहले से ब्राउज़र में Provian इस्तेमाल कर रहे हैं?',
    addPhone: 'अपना फ़ोन जोड़ें',
    iphoneNow: 'अभी अपने iPhone पर Provian इस्तेमाल करें',
    ipadNow: 'अभी अपने iPad पर Provian इस्तेमाल करें',
    iosNote: 'यह Safari में खुलता है। वॉलेट बनाने से पहले इसे अपनी होम स्क्रीन पर जोड़ें, ताकि वॉलेट इसी डिवाइस पर रहे।',
    qrLead: 'अभी अपने iPhone पर Provian इस्तेमाल करें',
    qrBody: 'Safari में Provian खोलने के लिए यह कोड अपने iPhone के कैमरे से स्कैन करें।',
    qrAlt: 'app.provian.ai खोलने वाला QR कोड',
  },
  id: {
    title: 'Di browser Anda',
    body: 'Gunakan Provian di browser apa pun, di ponsel atau komputer Anda: dompet dan akun yang sama dengan aplikasi ponsel, dibuka dengan passkey dan PIN Anda.',
    open: 'Buka di browser',
    addPhoneLead: 'Sudah memakai Provian di browser?',
    addPhone: 'Tambahkan ponsel Anda',
    iphoneNow: 'Gunakan Provian di iPhone Anda sekarang',
    ipadNow: 'Gunakan Provian di iPad Anda sekarang',
    iosNote: 'Provian terbuka di Safari. Tambahkan ke Layar Utama sebelum membuat dompet, agar dompet tetap di perangkat ini.',
    qrLead: 'Gunakan Provian di iPhone Anda sekarang',
    qrBody: 'Pindai kode ini dengan kamera iPhone Anda untuk membuka Provian di Safari.',
    qrAlt: 'Kode QR yang membuka app.provian.ai',
  },
  sw: {
    title: 'Kwenye kivinjari chako',
    body: 'Tumia Provian kwenye kivinjari chochote, kwenye simu au kompyuta yako: pochi na akaunti ileile ya programu ya simu, inayofunguliwa kwa passkey na PIN yako.',
    open: 'Fungua kwenye kivinjari',
    addPhoneLead: 'Tayari unatumia Provian kwenye kivinjari?',
    addPhone: 'Ongeza simu yako',
    iphoneNow: 'Tumia Provian kwenye iPhone yako sasa',
    ipadNow: 'Tumia Provian kwenye iPad yako sasa',
    iosNote: 'Inafunguka kwenye Safari. Iongeze kwenye Skrini ya Mwanzo kabla ya kutengeneza pochi yako, ili pochi ibaki kwenye kifaa hiki.',
    qrLead: 'Tumia Provian kwenye iPhone yako sasa',
    qrBody: 'Changanua msimbo huu kwa kamera ya iPhone yako ili kufungua Provian kwenye Safari.',
    qrAlt: 'Msimbo wa QR unaofungua app.provian.ai',
  },
  tl: {
    title: 'Sa iyong browser',
    body: 'Gamitin ang Provian sa kahit anong browser, sa phone o computer mo: parehong wallet at account ng phone app, binubuksan gamit ang passkey at ang iyong PIN.',
    open: 'Buksan sa browser',
    addPhoneLead: 'Gumagamit ka na ba ng Provian sa browser?',
    addPhone: 'Idagdag ang phone mo',
    iphoneNow: 'Gamitin na ang Provian sa iPhone mo',
    ipadNow: 'Gamitin na ang Provian sa iPad mo',
    iosNote: 'Nagbubukas ito sa Safari. Idagdag ito sa Home Screen bago mo gawin ang wallet mo, para manatili ang wallet sa device na ito.',
    qrLead: 'Gamitin na ang Provian sa iPhone mo',
    qrBody: 'I-scan ang code na ito gamit ang camera ng iPhone mo para buksan ang Provian sa Safari.',
    qrAlt: 'QR code na nagbubukas ng app.provian.ai',
  },
  vi: {
    title: 'Trên trình duyệt',
    body: 'Dùng Provian trên mọi trình duyệt, trên điện thoại hoặc máy tính: cùng ví và cùng tài khoản với ứng dụng điện thoại, mở khóa bằng khóa truy cập và mã PIN của bạn.',
    open: 'Mở trên trình duyệt',
    addPhoneLead: 'Bạn đã dùng Provian trên trình duyệt?',
    addPhone: 'Thêm điện thoại của bạn',
    iphoneNow: 'Dùng Provian trên iPhone ngay bây giờ',
    ipadNow: 'Dùng Provian trên iPad ngay bây giờ',
    iosNote: 'Provian mở trong Safari. Hãy thêm vào Màn hình chính trước khi tạo ví để ví ở lại trên thiết bị này.',
    qrLead: 'Dùng Provian trên iPhone ngay bây giờ',
    qrBody: 'Quét mã này bằng camera iPhone để mở Provian trong Safari.',
    qrAlt: 'Mã QR mở app.provian.ai',
  },
  ja: {
    title: 'ブラウザで',
    body: 'スマートフォンでもパソコンでも、どのブラウザでも Provian を使えます。スマートフォンアプリと同じウォレットとアカウントを、パスキーと PIN で開きます。',
    open: 'ブラウザで開く',
    addPhoneLead: 'すでにブラウザで Provian を使っていますか?',
    addPhone: 'スマートフォンを追加',
    iphoneNow: '今すぐ iPhone で Provian を使う',
    ipadNow: '今すぐ iPad で Provian を使う',
    iosNote: 'Safari で開きます。ウォレットを作る前にホーム画面に追加すると、ウォレットがこのデバイスに残ります。',
    qrLead: '今すぐ iPhone で Provian を使う',
    qrBody: 'iPhone のカメラでこのコードを読み取ると、Safari で Provian が開きます。',
    qrAlt: 'app.provian.ai を開く QR コード',
  },
  ko: {
    title: '브라우저에서',
    body: '휴대폰이든 컴퓨터든 어떤 브라우저에서나 Provian을 사용하세요. 휴대폰 앱과 같은 지갑과 계정을 패스키와 PIN으로 엽니다.',
    open: '브라우저에서 열기',
    addPhoneLead: '이미 브라우저에서 Provian을 사용 중인가요?',
    addPhone: '휴대폰 추가',
    iphoneNow: '지금 iPhone에서 Provian 사용하기',
    ipadNow: '지금 iPad에서 Provian 사용하기',
    iosNote: 'Safari에서 열립니다. 지갑을 만들기 전에 홈 화면에 추가하면 지갑이 이 기기에 남습니다.',
    qrLead: '지금 iPhone에서 Provian 사용하기',
    qrBody: 'iPhone 카메라로 이 코드를 스캔하면 Safari에서 Provian이 열립니다.',
    qrAlt: 'app.provian.ai를 여는 QR 코드',
  },
  zh: {
    title: '在浏览器中',
    body: '在任何浏览器中使用 Provian，手机或电脑都可以：与手机应用相同的钱包和账户，用通行密钥和你的 PIN 解锁。',
    open: '在浏览器中打开',
    addPhoneLead: '已经在浏览器中使用 Provian？',
    addPhone: '添加你的手机',
    iphoneNow: '现在就在 iPhone 上使用 Provian',
    ipadNow: '现在就在 iPad 上使用 Provian',
    iosNote: '它会在 Safari 中打开。创建钱包之前先把它添加到主屏幕，钱包就会留在这台设备上。',
    qrLead: '现在就在 iPhone 上使用 Provian',
    qrBody: '用 iPhone 相机扫描这个二维码，在 Safari 中打开 Provian。',
    qrAlt: '打开 app.provian.ai 的二维码',
  },
}

export function pickWebAppCopy(languages: readonly string[]): Copy {
  for (const tag of languages) {
    const base = tag.toLowerCase().split('-')[0]
    const lang = base === 'fil' ? 'tl' : base
    if (WEB_APP_COPY[lang]) return WEB_APP_COPY[lang]
  }
  return WEB_APP_COPY.en
}

function useWebAppCopy(): Copy {
  const [copy, setCopy] = useState<Copy>(WEB_APP_COPY.en)
  useEffect(() => {
    const langs = navigator.languages?.length ? navigator.languages : [navigator.language]
    setCopy(pickWebAppCopy(langs))
  }, [])
  return copy
}

export function WebAppCard({ className = 'glass flex flex-col p-7' }: { className?: string }) {
  const copy = useWebAppCopy()
  return (
    <div className={className}>
      <h2 className="font-display text-2xl font-semibold tracking-[-0.02em]">{copy.title}</h2>
      <p className="mt-3 flex-1 leading-7 text-text-secondary">{copy.body}</p>
      <a href={WEB_APP_URL} className="btn-primary mt-6 w-full">
        {copy.open}
        <ArrowUpRight size={16} />
      </a>
    </div>
  )
}

export function AddYourPhoneLink({ className = 'mt-4 text-sm text-text-secondary' }: { className?: string }) {
  const copy = useWebAppCopy()
  return (
    <p className={className}>
      {copy.addPhoneLead}{' '}
      <a href={ADD_PHONE_URL} className="text-provian-blue-bright underline">
        {copy.addPhone}
      </a>
    </p>
  )
}

export type VisitorDevice = 'iphone' | 'ipad' | 'android' | 'computer'

/** The visitor's device, from the browser. iPad Safari reports a Mac; only the iPad has touch. */
export function visitorDevice(userAgent: string, maxTouchPoints: number): VisitorDevice {
  if (/iPhone|iPod/.test(userAgent)) return 'iphone'
  if (/iPad/.test(userAgent) || (/Macintosh/.test(userAgent) && maxTouchPoints > 1)) return 'ipad'
  if (/Android/i.test(userAgent)) return 'android'
  return 'computer'
}

/**
 * The App Store card's line for using Provian now: on an iPhone or iPad, a button that opens
 * app.provian.ai; on a computer, a QR code that opens it on the phone. Android visitors have the
 * Google Play card, so nothing is drawn for them. Nothing is drawn before the device is known.
 *
 * `href` is the web-app link the page was opened for (a shared promise, an agent's invitation),
 * so "use it now" opens that, not a bare app.provian.ai. A link too long for a QR code falls back
 * to the bare app in the code; the button always carries it.
 */
export function IosUseNow({ href }: { href?: string | null } = {}) {
  const copy = useWebAppCopy()
  const target = href || WEB_APP_URL
  const [device, setDevice] = useState<VisitorDevice | null>(null)
  const [qr, setQr] = useState('')
  useEffect(() => {
    setDevice(visitorDevice(navigator.userAgent || '', navigator.maxTouchPoints || 0))
  }, [])
  useEffect(() => {
    if (device !== 'computer') return
    let active = true
    QRCode.toDataURL(target, { width: 200, margin: 2 })
      .catch(() => QRCode.toDataURL(WEB_APP_URL, { width: 200, margin: 2 }))
      .then(image => { if (active) setQr(image) })
      .catch(() => undefined)
    return () => { active = false }
  }, [device, target])

  if (device === 'iphone' || device === 'ipad') {
    return (
      <div className="mt-5">
        <a href={target} className="btn-primary w-full">
          {device === 'ipad' ? copy.ipadNow : copy.iphoneNow}
          <ArrowUpRight size={16} />
        </a>
        <p className="mt-3 text-sm leading-6 text-text-secondary">{copy.iosNote}</p>
      </div>
    )
  }
  if (device === 'computer' && qr) {
    return (
      <div className="mt-5 flex items-center gap-4">
        {/* eslint-disable-next-line @next/next/no-img-element */}
        <img src={qr} alt={copy.qrAlt} width={112} height={112} className="shrink-0 rounded-lg bg-white" />
        <div>
          <p className="font-semibold text-text-primary">{copy.qrLead}</p>
          <p className="mt-1 text-sm leading-6 text-text-secondary">{copy.qrBody}</p>
        </div>
      </div>
    )
  }
  return null
}
