# Android VPN-модуль CyberVPN

## Архитектура

`modules/cybervpn-vpn` — локальный Expo-модуль только для Android. `CyberVpnModule` открывает системный диалог `VpnService.prepare()`, передаёт выбранную ссылку `hy2://` в foreground-сервис и сообщает JS фактическое состояние из системного хранилища. `CyberVpnService` создаёт TUN через `VpnService.Builder`, применяет IPv4 default route, IPv6 default route при включённом IPv6 и DNS-адреса Hysteria; защищает сокеты ядра через `VpnService.protect(fd)`. Состояние «подключено» устанавливается только после успешного старта клиента Hysteria.

Hysteria URI разбирается нативным парсером Bedlam (`parseHysteriaUri`); исходный URI не передаётся в shell и не сохраняется приложением дополнительно. Конфигурации остаются в существующем локальном кэше репозитория, который уже использует приложение.

## Приватность и обход доменов

Адреса TUN `172.19.0.1` и `fdfe:dcba:9876::1` — внутренние адреса виртуального интерфейса, а не публичный адрес VPN-выхода. `VpnService.protect(fd)` защищает сокеты самого Hysteria-клиента от попадания в собственный туннель; это не скрывает факт VPN от других Android-приложений. Приложения могут определить VPN-транспорт средствами Android, а внешний сервис увидит публичный IP выхода, если приложение обратится к нему через туннель и запросит этот адрес.

При активном профиле маршруты `0.0.0.0/0` и `::/0` направляют весь IPv4- и IPv6-трафик через VPN. Внизу экрана есть выключенный по умолчанию переключатель `NoToVPN`, раздельные редактируемые списки доменных зон и сайтов, а также opt-in действие добавления 287 активных country-code TLD IANA (включая территории и IDN). Зоны `.ru`, `.kz`, `.eu` и официальный российский сайт-лист являются стартовыми настройками, но не включают NoToVPN автоматически. Изменение включённого списка вызывает `HysteriaClientImpl.updateTun()` и заменяет TUN-конфигурацию без нового QUIC-подключения. Отказ обновления считается ошибкой и завершает туннель, чтобы экран не сообщал об успешно применённых исключениях. Общий лимит — 400 правил.

Go-ядро нормализует имена через IDNA. Запись `.ru` либо `*.ru` совпадает с `example.ru` и его поддоменами, но не с `notru` или `example.rust`; запись без начальной точки остаётся точным совпадением. DNS-запросы выбранных имён отправляются через Direct DNS: DNS активной физической сети, Android Private DNS по DoT при доступном имени сервера либо зашифрованный Cloudflare DoH fallback. Если прямой DNS не настроен или не отвечает, ядро возвращает SERVFAIL и не переключает выбранное имя на DNS через Hysteria. A/AAAA и CNAME-ответы дают ограниченные TTL записи IP; только потоки к свежим IP из реестра направляются protected/direct TCP/UDP, остальные остаются в Hysteria.

Обычный DNS настраивается на экране отдельно: UDP, TCP, DoT или DoH и от 1 до 8 upstream-адресов. Настройки проверяются JS и Kotlin, передаются Expo bridge в Android foreground service и задаются через `TunConfig.dns`; Kotlin wire-конвертер отправляет Go-ядру транспорт, список upstream и on-TUN listen-адреса. Go выполняет последовательный staggered failover и может временно предпочесть upstream, который ответил. Для обычного DNS нет скрытого прямого физического fallback. При подключённом туннеле экран сохраняет DNS-настройку для следующего переподключения.

Это DNS-aware IP routing, а не точный доменный firewall. Совместно используемый CDN-IP может временно идти напрямую и для других доменов до истечения DNS lease; приложение с собственным DoH/DoT, зашифрованным DNS или кешированным IP может не раскрыть имя VPN-модулю. Провайдер Direct DNS видит выбранные DNS-запросы. Подтверждение реального Android-туннеля и маршрутов требует native build и проверки на устройстве.

## Исходники и версии

- Bedlam Android API: `https://github.com/0xSVV/Bedlam`, commit `3d914e9b131d2d82329f82f121dbc2701a0bca56`.
- Apernet Hysteria upstream: `https://github.com/apernet/hysteria`, pinned commit `c2b181e0b0e72b077e4b0b7297735af14d1f9929`.
- Документация Hysteria по интеграции сторонних приложений: `https://v2.hysteria.network/docs/getting-started/3rd-party-apps/`.
- Лицензия и уведомления: [`../LICENSE`](../LICENSE), [`../THIRD_PARTY.md`](../THIRD_PARTY.md).

## Сборочная среда

Android minSdk поднят до 29. Gradle `preBuild` вызывает `buildHysteriaAar`, который при необходимости загружает Go `1.26.8`, подготавливает pinned Hysteria source tree и выполняет gomobile bind для `arm64-v8a` и `armeabi-v7a`. Ожидаются переменные `ANDROID_HOME` или `ANDROID_SDK_ROOT` и `ANDROID_NDK_HOME` (если NDK не указан явно, скрипт ищет самую новую side-by-side версию в `$ANDROID_HOME/ndk`). AAR является генерируемым файлом и исключён из Git.

## Ограничение подтверждения

Cloud Sandbox не содержит Android SDK/NDK, Go, ADB, эмулятора или подключённого Android-устройства. На этой стадии не выполнены native Gradle build, выдача Android permission в реальном системном диалоге, подключение к рабочему серверу и проверка маршрутизации реального пользовательского трафика. Не заявляйте, что APK уже собран или сквозной туннель подтверждён, пока Android-сборка и устройство не проверены.


## Сверка DNS-модели с hy2tui

README проекта [sociocyber1/hy2tui](https://github.com/sociocyber1/hy2tui) описывает отдельный список пользовательских DNS-серверов, применяемый внутри туннеля, с приоритетом, проверкой скорости и live-update; для доменов NoToVPN там отдельно указан `direct_dns`. README также описывает быстрый выбор ответа: сначала основной резолвер, затем остальные с интервалом 300 мс; побеждает первый ответ. Это использовано как архитектурный ориентир, а не как гарантия измеренной скорости на сети CyberVPN.

## DNS visibility and selected approach

Android routes the configured VPN DNS server through the VPN interface when a full-device route is installed. CyberVPN's Go DNS upstream uses the Hysteria client to exchange DNS with the selected recursive resolver; the upstream packets therefore travel inside the Hysteria connection rather than as local port-53 traffic. For the ISP/TSPU on the access link, this hides DNS message contents without adding a second outer protocol. It does not hide that the device is communicating with a VPN endpoint, and it cannot hide domain names exposed by TLS SNI, IP destinations, app-level DoH/DoT outside the TUN, or DNS handled before entering the VPN. DoH/DoT provide encryption to their resolver but do not by themselves hide the resolver IP, connection timing, or VPN metadata; in this client they are not selected as the outer camouflage layer.

The app should therefore present a simple choice of public recursive resolver while keeping DNS-over-UDP as an internal Go-to-resolver transport that is itself carried over Hysteria. This is not a guarantee against active DPI classification or blocking of Hysteria endpoints. Resolver privacy and filtering policy remain provider-dependent.

References: Android `VpnService.Builder.addDnsServer` and routes: https://developer.android.com/reference/android/net/VpnService.Builder ; DoH security properties and limits: https://datatracker.ietf.org/doc/html/rfc8484

### IP country label

Country metadata uses HTTPS ipwho.is with only the VPN endpoint IP, not its key or USER_ID. DNS hostname resolution happens on the backend. Results are approximate, cached and optional: lookup failure must not gate connecting. Official contract: https://ipwhois.io/documentation (checked 2026-12-05); free tier states 1,000 requests/day and commercial use allowed. No claim that IP geolocation proves physical server location.
