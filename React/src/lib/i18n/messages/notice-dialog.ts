// 2026-12-03：全局公告弹窗文案，十一门语言逐键对齐。
// 2026-12-03：正文给三处关键句加 `**...**` 标记，由组件解析成加粗。
// 2026-12-07：这扇窗只在简体中文下打开；其余十门的译文照旧留着（字典是整份的，键集要对称）。
// 用途：进引导页或控制面板、且界面是简体中文时弹的那扇窗，正文与推荐语不拆键。
/**
 * 全局公告弹窗：引导页与控制台共用一份，**只对简体中文弹**，可关。
 *
 * 正文是一整段带换行的长句，靠 `whitespace-pre-line` 还原分段；三处关键句用
 * `**...**` 包住，组件解析成加粗。两个推荐产品的 URL 不是文案，放在组件常量里，
 * 不进字典。关闭按钮另起一键，中文界面答「我知道了」。
 *
 * 这段是产品公告，只到简体中文用户手里：简体是文案源语言，其余十门仍是整份字典的一部分，
 * 照实翻译、不留中文原文 —— 键集对称与「外语不照抄中文」的守卫都按这十门算。
 */
import type { PanelMessages } from './shell.ts'

export const NOTICE_DIALOG: PanelMessages = {
  'zh-Hans': {
    'panel.noticeDialog.title': '注意，本项目需要具备一定的网络知识或ai操作知识',
    'panel.noticeDialog.body': '本项目主要面向远程办公，异地ai操作等解决生产力问题，远程DeepSeek Harness，涉及到网络配置，**需要具备一定的网络知识或者是ai问答能力。**\n**你与DeepSeek Harness的网络互联问题由你自行解决，**AI-HUB只是远程工具，不存在内置任何官方网络线路。\n**对于有网络知识的用户，可以自行搭建网络，其余可以自行让自己的ai解决。**\n除了网络问题，其余可以进行反馈。',
    'panel.noticeDialog.recommend': '如果不想折腾或者没有远程需求，推荐如下两个产品，都是可以在手机上独立运行DeepSeek Harness的app：',
    'panel.noticeDialog.gotIt': '我知道了',
  },
  'zh-Hant': {
    'panel.noticeDialog.title': '注意，本項目需要具備一定的網絡知識或ai操作知識',
    'panel.noticeDialog.body': '本項目主要面向遠程辦公，異地ai操作等解決生產力問題，遠程DeepSeek Harness，涉及到網絡配置，**需要具備一定的網絡知識或者是ai問答能力。**\n**你與DeepSeek Harness的網絡互聯問題由你自行解決，**AI-HUB只是遠程工具，不存在內置任何官方網絡線路。\n**對於有網絡知識的用戶，可以自行搭建網絡，其餘可以自行讓自己的ai解決。**\n除了網絡問題，其餘可以進行反饋。',
    'panel.noticeDialog.recommend': '如果不想折騰或者沒有遠程需求，推薦如下兩個產品，都是可以在手機上獨立運行DeepSeek Harness的app：',
    'panel.noticeDialog.gotIt': '我知道了',
  },
  en: {
    'panel.noticeDialog.title': 'Note: this project requires some networking knowledge or AI operation experience',
    'panel.noticeDialog.body': 'This project is mainly for remote office work, remote AI operation, and other productivity scenarios. Remote DeepSeek Harness involves network configuration, so **you need some networking knowledge or the ability to ask an AI.**\n**You are responsible for solving the network connection between you and DeepSeek Harness yourself.** AI-HUB is only a remote tool and includes no official network lines.\n**Users with networking knowledge can set up their own network; everyone else can ask their AI to solve it.**\nAll problems other than network issues can be reported as feedback.',
    'panel.noticeDialog.recommend': 'If you do not want to tinker or have no need for remote access, we recommend these two products, both of which can run DeepSeek Harness standalone on your phone:',
    'panel.noticeDialog.gotIt': 'Got it',
  },
  ja: {
    'panel.noticeDialog.title': '注意：このプロジェクトには一定のネットワーク知識またはAI操作の知識が必要です',
    'panel.noticeDialog.body': 'このプロジェクトは主にリモートワーク、遠隔AI操作など生産性の問題を解決するためのものです。リモートDeepSeek Harnessにはネットワーク設定が伴うため、**一定のネットワーク知識またはAIに質問する能力が必要です。**\n**あなたとDeepSeek Harnessの間のネットワーク接続の問題は、ご自身で解決してください。**AI-HUBはリモートツールにすぎず、公式のネットワーク回線は一切内蔵されていません。\n**ネットワーク知識のある方はご自身でネットワークを構築でき、それ以外の方はご自身のAIに解決してもらうことができます。**\nネットワークの問題以外は、フィードバックできます。',
    'panel.noticeDialog.recommend': '手間をかけたくない方やリモートの必要性がない方には、次の2つの製品をおすすめします。どちらもスマートフォン単体でDeepSeek Harnessを実行できます：',
    'panel.noticeDialog.gotIt': 'わかりました',
  },
  ko: {
    'panel.noticeDialog.title': '주의: 이 프로젝트는 일정한 네트워크 지식 또는 AI 운영 지식이 필요합니다',
    'panel.noticeDialog.body': '이 프로젝트는 주로 원격 근무, 원격 AI 운영 등 생산성 문제를 해결하기 위한 것입니다. 원격 DeepSeek Harness는 네트워크 설정이 수반되므로 **일정한 네트워크 지식 또는 AI에게 질문하는 능력이 필요합니다.**\n**당신과 DeepSeek Harness 사이의 네트워크 연결 문제는 직접 해결해야 합니다.** AI-HUB는 원격 도구일 뿐이며 공식 네트워크 회선을 내장하고 있지 않습니다.\n**네트워크 지식이 있는 사용자는 직접 네트워크를 구축할 수 있고, 그 외에는 자신의 AI에게 해결을 요청하면 됩니다.**\n네트워크 문제 외에는 피드백할 수 있습니다.',
    'panel.noticeDialog.recommend': '번거로움을 원하지 않거나 원격 접근이 필요 없다면 다음 두 제품을 추천합니다. 두 제품 모두 스마트폰에서 독립적으로 DeepSeek Harness를 실행할 수 있습니다:',
    'panel.noticeDialog.gotIt': '확인했습니다',
  },
  de: {
    'panel.noticeDialog.title': 'Hinweis: Für dieses Projekt sind grundlegende Netzwerkkenntnisse oder Erfahrung mit KI erforderlich',
    'panel.noticeDialog.body': 'Dieses Projekt richtet sich vor allem an Remote-Arbeit, KI-Bedienung aus der Ferne und andere Produktivitätsszenarien. Remote-DeepSeek Harness beinhaltet die Netzwerkkonfiguration, daher **sind grundlegende Netzwerkkenntnisse oder die Fähigkeit, eine KI zu befragen, erforderlich.**\n**Die Netzwerkverbindung zwischen Ihnen und DeepSeek Harness müssen Sie selbst herstellen.** AI-HUB ist nur ein Fernwerkzeug und enthält keine offiziellen Netzwerkverbindungen.\n**Wer Netzwerkkenntnisse hat, kann sein Netzwerk selbst einrichten; alle anderen können ihre KI um Hilfe bitten.**\nAlle Probleme außer Netzwerkproblemen können Sie als Feedback melden.',
    'panel.noticeDialog.recommend': 'Wenn Sie sich die Mühe ersparen wollen oder keinen Fernzugriff brauchen, empfehlen wir diese beiden Produkte. Beide können DeepSeek Harness direkt auf dem Smartphone ausführen:',
    'panel.noticeDialog.gotIt': 'Verstanden',
  },
  es: {
    'panel.noticeDialog.title': 'Nota: este proyecto requiere ciertos conocimientos de redes o experiencia con IA',
    'panel.noticeDialog.body': 'Este proyecto está pensado principalmente para el trabajo remoto, la operación de IA a distancia y otros casos de productividad. DeepSeek Harness remoto implica la configuración de red, por lo que **necesitas ciertos conocimientos de redes o la capacidad de preguntar a una IA.**\n**La conexión de red entre tú y DeepSeek Harness debes resolverla tú mismo.** AI-HUB es solo una herramienta remota y no incluye ninguna línea de red oficial.\n**Los usuarios con conocimientos de redes pueden montar su propia red; los demás pueden pedirle a su IA que lo resuelva.**\nTodo lo que no sean problemas de red se puede enviar como comentarios.',
    'panel.noticeDialog.recommend': 'Si no quieres complicarte o no necesitas acceso remoto, te recomendamos estos dos productos; ambos pueden ejecutar DeepSeek Harness directamente en el móvil:',
    'panel.noticeDialog.gotIt': 'Entendido',
  },
  fr: {
    'panel.noticeDialog.title': 'Remarque : ce projet nécessite des connaissances réseau ou une expérience de l\'IA',
    'panel.noticeDialog.body': 'Ce projet vise principalement le télétravail, l\'utilisation de l\'IA à distance et autres cas de productivité. DeepSeek Harness à distance implique une configuration réseau ; **vous devez donc disposer de connaissances réseau ou être capable d\'interroger une IA.**\n**Vous devez résoudre vous-même la connexion réseau entre vous et DeepSeek Harness.** AI-HUB n\'est qu\'un outil distant et n\'intègre aucun réseau officiel.\n**Les utilisateurs qui connaissent les réseaux peuvent configurer leur propre réseau ; les autres peuvent demander à leur IA de le faire.**\nTous les problèmes autres que réseau peuvent être signalés comme commentaires.',
    'panel.noticeDialog.recommend': 'Si vous ne souhaitez pas vous compliquer la vie ou n\'avez pas besoin d\'accès distant, nous recommandons ces deux produits, tous deux capables d\'exécuter DeepSeek Harness directement sur le téléphone :',
    'panel.noticeDialog.gotIt': 'Compris',
  },
  pt: {
    'panel.noticeDialog.title': 'Nota: este projeto exige algum conhecimento de redes ou experiência com IA',
    'panel.noticeDialog.body': 'Este projeto destina-se principalmente a trabalho remoto, operação de IA à distância e outros cenários de produtividade. O DeepSeek Harness remoto envolve configuração de rede, portanto **você precisa de algum conhecimento de redes ou da capacidade de perguntar a uma IA.**\n**A conexão de rede entre você e o DeepSeek Harness deve ser resolvida por você mesmo.** O AI-HUB é apenas uma ferramenta remota e não inclui nenhuma linha de rede oficial.\n**Usuários com conhecimento de redes podem montar sua própria rede; os demais podem pedir à sua IA que resolva.**\nTudo que não for problema de rede pode ser enviado como feedback.',
    'panel.noticeDialog.recommend': 'Se você não quer se complicar ou não precisa de acesso remoto, recomendamos estes dois produtos, ambos capazes de executar o DeepSeek Harness diretamente no celular:',
    'panel.noticeDialog.gotIt': 'Entendi',
  },
  ru: {
    'panel.noticeDialog.title': 'Внимание: для этого проекта нужны базовые знания о сетях или опыт работы с ИИ',
    'panel.noticeDialog.body': 'Этот проект в основном предназначен для удалённой работы, удалённого управления ИИ и других задач по повышению продуктивности. Удалённый DeepSeek Harness включает настройку сети, поэтому **нужны базовые знания о сетях или умение задавать вопросы ИИ.**\n**Подключение к сети между вами и DeepSeek Harness вы должны настроить самостоятельно.** AI-HUB — это лишь удалённый инструмент, в нём нет никаких официальных сетевых линий.\n**Пользователи со знаниями о сетях могут настроить сеть сами; остальные могут попросить свой ИИ решить эту задачу.**\nВсе проблемы, кроме сетевых, можно отправить в виде отзыва.',
    'panel.noticeDialog.recommend': 'Если вы не хотите разбираться или вам не нужен удалённый доступ, рекомендуем эти два продукта — оба могут запускать DeepSeek Harness прямо на телефоне:',
    'panel.noticeDialog.gotIt': 'Понятно',
  },
  tr: {
    'panel.noticeDialog.title': 'Dikkat: Bu proje belirli ağ bilgisi veya AI kullanma bilgisi gerektirir',
    'panel.noticeDialog.body': 'Bu proje esas olarak uzaktan çalışma, uzaktan AI kullanımı ve benzeri üretkenlik sorunlarını çözmek içindir. Uzaktan DeepSeek Harness ağ yapılandırması içerir; bu nedenle **belirli ağ bilgisi veya bir AI\'a soru sorma yeteneği gerekir.**\n**Sizinle DeepSeek Harness arasındaki ağ bağlantısı sorununu kendiniz çözmelisiniz.** AI-HUB yalnızca uzaktan bir araçtır ve hiçbir resmî ağ hattı içermez.\n**Ağ bilgisi olan kullanıcılar kendi ağlarını kurabilir; diğerleri kendi AI\'larından çözmesini isteyebilir.**\nAğ sorunları dışındaki her şey geri bildirim olarak gönderilebilir.',
    'panel.noticeDialog.recommend': 'Uğraşmak istemiyorsanız veya uzaktan erişime ihtiyacınız yoksa, ikisini de telefonunuzda doğrudan DeepSeek Harness çalıştırabilen şu iki ürünü öneririz:',
    'panel.noticeDialog.gotIt': 'Anladım',
  },
}
