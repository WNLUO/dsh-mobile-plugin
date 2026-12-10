// 2026-12-11：加「实时听写 / 语音消息」两个模式的文案、云端计费提示、本地不外发说明。
// 2026-12-10：俄语语音页标签与热词文案缩短。
// 2026-11-28：语音面板的文案表（字典文件由别的对话维护，这一页先用自有词表，见文件头）。
// 2026-11-28：只读能力条目（端侧）的「仅手机本地」徽标与说明。
// 2026-12-07：加「一家可用都没有」的总体结论、宿主缺语音识别时的说明、未配置行缺哪些必填项。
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
  /** 模式分段控件的标题。 */
  modeLabel: string
  modeLive: string
  modeNote: string
  modeLiveHint: string
  modeNoteHint: string
  /** 语音消息那档一家能整段的都没有时的一句说明。 */
  noteUnavailable: string
  /** 云端 provider 卡上的告知：音频会发出去、按时长计费。 */
  cloudBilling: string
  /** 本地 provider 卡上的告知：不外发。 */
  localNoSend: string
  /** host 那条：可能是本机模型也可能是官方云端，两种都写清。 */
  hostMixed: string
  /** 当前模式用不了这家（`batch` 缺整段能力时置灰的原因）。 */
  notForMode: string
  defaultTag: string
  setDefault: string
  available: string
  unconfigured: string
  unavailable: string
  configure: string
  /** 未配置那一行补的汇总：还差哪些必填项。`{fields}` 用 `listSeparator` 连起来。 */
  missingFields: string
  /** 连字段标签的分隔符（中文顿号，其余逗号加空格）。 */
  listSeparator: string
  secretSet: string
  secretUnset: string
  save: string
  saving: string
  saved: string
  saveFailed: string
  noProviders: string
  /** 一家可用的都没有时的结论标题。 */
  noServiceTitle: string
  /** 结论正文：说清手机上没有语音按钮，以及下一步。 */
  noServiceBody: string
  hostHint: string
  /** 宿主没装语音识别时的说明（`hostHint` 只在 available 时说）。 */
  hostMissing: string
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
  subtitle: '实时听写在电脑上做、音频只中转；语音消息的录音会留在这台电脑上，随对话一起删除。',
  enable: '启用语音输入',
  enableHint: '关掉后手机上的语音入口不会出现，识别接口直接拒绝。',
  providers: '语音服务',
  modeLabel: '识别模式',
  modeLive: '实时听写',
  modeNote: '语音消息',
  modeLiveHint: '边说边出字，松手落进输入框。',
  modeNoteHint: '录完再发，落成会话里一条带音频的消息。',
  noteUnavailable: '没有一家支持整段的语音服务，语音消息这一档暂时用不了。',
  cloudBilling: '音频会发给这家服务，按时长计费。',
  localNoSend: '识别在这台电脑上完成，音频不外发。',
  hostMixed: '宿主内置：本机 SenseVoice 不外发；DeepSeek 云端会把音频发到官方服务。',
  notForMode: '这家用不了当前模式',
  defaultTag: '默认',
  setDefault: '设为默认',
  available: '可用',
  unconfigured: '未配置',
  unavailable: '不可用',
  configure: '配置',
  missingFields: '还差：{fields}',
  listSeparator: '、',
  secretSet: '已设置（不回显，重填即覆盖）',
  secretUnset: '未设置',
  save: '保存',
  saving: '保存中…',
  saved: '已保存',
  saveFailed: '保存失败：{message}',
  noProviders: '没有可用的语音服务，先在下面把某一家配置好。',
  noServiceTitle: '现在没有一家能用的语音服务',
  noServiceBody: '手机上的语音按钮不会出现。在下面配好任意一家，回来手机就能用。',
  hostHint: '宿主已装语音识别，零配置可用（登录 DeepSeek 或本地 SenseVoice）。',
  hostMissing: '这台电脑的宿主还没装语音识别（新版 DSH 才有）。先在下面选一家云服务填好密钥，或者升级 DSH。',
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
  subtitle: '辨識在電腦上做：即時聽寫的音訊只中轉；語音訊息的錄音會留在這台電腦上，隨對話一起刪除。',
  enable: '啟用語音輸入',
  enableHint: '關掉後手機上的語音按鈕不會出現，辨識介面直接拒絕。',
  providers: '語音服務',
  modeLabel: '辨識模式',
  modeLive: '即時聽寫',
  modeNote: '語音訊息',
  modeLiveHint: '邊說邊出字，放開就落進輸入框。',
  modeNoteHint: '錄完再送，落成對話裡一則帶音訊的訊息。',
  noteUnavailable: '沒有支援整段的語音服務，語音訊息這一檔暫時用不了。',
  cloudBilling: '音訊會送給這家服務，按時長計費。',
  localNoSend: '辨識在這台電腦上完成，音訊不外送。',
  hostMixed: '宿主內建：本機 SenseVoice 不外送；DeepSeek 雲端會把音訊送到官方服務。',
  notForMode: '這家用不了目前模式',
  defaultTag: '預設',
  setDefault: '設為預設',
  available: '可用',
  unconfigured: '未設定',
  unavailable: '不可用',
  configure: '設定',
  missingFields: '還差：{fields}',
  listSeparator: '、',
  secretSet: '已設定（不回顯，重填即覆蓋）',
  secretUnset: '未設定',
  save: '儲存',
  saving: '儲存中…',
  saved: '已儲存',
  saveFailed: '儲存失敗：{message}',
  noProviders: '沒有可用的語音服務，先在下面把某一家設定好。',
  noServiceTitle: '現在沒有一家能用的語音服務',
  noServiceBody: '手機上的語音按鈕不會出現。在下面設定好任意一家，回來手機就能用。',
  hostHint: '宿主已裝語音辨識，零設定可用（登入 DeepSeek 或本地 SenseVoice）。',
  hostMissing: '這台電腦的宿主還沒裝語音辨識（新版 DSH 才有）。先在下面選一家雲端服務填好金鑰，或者升級 DSH。',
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
  subtitle: 'Live dictation is recognized on the computer and only relays audio; voice notes keep the recording on this computer and delete it with the conversation.',
  enable: 'Enable voice input',
  enableHint: 'When off, the phone shows no voice entry and the recognition endpoints refuse requests.',
  providers: 'Speech services',
  modeLabel: 'Recognition mode',
  modeLive: 'Live dictation',
  modeNote: 'Voice notes',
  modeLiveHint: 'Text appears as you speak and lands in the composer when you stop.',
  modeNoteHint: 'Record first, then send; it becomes a message with audio in the conversation.',
  noteUnavailable: 'No speech service supports batch recognition, so voice notes are unavailable for now.',
  cloudBilling: 'Audio is sent to this service and billed by duration.',
  localNoSend: 'Recognition runs on this computer; audio never leaves it.',
  hostMixed: 'Built into the host: local SenseVoice keeps audio here; DeepSeek cloud sends it to the official service.',
  notForMode: 'This service cannot handle the current mode',
  defaultTag: 'Default',
  setDefault: 'Set as default',
  available: 'Available',
  unconfigured: 'Not configured',
  unavailable: 'Unavailable',
  configure: 'Configure',
  missingFields: 'Still missing: {fields}',
  listSeparator: ', ',
  secretSet: 'Set (hidden; enter again to replace)',
  secretUnset: 'Not set',
  save: 'Save',
  saving: 'Saving…',
  saved: 'Saved',
  saveFailed: 'Save failed: {message}',
  noProviders: 'No speech service is available yet. Configure one below.',
  noServiceTitle: 'No speech service is available right now',
  noServiceBody: "The voice button won't appear on the phone. Configure any service below and it will work when you come back.",
  hostHint: 'The host has speech recognition installed; no configuration needed (DeepSeek login or local SenseVoice).',
  hostMissing: "This computer's host does not have speech recognition installed yet (only newer DSH versions include it). Pick a cloud service below and enter its key, or upgrade DSH.",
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
  missingFields: '不足：{fields}',
  listSeparator: '、',
  secretSet: '設定済み（再入力で上書き）',
  secretUnset: '未設定',
  save: '保存',
  saving: '保存中…',
  saved: '保存しました',
  saveFailed: '保存に失敗しました：{message}',
  noProviders: '利用できる音声サービスがありません。下で設定してください。',
  noServiceTitle: '現在利用できる音声サービスがありません',
  noServiceBody: 'スマホに音声ボタンは表示されません。下でどれか一つを設定すれば、戻ってすぐ使えます。',
  hostHint: 'ホストに音声認識が入っています。設定不要で利用できます（DeepSeek ログインまたはローカル SenseVoice）。',
  hostMissing: 'このパソコンのホストには音声認識がまだ入っていません（新しい DSH にのみ含まれます）。下でクラウドサービスを一つ選んでキーを入力するか、DSH をアップグレードしてください。',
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
  missingFields: '부족: {fields}',
  listSeparator: ', ',
  secretSet: '설정됨(다시 입력하면 덮어씀)',
  secretUnset: '설정 안 됨',
  save: '저장',
  saving: '저장 중…',
  saved: '저장했습니다',
  saveFailed: '저장 실패: {message}',
  noProviders: '사용할 수 있는 음성 서비스가 없습니다. 아래에서 설정하세요.',
  noServiceTitle: '지금 사용할 수 있는 음성 서비스가 없습니다',
  noServiceBody: '휴대폰에 음성 버튼이 나타나지 않습니다. 아래에서 아무거나 하나 설정하면 다시 왔을 때 바로 쓸 수 있습니다.',
  hostHint: '호스트에 음성 인식이 설치되어 있어 설정 없이 사용할 수 있습니다(DeepSeek 로그인 또는 로컬 SenseVoice).',
  hostMissing: '이 컴퓨터의 호스트에는 아직 음성 인식이 설치되어 있지 않습니다(새 DSH에만 포함). 아래에서 클라우드 서비스 하나를 골라 키를 입력하거나 DSH를 업그레이드하세요.',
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
  missingFields: 'Fehlt noch: {fields}',
  listSeparator: ', ',
  secretSet: 'Gesetzt (verborgen; erneut eingeben zum Ersetzen)',
  secretUnset: 'Nicht gesetzt',
  save: 'Speichern',
  saving: 'Speichern…',
  saved: 'Gespeichert',
  saveFailed: 'Speichern fehlgeschlagen: {message}',
  noProviders: 'Noch kein Sprachdienst verfügbar. Konfigurieren Sie unten einen.',
  noServiceTitle: 'Derzeit ist kein Sprachdienst verfügbar',
  noServiceBody: 'Die Sprachtaste erscheint nicht auf dem Telefon. Konfigurieren Sie unten einen Dienst, dann funktioniert sie beim nächsten Mal.',
  hostHint: 'Auf dem Host ist Spracherkennung installiert; keine Konfiguration nötig (DeepSeek-Login oder lokales SenseVoice).',
  hostMissing: 'Auf dem Host dieses Computers ist noch keine Spracherkennung installiert (nur neuere DSH-Versionen enthalten sie). Wählen Sie unten einen Cloud-Dienst und tragen Sie den Schlüssel ein, oder aktualisieren Sie DSH.',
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
  missingFields: 'Falta: {fields}',
  listSeparator: ', ',
  secretSet: 'Configurado (oculto; vuelve a escribir para reemplazar)',
  secretUnset: 'Sin configurar',
  save: 'Guardar',
  saving: 'Guardando…',
  saved: 'Guardado',
  saveFailed: 'No se pudo guardar: {message}',
  noProviders: 'Aún no hay ningún servicio de voz disponible. Configura uno abajo.',
  noServiceTitle: 'Ahora mismo no hay ningún servicio de voz disponible',
  noServiceBody: 'El botón de voz no aparecerá en el teléfono. Configura cualquiera de abajo y funcionará al volver.',
  hostHint: 'El host tiene reconocimiento de voz instalado; no hace falta configurar nada (sesión de DeepSeek o SenseVoice local).',
  hostMissing: 'El host de este ordenador aún no tiene reconocimiento de voz instalado (solo las versiones nuevas de DSH lo incluyen). Elige abajo un servicio en la nube y escribe la clave, o actualiza DSH.',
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
  missingFields: 'Manque : {fields}',
  listSeparator: ', ',
  secretSet: 'Défini (masqué ; saisir à nouveau pour remplacer)',
  secretUnset: 'Non défini',
  save: 'Enregistrer',
  saving: 'Enregistrement…',
  saved: 'Enregistré',
  saveFailed: "Échec de l'enregistrement : {message}",
  noProviders: "Aucun service vocal disponible. Configurez-en un ci-dessous.",
  noServiceTitle: 'Aucun service vocal disponible pour le moment',
  noServiceBody: "Le bouton vocal n'apparaîtra pas sur le téléphone. Configurez n'importe lequel des services ci-dessous et il fonctionnera dès votre retour.",
  hostHint: "L'hôte dispose de la reconnaissance vocale ; aucune configuration nécessaire (connexion DeepSeek ou SenseVoice local).",
  hostMissing: "L'hôte de cet ordinateur n'a pas encore la reconnaissance vocale (seules les versions récentes de DSH l'incluent). Choisissez un service cloud ci-dessous et saisissez la clé, ou mettez DSH à jour.",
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
  missingFields: 'Falta: {fields}',
  listSeparator: ', ',
  secretSet: 'Definido (oculto; escreva de novo para substituir)',
  secretUnset: 'Não definido',
  save: 'Guardar',
  saving: 'A guardar…',
  saved: 'Guardado',
  saveFailed: 'Falha ao guardar: {message}',
  noProviders: 'Ainda não há nenhum serviço de voz disponível. Configure um abaixo.',
  noServiceTitle: 'Agora não há nenhum serviço de voz disponível',
  noServiceBody: 'O botão de voz não vai aparecer no telefone. Configure qualquer um abaixo e ele funciona quando voltar.',
  hostHint: 'O anfitrião tem reconhecimento de voz instalado; não é preciso configurar (sessão DeepSeek ou SenseVoice local).',
  hostMissing: 'O anfitrião deste computador ainda não tem reconhecimento de voz instalado (só as versões novas do DSH o incluem). Escolha abaixo um serviço na nuvem e introduza a chave, ou atualize o DSH.',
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
  enable: 'Включить ввод',
  enableHint: 'Если выключено, на телефоне нет кнопки голоса, а API распознавания отклоняет запросы.',
  providers: 'Сервисы',
  defaultTag: 'По умолчанию',
  setDefault: 'По умолчанию',
  available: 'Доступен',
  unconfigured: 'Не настроен',
  unavailable: 'Недоступен',
  configure: 'Настроить',
  missingFields: 'Не хватает: {fields}',
  listSeparator: ', ',
  secretSet: 'Задан (скрыт; введите новый)',
  secretUnset: 'Не задан',
  save: 'Сохранить',
  saving: 'Сохранение…',
  saved: 'Сохранено',
  saveFailed: 'Не удалось сохранить: {message}',
  noProviders: 'Пока нет доступных сервисов распознавания. Настройте один ниже.',
  noServiceTitle: 'Сейчас нет ни одного доступного сервиса распознавания',
  noServiceBody: 'Кнопка голоса на телефоне не появится. Настройте любой сервис ниже — и она заработает, когда вернётесь.',
  hostHint: 'На хосте установлено распознавание речи; настройка не нужна (вход DeepSeek или локальный SenseVoice).',
  hostMissing: 'На хосте этого компьютера распознавание речи ещё не установлено (оно есть только в новых версиях DSH). Выберите ниже облачный сервис и введите ключ или обновите DSH.',
  limits: 'Лимиты',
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
  missingFields: 'Eksik: {fields}',
  listSeparator: ', ',
  secretSet: 'Ayarlı (gizli; değiştirmek için yeniden girin)',
  secretUnset: 'Ayarlı değil',
  save: 'Kaydet',
  saving: 'Kaydediliyor…',
  saved: 'Kaydedildi',
  saveFailed: 'Kaydedilemedi: {message}',
  noProviders: 'Henüz kullanılabilir ses hizmeti yok. Aşağıdan birini yapılandırın.',
  noServiceTitle: 'Şu anda kullanılabilir bir ses hizmeti yok',
  noServiceBody: 'Telefonda ses düğmesi görünmez. Aşağıdan herhangi birini yapılandırın, geri döndüğünüzde çalışır.',
  hostHint: 'Ana makinede ses tanıma kurulu; yapılandırma gerekmez (DeepSeek oturumu veya yerel SenseVoice).',
  hostMissing: 'Bu bilgisayarın ana makinesinde ses tanıma henüz kurulu değil (yalnızca yeni DSH sürümlerinde var). Aşağıdan bir bulut hizmeti seçip anahtarı girin ya da DSH’yi güncelleyin.',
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
  ru: ['Ключевые слова', 'Без ключевых'],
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
