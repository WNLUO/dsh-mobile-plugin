<!-- README на русском. 2026-12-14: по одной ссылке на платформу, Android ведёт на страницу загрузки, добавлена ссылка HarmonyOS. 2026-12-10: первый русский README; ссылки те же, что в README.md и EN-README.md. -->
<h3 align="center">AI-HUB — плагин для телефона</h3>

<p align="center">
  <img src="assets/banner.jpg" alt="AI-HUB: сессии DeepSeek Harness на телефоне и планшете" width="760">
</p>

<p align="center">
  <a href="https://ai-hub.wnluo.com/ru/"><img alt="Сайт" src="https://img.shields.io/badge/{{SECRET_pgq2mznv}}?style=for-the-badge"></a>
  <a href="https://ai-hub.wnluo.com/android/"><img alt="Android" src="https://img.shields.io/badge/Android-APK-3DDC84?style=for-the-badge&logo=android&logoColor=white"></a>
  <a href="https://ai-hub.wnluo.com/ios"><img alt="App Store" src="https://img.shields.io/badge/App_Store-black?style=for-the-badge&logo=appstore&logoColor=white"></a>
  <a href="https://appgallery.huawei.com/link/invite-test-wap?taskId=228aa1b53fec105702e4755965526891&invitationCode=4ZQHYpe13dG"><img alt="HarmonyOS beta" src="https://img.shields.io/badge/HarmonyOS_Beta-Download-C7000B?style=for-the-badge&logo=huawei&logoColor=white"></a>
  <a href="https://www.npmjs.com/package/dsh-mobile-plugin"><img alt="npm" src="https://img.shields.io/npm/v/dsh-mobile-plugin?style=flat-square"></a>
  <a href="README.md"><img alt="中文" src="https://img.shields.io/badge/README-%E4%B8%AD%E6%96%87-2f81f7?style=flat-square"></a>
  <a href="EN-README.md"><img alt="English" src="https://img.shields.io/badge/README-English-999999?style=flat-square"></a>
</p>

<p align="center">DeepSeek Harness с телефона</p>

**Это плагин для DeepSeek Harness.** Он ставится на компьютер и открывает мобильному приложению доступ к вашему Harness: сессии, чат, согласования, файлы рабочей области. Ничего не уходит в чужое облако — агент работает там же, где работал.

Приложение подключается к **вашему собственному** DeepSeek Harness. Не к сервису, не к чужому серверу.

## Что можно делать с телефона

- **Сессии.** Список по компьютерам и проектам, потоковые ответы, вызовы инструментов в реальном времени. Можно продолжить диалог, ответить на вопрос агента или вмешаться в работу.
- **Согласования и вопросы.** Те же карточки, что на компьютере: запросы прав, один или несколько вариантов, свой ответ.
- **Файлы.** Просмотр рабочей области, чтение файлов, отправка файла с телефона на компьютер.
- **Git.** Статус, diff, индексация, коммит, push, переключение ветки.
- **Плагины и модели.** Поиск и установка плагинов, смена модели, локальные каналы.
- **Расписания и подагенты.** Задачи по времени, просмотр и остановка подагентов.
- **Несколько компьютеров** в одном приложении.

## Установка

1. На компьютере: DeepSeek Harness → **Настройки → Плагины** → найдите `dsh-mobile-plugin` и установите.
2. Откройте панель плагина и сгенерируйте QR-код сопряжения.
3. На телефоне: **AI-HUB → Добавить устройство** → отсканируйте код.

Соединение бывает двух видов: по локальной сети (телефон и компьютер в одной сети, трафик никуда не уходит) или через транзитный сервер, который вы разворачиваете сами. Компьютеру не нужен публичный IP.

Нужен Node.js 20+ и работающий DeepSeek Harness на компьютере.

## Ссылки

- Сайт: [ai-hub.wnluo.com](https://ai-hub.wnluo.com/ru/)
- Исходники: [github.com/WNLUO/dsh-mobile-plugin](https://github.com/WNLUO/dsh-mobile-plugin)
- Приватность: [PRIVACY.md](PRIVACY.md)
- Поддержка: [SUPPORT.md](SUPPORT.md)

AI-HUB — независимый проект сообщества. Он не связан с DeepSeek, не является её продуктом и не имеет с ней соглашений.
