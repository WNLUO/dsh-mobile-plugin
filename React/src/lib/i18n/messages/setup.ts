// 2026-12-19：写回前总开关关着的提示与「打开远程访问并重试」按钮，十一门语言逐键对齐。
// 用途：一键搭建第八步（写回插件配置）里，总开关关闭时的说明与一键打开入口。
/**
 * 一键搭建第八步的提示文案（十一门语言）。
 *
 * 只覆盖「写回前发现总开关关着」这一处：说明缺的是本地上游、这一步不会替用户开开关，
 * 以及页面上那颗打开再重试的按钮。其余流程文案仍按页面原有写法。
 */
import type { PanelMessages } from './shell.ts'

export const SETUP: PanelMessages = {
  'zh-Hans': {
    'panel.setup.relayOffTitle': '「远程访问」总开关是关着的',
    'panel.setup.relayOffHint': '局域网监听没起来，隧道在本机没有可转发的上游，写回会失败。这一步不会替你自动打开总开关；可以直接点下面的按钮打开后再重试。',
    'panel.setup.relayEnableAndRetry': '打开远程访问并重试',
    'panel.setup.relayEnabling': '正在打开并重试…',
  },
  'zh-Hant': {
    'panel.setup.relayOffTitle': '「遠端存取」總開關是關著的',
    'panel.setup.relayOffHint': '區域網路監聽沒起來，隧道在本機沒有可轉送的上游，寫回會失敗。這一步不會替你自動打開總開關；可以直接點下面的按鈕打開後再重試。',
    'panel.setup.relayEnableAndRetry': '打開遠端存取並重試',
    'panel.setup.relayEnabling': '正在打開並重試…',
  },
  en: {
    'panel.setup.relayOffTitle': 'The Remote Access master switch is off',
    'panel.setup.relayOffHint': 'LAN listening is not up, so the tunnel has no local upstream on this machine and write-back will fail. This step will not turn the switch on for you; use the button below to turn it on and retry.',
    'panel.setup.relayEnableAndRetry': 'Turn on Remote Access and retry',
    'panel.setup.relayEnabling': 'Turning on and retrying…',
  },
  ja: {
    'panel.setup.relayOffTitle': '「リモートアクセス」の総合スイッチがオフです',
    'panel.setup.relayOffHint': 'ローカルネットワークの待ち受けが起動しておらず、このマシン側にトンネルの転送先がないため書き戻しは失敗します。この手順でスイッチを自動でオンにすることはありません。下のボタンでオンにしてから再試行してください。',
    'panel.setup.relayEnableAndRetry': 'リモートアクセスをオンにして再試行',
    'panel.setup.relayEnabling': 'オンにして再試行しています…',
  },
  ko: {
    'panel.setup.relayOffTitle': '「원격 접속」 총 스위치가 꺼져 있습니다',
    'panel.setup.relayOffHint': '근거리 네트워크 수신이 시작되지 않아 이 컴퓨터에 터널의 로컬 업스트림이 없습니다. 이 단계에서는 스위치를 자동으로 켜지 않습니다. 아래 버튼으로 켠 뒤 다시 시도하세요.',
    'panel.setup.relayEnableAndRetry': '원격 접속 켜고 다시 시도',
    'panel.setup.relayEnabling': '켜는 중입니다…',
  },
  de: {
    'panel.setup.relayOffTitle': 'Der Hauptschalter „Remotezugriff“ ist aus',
    'panel.setup.relayOffHint': 'Der LAN-Listener läuft nicht, daher hat der Tunnel auf diesem Rechner keinen lokalen Upstream und das Zurückschreiben schlägt fehl. Dieser Schritt schaltet den Schalter nicht für dich ein; nutze die Schaltfläche unten, um ihn einzuschalten und es erneut zu versuchen.',
    'panel.setup.relayEnableAndRetry': 'Remotezugriff einschalten und erneut versuchen',
    'panel.setup.relayEnabling': 'Wird eingeschaltet und erneut versucht…',
  },
  es: {
    'panel.setup.relayOffTitle': 'El interruptor principal de «Acceso remoto» está apagado',
    'panel.setup.relayOffHint': 'La escucha de la red local no está activa, así que el túnel no tiene origen local en este equipo y la escritura fallará. Este paso no activa el interruptor por ti; usa el botón de abajo para activarlo y volver a intentarlo.',
    'panel.setup.relayEnableAndRetry': 'Activar Acceso remoto y reintentar',
    'panel.setup.relayEnabling': 'Activando y reintentando…',
  },
  fr: {
    'panel.setup.relayOffTitle': 'L’interrupteur principal « Accès à distance » est désactivé',
    'panel.setup.relayOffHint': 'L’écoute du réseau local n’est pas démarrée : le tunnel n’a pas de source locale sur cette machine et l’écriture échouera. Cette étape n’active pas l’interrupteur à votre place ; utilisez le bouton ci-dessous pour l’activer puis réessayer.',
    'panel.setup.relayEnableAndRetry': 'Activer l’accès à distance et réessayer',
    'panel.setup.relayEnabling': 'Activation et nouvelle tentative…',
  },
  pt: {
    'panel.setup.relayOffTitle': 'O interruptor principal de «Acesso remoto» está desligado',
    'panel.setup.relayOffHint': 'A escuta da rede local não está ativa, então o túnel não tem origem local neste computador e a gravação vai falhar. Esta etapa não liga o interruptor por você; use o botão abaixo para ligar e tentar de novo.',
    'panel.setup.relayEnableAndRetry': 'Ligar o Acesso remoto e tentar de novo',
    'panel.setup.relayEnabling': 'Ligando e tentando de novo…',
  },
  ru: {
    'panel.setup.relayOffTitle': 'Главный переключатель «Удалённый доступ» выключен',
    'panel.setup.relayOffHint': 'Прослушивание локальной сети не запущено, поэтому у туннеля на этом компьютере нет локального источника и запись не удастся. Этот шаг не включает переключатель за вас; нажмите кнопку ниже, чтобы включить его и повторить попытку.',
    'panel.setup.relayEnableAndRetry': 'Включить удалённый доступ и повторить',
    'panel.setup.relayEnabling': 'Включаем и повторяем…',
  },
  tr: {
    'panel.setup.relayOffTitle': '«Uzaktan erişim» ana anahtarı kapalı',
    'panel.setup.relayOffHint': 'Yerel ağ dinlemesi çalışmıyor; bu bilgisayarda tünelin yerel kaynağı olmadığı için geri yazma başarısız olur. Bu adım anahtarı sizin yerinize açmaz; aşağıdaki düğmeyle açıp yeniden deneyin.',
    'panel.setup.relayEnableAndRetry': 'Uzaktan erişimi aç ve yeniden dene',
    'panel.setup.relayEnabling': 'Açılıyor ve yeniden deneniyor…',
  },
}
