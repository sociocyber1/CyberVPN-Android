# CyberVPN for Android

CyberVPN is an Android VPN client built with Expo/React Native and a native Android `VpnService`. It uses the Hysteria2 protocol and is intended to stay small and straightforward: choose a server, approve Android's VPN prompt, and connect.

<p align="center">
  <img src="docs/images/app-icon.png" alt="CyberVPN app icon" width="112" />
</p>
<p align="center"><strong>Personal Hysteria2 keys · app exclusions · simple DNS and routing</strong></p>

### Screenshots — Web Preview

These are mobile-sized captures of the **Web Preview**, not screenshots from an installed Android device. All three PNG files use the same 390 × 844 px dimensions. Preview has no loaded server list in this environment; it does not demonstrate VPN connectivity, camera scanning, Android firewall behavior, or live tunnel flows. These older captures predate the new app-exclusions screen. Current native screenshots are replaced only after a successful emulator test, not fabricated from Preview.

| VPN | Firewall | Connections |
|---|---|---|
| ![VPN screen — Web Preview, disconnected](docs/images/home-web-preview.png) | ![Firewall screen — Web Preview; app list unavailable in web mode](docs/images/firewall-web-preview.png) | ![Connections screen — Web Preview, tunnel disconnected](docs/images/connections-web-preview.png) |

## Interface demo

[![CyberVPN interface demo](docs/videos/cybervpn-ui-demo.gif)](docs/videos/cybervpn-ui-demo.mp4)

This short clip uses screenshots from the mobile Preview to show the VPN, Firewall, and Connections screens. It demonstrates interface layout only: VPN is disconnected in Preview, Firewall app blocking depends on Android Lockdown, and live connection monitoring requires the installed Android build.

## Download and install

1. Open the [latest GitHub Release](https://github.com/sociocyber1/CyberVPN-Android/releases/latest) and download **`CyberVPN.apk`** when it is attached to the release.
2. On the Android device, open the downloaded APK. If Android asks, allow the browser or file manager to install unknown apps, then retry the installer.
3. Open CyberVPN and wait for a personal key, or paste/scan your own Hysteria2 key. It appears in the server list independently of the public README. Choose it and tap **Подключиться к VPN** (Connect to VPN).
4. Accept Android's system VPN connection request. Android displays the active VPN key/status icon while the tunnel is running.

CyberVPN targets **Android 10 / API 29 or later**. The native Hysteria2 core is built for `arm64-v8a` and `armeabi-v7a`. This project distributes APKs through GitHub Releases; it is not currently listed in Google Play.

To upgrade, install the APK from the newer release over the existing copy. If Android reports a signature conflict, do not uninstall immediately if you need the app's local settings; contact the maintainer with the exact message. Release APKs must be signed consistently for in-place upgrades, so signing-key continuity is important for future builds.

## What the app does

### System language

The interface follows the device's language preferences: **English and Russian** are available, with **English as the fallback** when no supported language is selected. Navigation, VPN controls, app exclusions, DNS/NoToVPN settings, dialogs and Android VPN notifications use localized text. Android 13+ also exposes the supported app languages in system settings. More translations can be added to `lib/i18n/` without changing VPN configuration, keys or saved settings. Other languages are not translated yet.

### VPN connection and server configuration

- Connects through Android's native `VpnService`; the Go core is built from a pinned Hysteria2 source revision.
- Downloads `hy2://` and `hysteria2://` server URIs from the configured [sociocyber1/txt README](https://github.com/sociocyber1/txt/blob/main/README.md) when the app starts and keeps a local cache for fallback when refreshing fails.
- Shows the connection state reported by the Android service rather than assuming a tap succeeded.
- Requests VPN consent through Android's system dialog; the user can disconnect from the app at any time except when Android lockdown policy requires an active always-on VPN.
- On Android, creates a random per-install `USER_ID`, stored in Android SecureStore, and requests a client key through the CyberVPN backend. The only currently enabled issuer is HTTPS `api.sociocyber.site`. Future `api-s1`, `api-s2`, `api-s3.sociocyber.site` are disabled until deployed; server-side `CYBERVPN_PROVISIONING_SERVERS=primary,s1,s2,s3` can explicitly enable ordered fallback later, only when those servers are ready. Unset/empty defaults to `primary` only; invalid entries fail closed. It stores the issuer with the key and sends recreate only there; if unavailable, it creates an account on another server (databases are independent). The upstream `X-API-Key` stays server-side and is not packaged in the APK.
- Stores key, origin and issuer together in SecureStore. Paste/scan a key or use **Пересоздать ключ** for a personal key; displayed QR data is generated locally. Imported keys are not automatically replaced on errors. Choosing a public server does not silently substitute the personal key.
- While a connected Android session actively transfers bytes, the app measures Hysteria2's native cumulative byte counters. If incoming speed stays below 50 KiB/s for 20 seconds while traffic is still moving, it requests a replacement key and asks the native service to drain and reconnect the tunnel. Idle time is excluded; automatic key refresh is throttled to avoid a repeated failure loop. An accepted personal session error or sustained reconnecting for 25 seconds permits one guarded refresh when a physical Internet-capable network is present. Disconnect/import/new connect cancels stale reconnect continuations.
- Create/recreate HTTPS responses were checked with a separate test USER_ID. This is an API check, not an Android VPN test. Production API deployment and emulator evidence are checked separately before release.

The server card shows approximate IP-based country when available. Lookup failure never prevents connecting; only endpoint IP metadata is sent to the geolocation provider, not a VPN key or USER_ID.

**Protocols:** the current native core supports Hysteria2. The UI heading mentions AnyTLS, but AnyTLS connections are not supported until a separate compatible core is integrated.

### DNS settings

Choose Google Public DNS, Cloudflare, Quad9, OpenDNS, DNS.SB, DNS4EU Unfiltered or AdGuard Default, or save one/two custom IPv4/IPv6 resolver IPs. DNS4EU Unfiltered still applies court-ordered blocks; AdGuard Default filters ads/tracking/phishing. The Go resolver sends ordinary DNS requests to the selected resolver inside the encrypted Hysteria tunnel; the access provider can see the VPN connection and its endpoint, but not the DNS message contents carried inside that tunnel. This does not hide other metadata or guarantee that a VPN endpoint cannot be classified or blocked. DNS provider policies differ.

### NoToVPN domain and site exclusions

NoToVPN is **off by default** and contains only an editable list of sites, not country-code zones. The initial suggestions are `vk.ru`, `mail.ru`, `yandex.ru`, `ozon.ru`, `wildberries.ru`, `market.yandex.ru`, `megamarket.ru`, and `aliexpress.ru`. Suggestions do not activate the feature by themselves. A leading dot includes the root domain and its subdomains.

Rules support exact host names and explicit subdomain matching. The total rule limit is 400 sites. NoToVPN is DNS-aware IP routing, **not** a strict per-domain firewall: shared CDN addresses may temporarily affect other domains, and applications using their own encrypted DNS or cached IPs may bypass hostname-based decisions. Directly routed excluded traffic does not use the Hysteria tunnel.

### Applications outside VPN

The **Приложения** screen lists launchable Android apps with their icons, search and a select-all action for the visible results. Enable an app's switch to exclude it from VPN. Save changes while disconnected; the next connection applies them. Longer hints are collapsed under **Подробнее**.

Excluded apps use the ordinary network and expose its public IP. This is not network blocking. Android **Block connections without VPN** prevents excluded apps from using direct traffic, so the app rejects that incompatible setup rather than claiming it works. Legacy firewall controls are no longer on the main screen; an explicit action can clear older saved blocking rules.

### Live connections

The Connections screen displays newly observed TCP/UDP flows through the VPN's TUN interface, with destination IP/port, age, and an application label when Android can resolve the owning UID. It is a short-lived view (up to about 60 seconds), not a complete list of every socket or every packet on the device. Some flows have no attributable application. The older flow-block action, where available, remains dependent on Android lockdown and is separate from app exclusions.

## Privacy and limitations

- Android and other apps may be able to detect that a VPN transport is active; CyberVPN does not hide the VPN from the operating system.
- Services reached through the tunnel can observe the VPN server's exit IP. Direct NoToVPN traffic and apps excluded from VPN use the ordinary network instead.
- The server configuration source and the selected DNS providers receive the requests needed to provide those services. Review their own policies if this matters for your use.
- DNS-derived routing can be imprecise for shared CDNs, encrypted DNS, and cached addresses. Do not treat it as a security boundary or a guarantee that every request for a domain uses one route.
- VPN operation depends on the selected server, network and Android device. A successful installation does not certify reachability from every country, ISP or mobile network.

## Release builds

The [Android release workflow](.github/workflows/android-release.yml) runs when a GitHub Release is published and can also be started manually. It generates the native Android project, builds the Hysteria2 Go AAR and release APK, and calculates a SHA-256 checksum. To build the selected branch without changing a release, run **Actions → Android release APK → Run workflow** and leave `tag_name` blank. To build the selected branch and replace the APK/checksum on an existing release, enter that release's tag (for example, `v1.0.4`); this does not publish a draft release.

CI requires a persistent Android PKCS#12 signing keystore. Configure these repository secrets under **Settings → Secrets and variables → Actions**: `CYBERVPN_RELEASE_KEYSTORE_BASE64` (base64-encoded `.p12` file), `CYBERVPN_RELEASE_KEYSTORE_PASSWORD`, `CYBERVPN_RELEASE_KEY_ALIAS`, and `CYBERVPN_RELEASE_KEY_PASSWORD`. The workflow decodes the keystore into the temporary runner directory and fails rather than silently signing with a debug key if any secret is missing. Never commit the keystore, its passwords, or its base64 data. A local build without the release environment variables continues to use the Android debug key and is not suitable for distribution or in-place updates.

## Build locally

A native build requires Node.js, pnpm 9.12.0, JDK 21, Android SDK/NDK, and a Go toolchain. The Gradle `preBuild` task runs `modules/cybervpn-vpn/android/build-hysteria-aar.sh`, which downloads the pinned Go toolchain and Hysteria source as needed and uses `gomobile` to create the native AAR. The Android module requires NDK side-by-side and `ANDROID_HOME` or `ANDROID_SDK_ROOT`.

```bash
pnpm install --frozen-lockfile
pnpm exec expo prebuild --platform android --no-install
cd android
./gradlew assembleRelease
```

The APK is written to `android/app/build/outputs/apk/release/app-release.apk`. A TypeScript check or web Preview does not replace a native Gradle build or a real-device VPN test.

## Future F-Droid publication

English/Russian store descriptions and the existing launcher icon are prepared in [`fastlane/metadata/android/`](fastlane/metadata/android/). CyberVPN has **not been submitted to F-Droid**. The current Android dependency graph includes Google ML Kit/GMS camera scanning and Firebase messaging; a free-software build variant, independent unsigned build and dependency/license checks are still needed. See the [F-Droid preparation guide](docs/f-droid.md) for concrete blockers and the later submission steps. Old Web Preview screenshots are not used as native store screenshots.

## Repository layout

- `app/`, `components/`, `lib/` — Expo screens and application logic.
- `modules/cybervpn-vpn/` — Expo bridge, Android service, and Go/Hysteria2 core integration.
- `docs/` — Android integration notes, routing sources, and interface preview assets.
- `.github/workflows/android-release.yml` — release APK automation.

## License

CyberVPN is distributed under GPL-3.0. See [`LICENSE`](LICENSE) and [`THIRD_PARTY.md`](THIRD_PARTY.md) for license and third-party notices. The bundled Latin Modern Sans typeface has its own included GUST Font License in [`assets/fonts/GUST-FONT-LICENSE.txt`](assets/fonts/GUST-FONT-LICENSE.txt).

## Current validation status

Connection selection/provisioning, DNS provider migration, NoToVPN and source-level native DNS behavior have automated regression tests. Android emulator checks are run by the nonpublishing `Android emulator check` workflow; a green build alone is not a runtime VPN test. Do not label a new release operational until its emulator connection and actual tunnel traffic checks pass. The public backend URL is built into release metadata; upstream API credentials remain server-side.

**API check (2026-12-05):** `api.sociocyber.site` has working HTTPS. A separate test USER_ID received a key with create (HTTP 200, 2.21s), then a different key with recreate (HTTP 200, 2.57s). The future s1/s2/s3 domains had no deployed servers and failed TLS; they are not queried by default. Native provisioning uses a physical-network-bound HTTPS request so a broken TUN is not its default route; this still needs Android/Lockdown verification. Backend publication and emulator release gate are separate from this upstream API check.

The repaired local proxy also returned create/recreate HTTP 200 (2.11s / 1.09s), preserving issuer `primary`; the recreated key differed. This confirms the proxy/API path, not a published backend or native APK test.

**Published API check (2026-12-05):** the repaired backend was deployed from checkpoint `882e494`. Public HTTPS create/recreate both returned HTTP 200 (0.87s / 0.17s), preserved issuer `primary` / `api.sociocyber.site`, returned valid Hysteria2 keys and changed the key on recreate. Keys and test USER_ID were not retained in the evidence. Source checks after localization: 362 tests passed, 1 skipped; TypeScript and lint passed. Android runtime and APK-release checks remain separate gates.

**Native build (2026-12-05):** [run 47495176777](https://github.com/sociocyber1/CyberVPN-Android/actions/runs/47495176777) successfully generated Android, built the Go AAR and signed emulator APK, and verified x86_64 libraries, signature and checksums. The API 29/35 runtime jobs stopped before launching Android because their Ubuntu 26.04 runners lacked usable KVM. This is not a passed VPN test. The workflow now pins emulator runners to Ubuntu 24.04, validates KVM VM creation, and can retry only emulator checks using a verified prior build artifact and its exact source revision.

**Emulator retry (2026-12-05):** [run 47496774740](https://github.com/sociocyber1/CyberVPN-Android/actions/runs/47496774740) passed KVM, booted Android and installed the signed APK on API 29/35. API 29 reached Home but the test expected the wrong English tab label; API 35 could not obtain a usable initial UI snapshot in time. Neither job reached the VPN traffic checks. The harness now uses the actual **Apps** label and a separate SDK-only accessibility snapshot without waiting for animation idle. Retries use current harness code, record the original APK source separately, and reject reuse if application/native/dependency inputs changed. These corrections still require a real emulator run; no new public APK release is approved by these results alone.

**Emulator retry (2026-12-05):** [run 47501501853](https://github.com/sociocyber1/CyberVPN-Android/actions/runs/47501501853) verified the signed APK checksum and rebuilt both SDK-only probes; KVM, Android boot, install, and launch also succeeded. API 29 displayed Home/navigation, but the hierarchy result was not accepted; API 35 did not yield the initial Home hierarchy within the UI wait. Neither job reached key provisioning or VPN traffic checks. A later nonpublishing retry is recorded below.

**Emulator retry (2026-12-05):** [run 47501993819](https://github.com/sociocyber1/CyberVPN-Android/actions/runs/47501993819) passed first-launch personal-key creation, picker selection, exactly one Android VPN-consent prompt, native foreground VPN status, and a TLS-verified HTTPS request explicitly bound to the VPN network with bidirectional traffic on the same TUN interface on both API 29 and API 35. The API 29 job timed out waiting for the successful manual-recreate notice. API 35 stopped on one explicit failed instrumentation result immediately after recreate; later safe UI booleans showed the success notice, but no post-recreate traffic check ran.

**Emulator retry (2026-12-05):** [run 47502924369](https://github.com/sociocyber1/CyberVPN-Android/actions/runs/47502924369) completed the full scenario on API 35: fresh personal key, picker, one system consent, native VPN service, two TLS-verified HTTPS requests bound to VPN, and bidirectional byte growth on `tun0` both before and after recreate; recreate kept the personal server selectable. API 29 again passed the first connection and VPN-bound HTTPS/TUN check but timed out waiting for the recreate-success notice. Its last allowlisted UI state showed the app and recreate button, with no known provisioning error marker; no reason has yet been established. The full cross-version gate remains closed until API 29's recreate is confirmed and the second tunnel transfer passes. A subsequent harness iteration records only numeric instrumentation codes and fixed-label booleans, and differentiates visible from off-screen notice text; it does not allow a failed or partial result to count as success. No public APK Release is approved by these results.
