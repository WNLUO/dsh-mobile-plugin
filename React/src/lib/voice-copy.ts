// 2026-11-28：语音面板的文案表（字典文件由别的对话维护，这一页先用自有词表，见文件头）。
// 2026-11-28：只读能力条目（端侧）的「仅手机本地」徽标与说明。
/**
 * 「语音」页的文案。
 *
 * 为什么不直接进 `lib/i18n/messages/`：那份字典是统一出口、键集要十一门语言逐条对齐，而
 * 这一页由语音网关这一批并行交付、还没并进面板导航（挂载点见组件文件头）。等确定挂进
 * 哪一屏，再把这里的键搬进 `provider-region.ts` 同级的领域字典、按同一套守卫对账。
 * 在那之前先用这份自带词表：至少**不会半页中文半页跟着语言走**。
 */

import type { PanelLanguage } from './i18n/core.ts'

type Copy = {
  title: string
  /** 返回上一页那颗按钮的字。 */
  back: string
  subtitle: string
  /** 非必填字段标签后面那句括注。 */
  optional: string
  enable: string
  enableHint: string
  providers: string
  defaultTag: string
  setDefault: string
  available: string
  unconfigured: string
  unavailable: string
  configure: string
  secretSet: string
  secretUnset: string
  save: string
  saving: string
  saved: string
  saveFailed: string
  noProviders: string
  hostHint: string
  localOnly: string
  localOnlyHint: string
  limits: string
  singleMax: string
  dailyUsage: string
  seconds: string
  requests: string
  loadFailed: string
  batch: string
  streaming: string
  batchOnly: string
  streamOnly: string
}

const ZH: Copy = {
  title: '语音输入',
  back: '返回',
  optional: '可选',
  subtitle: '识别在电脑上做：手机只采集与上屏，音频只中转不落盘。',
  enable: '启用语音输入',
  enableHint: '关掉后手机上的语音按钮不会出现，识别接口直接拒绝。',
  providers: '语音服务',
  defaultTag: '默认',
  setDefault: '设为默认',
  available: '可用',
  unconfigured: '未配置',
  unavailable: '不可用',
  configure: '配置',
  secretSet: '已设置（不回显，重填即覆盖）',
  secretUnset: '未设置',
  save: '保存',
  saving: '保存中…',
  saved: '已保存',
  saveFailed: '保存失败：{message}',
  noProviders: '没有可用的语音服务，先在下面把某一家配置好。',
  hostHint: '宿主已装语音识别，零配置可用（登录 DeepSeek 或本地 SenseVoice）。',
  localOnly: '仅手机本地',
  localOnlyHint: '识别在手机上执行，音频不出手机；不需要密钥，也不需要在电脑上配置。',
  limits: '限额与用量',
  singleMax: '单次上限 {seconds} 秒 / {bytes}',
  dailyUsage: '今日 {usedSeconds}/{limitSeconds} 秒 · {usedRequests}/{limitRequests} 次',
  seconds: '秒',
  requests: '次',
  loadFailed: '读取语音配置失败：{message}',
  batch: '整段',
  streaming: '流式',
  batchOnly: '只支持整段：手机上松手才出字',
  streamOnly: '只支持流式：整段入口不可用',
}

const ZH_HANT: Copy = {
  ...ZH,
  title: '語音輸入',
  back: '返回',
  optional: '可選',
  subtitle: '辨識在電腦上做：手機只採集與上屏，音訊只中轉不落盤。',
  enable: '啟用語音輸入',
  enableHint: '關掉後手機上的語音按鈕不會出現，辨識介面直接拒絕。',
  providers: '語音服務',
  defaultTag: '預設',
  setDefault: '設為預設',
  available: '可用',
  unconfigured: '未設定',
  unavailable: '不可用',
  configure: '設定',
  secretSet: '已設定（不回顯，重填即覆蓋）',
  secretUnset: '未設定',
  save: '儲存',
  saving: '儲存中…',
  saved: '已儲存',
  saveFailed: '儲存失敗：{message}',
  noProviders: '沒有可用的語音服務，先在下面把某一家設定好。',
  hostHint: '宿主已裝語音辨識，零設定可用（登入 DeepSeek 或本地 SenseVoice）。',
  localOnly: '僅手機本地',
  localOnlyHint: '辨識在手機上執行，音訊不出手機；不需要金鑰，也不需要在電腦上設定。',
  limits: '限額與用量',
  singleMax: '單次上限 {seconds} 秒 / {bytes}',
  dailyUsage: '今日 {usedSeconds}/{limitSeconds} 秒 · {usedRequests}/{limitRequests} 次',
  seconds: '秒',
  requests: '次',
  loadFailed: '讀取語音設定失敗：{message}',
  batch: '整段',
  streaming: '串流',
  batchOnly: '只支援整段：手機上放開才出字',
  streamOnly: '只支援串流：整段入口不可用',
}

const EN: Copy = {
  title: 'Voice input',
  back: 'Back',
  optional: 'optional',
  subtitle: 'Recognition runs on the computer: the phone only records and shows text, and audio is relayed, never stored.',
  enable: 'Enable voice input',
  enableHint: 'When off, the phone shows no voice button and the recognition endpoints refuse requests.',
  providers: 'Speech services',
  defaultTag: 'Default',
  setDefault: 'Set as default',
  available: 'Available',
  unconfigured: 'Not configured',
  unavailable: 'Unavailable',
  configure: 'Configure',
  secretSet: 'Set (hidden; enter again to replace)',
  secretUnset: 'Not set',
  save: 'Save',
  saving: 'Saving…',
  saved: 'Saved',
  saveFailed: 'Save failed: {message}',
  noProviders: 'No speech service is available yet. Configure one below.',
  hostHint: 'The host has speech recognition installed; no configuration needed (DeepSeek login or local SenseVoice).',
  localOnly: 'On-device only',
  localOnlyHint: 'Recognition runs on the phone and audio never leaves it; no API key or computer-side setup needed.',
  limits: 'Limits and usage',
  singleMax: 'Per request: {seconds} s / {bytes}',
  dailyUsage: 'Today {usedSeconds}/{limitSeconds} s · {usedRequests}/{limitRequests} requests',
  seconds: 's',
  requests: 'requests',
  loadFailed: 'Failed to load voice settings: {message}',
  batch: 'Batch',
  streaming: 'Streaming',
  batchOnly: 'Batch only: text appears after you release',
  streamOnly: 'Streaming only: the batch endpoint is unavailable',
}

const JA: Copy = {
  ...EN,
  title: '音声入力',
  back: '戻る',
  optional: '任意',
  subtitle: '認識はパソコン側で行います。スマホは録音と表示だけを担当し、音声は転送のみで保存しません。',
  enable: '音声入力を有効にする',
  enableHint: 'オフにするとスマホに音声ボタンが表示されず、認識 API も拒否します。',
  providers: '音声サービス',
  defaultTag: '既定',
  setDefault: '既定に設定',
  available: '利用可能',
  unconfigured: '未設定',
  unavailable: '利用不可',
  configure: '設定',
  secretSet: '設定済み（再入力で上書き）',
  secretUnset: '未設定',
  save: '保存',
  saving: '保存中…',
  saved: '保存しました',
  saveFailed: '保存に失敗しました：{message}',
  noProviders: '利用できる音声サービスがありません。下で設定してください。',
  hostHint: 'ホストに音声認識が入っています。設定不要で利用できます（DeepSeek ログインまたはローカル SenseVoice）。',
  localOnly: 'スマホ内のみ',
  localOnlyHint: '認識はスマホ側で行い、音声はスマホの外に出ません。API キーもパソコン側の設定も不要です。',
  limits: '上限と使用量',
  singleMax: '1 回あたり {seconds} 秒 / {bytes}',
  dailyUsage: '本日 {usedSeconds}/{limitSeconds} 秒 · {usedRequests}/{limitRequests} 回',
  seconds: '秒',
  requests: '回',
  loadFailed: '音声設定の読み込みに失敗しました：{message}',
  batch: '一括',
  streaming: 'ストリーミング',
  batchOnly: '一括のみ：指を離すと文字が出ます',
  streamOnly: 'ストリーミングのみ：一括 API は利用できません',
}

const KO: Copy = {
  ...EN,
  title: '음성 입력',
  back: '뒤로',
  optional: '선택 사항',
  subtitle: '인식은 컴퓨터에서 합니다. 휴대폰은 녹음과 표시만 하고, 오디오는 중계만 하며 저장하지 않습니다.',
  enable: '음성 입력 사용',
  enableHint: '끄면 휴대폰에 음성 버튼이 나타나지 않고 인식 API도 거부합니다.',
  providers: '음성 서비스',
  defaultTag: '기본',
  setDefault: '기본으로 설정',
  available: '사용 가능',
  unconfigured: '설정 안 됨',
  unavailable: '사용 불가',
  configure: '설정',
  secretSet: '설정됨(다시 입력하면 덮어씀)',
  secretUnset: '설정 안 됨',
  save: '저장',
  saving: '저장 중…',
  saved: '저장했습니다',
  saveFailed: '저장 실패: {message}',
  noProviders: '사용할 수 있는 음성 서비스가 없습니다. 아래에서 설정하세요.',
  hostHint: '호스트에 음성 인식이 설치되어 있어 설정 없이 사용할 수 있습니다(DeepSeek 로그인 또는 로컬 SenseVoice).',
  localOnly: '휴대폰 내에서만',
  localOnlyHint: '인식은 휴대폰에서 실행되며 오디오는 휴대폰 밖으로 나가지 않습니다. API 키나 컴퓨터 쪽 설정이 필요 없습니다.',
  limits: '한도 및 사용량',
  singleMax: '1회 {seconds}초 / {bytes}',
  dailyUsage: '오늘 {usedSeconds}/{limitSeconds}초 · {usedRequests}/{limitRequests}회',
  seconds: '초',
  requests: '회',
  loadFailed: '음성 설정을 읽지 못했습니다: {message}',
  batch: '일괄',
  streaming: '스트리밍',
  batchOnly: '일괄만 지원: 손을 떼야 문자가 나옵니다',
  streamOnly: '스트리밍만 지원: 일괄 API 사용 불가',
}

const DE: Copy = {
  ...EN,
  title: 'Spracheingabe',
  back: 'Zurück',
  optional: 'optional',
  subtitle: 'Die Erkennung läuft auf dem Computer: das Telefon nimmt nur auf und zeigt Text, Audio wird nur weitergeleitet und nie gespeichert.',
  enable: 'Spracheingabe aktivieren',
  enableHint: 'Wenn aus, zeigt das Telefon keine Sprachtaste und die Erkennungs-API lehnt Anfragen ab.',
  providers: 'Sprachdienste',
  defaultTag: 'Standard',
  setDefault: 'Als Standard',
  available: 'Verfügbar',
  unconfigured: 'Nicht konfiguriert',
  unavailable: 'Nicht verfügbar',
  configure: 'Konfigurieren',
  secretSet: 'Gesetzt (verborgen; erneut eingeben zum Ersetzen)',
  secretUnset: 'Nicht gesetzt',
  save: 'Speichern',
  saving: 'Speichern…',
  saved: 'Gespeichert',
  saveFailed: 'Speichern fehlgeschlagen: {message}',
  noProviders: 'Noch kein Sprachdienst verfügbar. Konfigurieren Sie unten einen.',
  hostHint: 'Auf dem Host ist Spracherkennung installiert; keine Konfiguration nötig (DeepSeek-Login oder lokales SenseVoice).',
  limits: 'Limits und Nutzung',
  singleMax: 'Pro Anfrage: {seconds} s / {bytes}',
  dailyUsage: 'Heute {usedSeconds}/{limitSeconds} s · {usedRequests}/{limitRequests} Anfragen',
  seconds: 's',
  requests: 'Anfragen',
  loadFailed: 'Spracheinstellungen konnten nicht geladen werden: {message}',
  batch: 'Batch',
  streaming: 'Streaming',
  batchOnly: 'Nur Batch: Text erscheint nach dem Loslassen',
  streamOnly: 'Nur Streaming: Batch-API nicht verfügbar',
}

const ES: Copy = {
  ...EN,
  title: 'Entrada de voz',
  back: 'Volver',
  optional: 'opcional',
  subtitle: 'El reconocimiento se hace en el ordenador: el teléfono solo graba y muestra texto, el audio solo se transmite y nunca se guarda.',
  enable: 'Activar entrada de voz',
  enableHint: 'Si está desactivado, el teléfono no muestra el botón de voz y la API de reconocimiento rechaza las peticiones.',
  providers: 'Servicios de voz',
  defaultTag: 'Predeterminado',
  setDefault: 'Usar por defecto',
  available: 'Disponible',
  unconfigured: 'Sin configurar',
  unavailable: 'No disponible',
  configure: 'Configurar',
  secretSet: 'Configurado (oculto; vuelve a escribir para reemplazar)',
  secretUnset: 'Sin configurar',
  save: 'Guardar',
  saving: 'Guardando…',
  saved: 'Guardado',
  saveFailed: 'No se pudo guardar: {message}',
  noProviders: 'Aún no hay ningún servicio de voz disponible. Configura uno abajo.',
  hostHint: 'El host tiene reconocimiento de voz instalado; no hace falta configurar nada (sesión de DeepSeek o SenseVoice local).',
  limits: 'Límites y uso',
  singleMax: 'Por petición: {seconds} s / {bytes}',
  dailyUsage: 'Hoy {usedSeconds}/{limitSeconds} s · {usedRequests}/{limitRequests} peticiones',
  seconds: 's',
  requests: 'peticiones',
  loadFailed: 'No se pudo leer la configuración de voz: {message}',
  batch: 'Por lotes',
  streaming: 'En streaming',
  batchOnly: 'Solo por lotes: el texto aparece al soltar',
  streamOnly: 'Solo streaming: la API por lotes no está disponible',
}

const FR: Copy = {
  ...EN,
  title: 'Saisie vocale',
  back: 'Retour',
  optional: 'facultatif',
  subtitle: "La reconnaissance se fait sur l'ordinateur : le téléphone ne fait qu'enregistrer et afficher, l'audio est seulement relayé, jamais stocké.",
  enable: 'Activer la saisie vocale',
  enableHint: 'Désactivée, le téléphone n’affiche pas le bouton vocal et l’API de reconnaissance refuse les requêtes.',
  providers: 'Services vocaux',
  defaultTag: 'Par défaut',
  setDefault: 'Définir par défaut',
  available: 'Disponible',
  unconfigured: 'Non configuré',
  unavailable: 'Indisponible',
  configure: 'Configurer',
  secretSet: 'Défini (masqué ; saisir à nouveau pour remplacer)',
  secretUnset: 'Non défini',
  save: 'Enregistrer',
  saving: 'Enregistrement…',
  saved: 'Enregistré',
  saveFailed: "Échec de l'enregistrement : {message}",
  noProviders: "Aucun service vocal disponible. Configurez-en un ci-dessous.",
  hostHint: "L'hôte dispose de la reconnaissance vocale ; aucune configuration nécessaire (connexion DeepSeek ou SenseVoice local).",
  limits: 'Limites et utilisation',
  singleMax: 'Par requête : {seconds} s / {bytes}',
  dailyUsage: "Aujourd'hui {usedSeconds}/{limitSeconds} s · {usedRequests}/{limitRequests} requêtes",
  seconds: 's',
  requests: 'requêtes',
  loadFailed: 'Impossible de lire la configuration vocale : {message}',
  batch: 'Par lot',
  streaming: 'Flux',
  batchOnly: 'Par lot uniquement : le texte apparaît au relâchement',
  streamOnly: 'Flux uniquement : l’API par lot est indisponible',
}

const PT: Copy = {
  ...EN,
  title: 'Entrada de voz',
  back: 'Voltar',
  optional: 'opcional',
  subtitle: 'O reconhecimento é feito no computador: o telefone só grava e mostra texto, o áudio apenas é retransmitido e nunca é guardado.',
  enable: 'Ativar entrada de voz',
  enableHint: 'Quando desativado, o telefone não mostra o botão de voz e a API de reconhecimento recusa pedidos.',
  providers: 'Serviços de voz',
  defaultTag: 'Predefinido',
  setDefault: 'Definir como predefinido',
  available: 'Disponível',
  unconfigured: 'Não configurado',
  unavailable: 'Indisponível',
  configure: 'Configurar',
  secretSet: 'Definido (oculto; escreva de novo para substituir)',
  secretUnset: 'Não definido',
  save: 'Guardar',
  saving: 'A guardar…',
  saved: 'Guardado',
  saveFailed: 'Falha ao guardar: {message}',
  noProviders: 'Ainda não há nenhum serviço de voz disponível. Configure um abaixo.',
  hostHint: 'O anfitrião tem reconhecimento de voz instalado; não é preciso configurar (sessão DeepSeek ou SenseVoice local).',
  limits: 'Limites e utilização',
  singleMax: 'Por pedido: {seconds} s / {bytes}',
  dailyUsage: 'Hoje {usedSeconds}/{limitSeconds} s · {usedRequests}/{limitRequests} pedidos',
  seconds: 's',
  requests: 'pedidos',
  loadFailed: 'Não foi possível ler a configuração de voz: {message}',
  batch: 'Por lote',
  streaming: 'Streaming',
  batchOnly: 'Só por lote: o texto aparece ao largar',
  streamOnly: 'Só streaming: a API por lote não está disponível',
}

const RU: Copy = {
  ...EN,
  title: 'Голосовой ввод',
  back: 'Назад',
  optional: 'необязательно',
  subtitle: 'Распознавание выполняется на компьютере: телефон только записывает и показывает текст, аудио лишь передаётся и никогда не сохраняется.',
  enable: 'Включить голосовой ввод',
  enableHint: 'Если выключено, на телефоне нет кнопки голоса, а API распознавания отклоняет запросы.',
  providers: 'Сервисы распознавания',
  defaultTag: 'По умолчанию',
  setDefault: 'Сделать по умолчанию',
  available: 'Доступен',
  unconfigured: 'Не настроен',
  unavailable: 'Недоступен',
  configure: 'Настроить',
  secretSet: 'Задан (скрыт; введите снова, чтобы заменить)',
  secretUnset: 'Не задан',
  save: 'Сохранить',
  saving: 'Сохранение…',
  saved: 'Сохранено',
  saveFailed: 'Не удалось сохранить: {message}',
  noProviders: 'Пока нет доступных сервисов распознавания. Настройте один ниже.',
  hostHint: 'На хосте установлено распознавание речи; настройка не нужна (вход DeepSeek или локальный SenseVoice).',
  limits: 'Лимиты и использование',
  singleMax: 'За запрос: {seconds} с / {bytes}',
  dailyUsage: 'Сегодня {usedSeconds}/{limitSeconds} с · {usedRequests}/{limitRequests} запросов',
  seconds: 'с',
  requests: 'запросов',
  loadFailed: 'Не удалось прочитать настройки голоса: {message}',
  batch: 'Пакетно',
  streaming: 'Потоково',
  batchOnly: 'Только пакетно: текст появится после отпускания',
  streamOnly: 'Только потоково: пакетный API недоступен',
}

const TR: Copy = {
  ...EN,
  title: 'Sesli giriş',
  back: 'Geri',
  optional: 'isteğe bağlı',
  subtitle: 'Tanıma bilgisayarda yapılır: telefon yalnızca kaydeder ve metni gösterir, ses yalnızca aktarılır, asla saklanmaz.',
  enable: 'Sesli girişi etkinleştir',
  enableHint: 'Kapalıyken telefonda ses düğmesi görünmez ve tanıma API’si istekleri reddeder.',
  providers: 'Ses hizmetleri',
  defaultTag: 'Varsayılan',
  setDefault: 'Varsayılan yap',
  available: 'Kullanılabilir',
  unconfigured: 'Yapılandırılmadı',
  unavailable: 'Kullanılamıyor',
  configure: 'Yapılandır',
  secretSet: 'Ayarlı (gizli; değiştirmek için yeniden girin)',
  secretUnset: 'Ayarlı değil',
  save: 'Kaydet',
  saving: 'Kaydediliyor…',
  saved: 'Kaydedildi',
  saveFailed: 'Kaydedilemedi: {message}',
  noProviders: 'Henüz kullanılabilir ses hizmeti yok. Aşağıdan birini yapılandırın.',
  hostHint: 'Ana makinede ses tanıma kurulu; yapılandırma gerekmez (DeepSeek oturumu veya yerel SenseVoice).',
  limits: 'Sınırlar ve kullanım',
  singleMax: 'İstek başına: {seconds} sn / {bytes}',
  dailyUsage: 'Bugün {usedSeconds}/{limitSeconds} sn · {usedRequests}/{limitRequests} istek',
  seconds: 'sn',
  requests: 'istek',
  loadFailed: 'Ses ayarları okunamadı: {message}',
  batch: 'Toplu',
  streaming: 'Akış',
  batchOnly: 'Yalnızca toplu: metin bırakınca görünür',
  streamOnly: 'Yalnızca akış: toplu API kullanılamıyor',
}

const TABLE: Record<PanelLanguage, Copy> = {
  'zh-Hans': ZH,
  'zh-Hant': ZH_HANT,
  en: EN,
  ja: JA,
  ko: KO,
  de: DE,
  es: ES,
  fr: FR,
  pt: PT,
  ru: RU,
  tr: TR,
}

/**
 * 「热词」两格的文案（provider 能不能注入热词/上下文）。
 *
 * 单独一张表而不是并进 Copy：它只影响能力表上一枚小标签，值是「有 / 没有」两个词，
 * 十一门语言排在一起更好核对，也免得每加一处 provider 都去动整份 Copy。
 */
const HOTWORDS: Record<PanelLanguage, [string, string]> = {
  'zh-Hans': ['支持热词', '不支持热词'],
  'zh-Hant': ['支援熱詞', '不支援熱詞'],
  en: ['Hotwords', 'No hotwords'],
  ja: ['ホットワード対応', 'ホットワード非対応'],
  ko: ['핫워드 지원', '핫워드 미지원'],
  de: ['Hotwords', 'Keine Hotwords'],
  es: ['Palabras clave', 'Sin palabras clave'],
  fr: ['Mots-clés', 'Sans mots-clés'],
  pt: ['Palavras-chave', 'Sem palavras-chave'],
  ru: ['Ключевые слова', 'Без ключевых слов'],
  tr: ['Anahtar kelimeler', 'Anahtar kelime yok'],
}

export type VoiceCopyView = Copy & { hotwordsOn: string; hotwordsOff: string }

/** 取这一门语言的词表。认不出的语言退回英文（面板的通用兜底）。 */
export function voiceCopy(language: PanelLanguage): VoiceCopyView {
  const base = TABLE[language] || EN
  const [hotwordsOn, hotwordsOff] = HOTWORDS[language] || HOTWORDS.en
  return { ...base, hotwordsOn, hotwordsOff }
}

/** 填占位符（`{message}` 之类）：不引 i18n 的 interpolate，这一页不依赖字典。 */
export function fill(template: string, params: Record<string, string | number>): string {
  return template.replace(/\{([a-zA-Z0-9_]+)\}/g, (match, key) => (
    Object.prototype.hasOwnProperty.call(params, key) ? String(params[key]) : match
  ))
}

export type { Copy as VoiceCopy }
