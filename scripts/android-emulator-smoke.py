#!/usr/bin/env python3
"""Finite smoke check of a *real installed APK*, not Expo Go or a mocked UI.

Requires only Python's standard library and Android platform-tools (adb).
Fresh app data creates one provider account per emulator run. The test never
reads app storage, opens QR/import views, or exports a key/URI. UI dumps and raw
logcat remain in memory; artifacts contain only allowlisted observations and
privacy-filtered logcat. Screenshot capture is refused on credential/error/QR
views. --self-test exercises helpers only and is NOT an emulator test.
"""

import argparse
import json
import os
import re
import signal
import subprocess
import sys
import tempfile
import time
import xml.etree.ElementTree as ET
from pathlib import Path
from zipfile import ZipFile

PACKAGE = "space.manus.cybervpn.t076893508326462"
PROBE_PACKAGE = "space.manus.cybervpn.smokeprobe"
HIERARCHY_PACKAGE = "space.manus.cybervpn.hierarchyprobe"
CONNECT = "Подключить VPN"
DISCONNECT = "Отключить VPN"
CONNECTED = "ПОДКЛЮЧЕНО"
DISCONNECTED = "ОТКЛЮЧЕНО"
PERSONAL = "Персональный сервер"
RECREATE = "Пересоздать ключ"
PICKER = "Выбрать конфигурацию сервера"
NOTICE = "Персональный ключ обновлён"
SAFE_LABELS = (
    CONNECT, DISCONNECT, CONNECTED, DISCONNECTED, PERSONAL, RECREATE,
    "Получить ключ", "Выбор конфигурации", "Туннель Hysteria2 активен",
    "ПОДКЛЮЧЕНИЕ", "ВОССТАНОВЛЕНИЕ", "ОТКЛЮЧЕНИЕ", "ОШИБКА",
    "Персональный ключ получен и добавлен в список серверов.", NOTICE,
    "Создаём замену персонального ключа…",
)
PROVISION_ERRORS = {
    "network_error": ("Не удалось связаться с сервером выдачи ключей.",),
    "request_timeout": ("Сервер выдачи ключей не ответил за 35 секунд.",),
    "http_error": ("Не удалось получить ключ клиента (HTTP ",),
    "server_unavailable": ("Сервер выдачи ключей не настроен.",),
    "recent_request": ("Запрос ключа уже выполняется или был отправлен недавно.", "Повторный запрос доступен через "),
    "invalid_response": ("Сервер вернул некорректный ключ Hysteria2.", "Сервер вернул неизвестный источник ключа."),
}
# Includes encoded/escaped URL separators and auth fields; never export a URI.
SENSITIVE = re.compile(
    r"(?:[a-z][a-z0-9+.-]*\s*:\s*(?:[/\\]\s*){2}\S+"
    r"|(?:hy2|hysteria2|https?)%3a|(?:hy2|hysteria2|https?)\\u003a"
    r"|\b(?:authorization|bearer|password|passwd|token|secret|auth)\b\s*[:= ]\s*\S+)",
    re.IGNORECASE,
)
BOUNDS = re.compile(r"\[(\d+),(\d+)\]\[(\d+),(\d+)\]")

# Known UI-copy aliases only. Keep original text alongside each alias so privacy
# guards continue checking the real device text, never just a normalized copy.
ENGLISH_UI_ALIASES = {
    "Connect VPN": CONNECT,
    "Disconnect VPN": DISCONNECT,
    "CONNECTED": CONNECTED,
    "DISCONNECTED": DISCONNECTED,
    "CONNECTING": "ПОДКЛЮЧЕНИЕ",
    "RECONNECTING": "ВОССТАНОВЛЕНИЕ",
    "DISCONNECTING": "ОТКЛЮЧЕНИЕ",
    "ERROR": "ОШИБКА",
    "Personal server": PERSONAL,
    "Recreate key": RECREATE,
    "Get key": "Получить ключ",
    "Choose a server configuration": PICKER,
    "Choose a configuration": "Выбор конфигурации",
    "Hysteria2 tunnel is active": "Туннель Hysteria2 активен",
    "Your personal key has been received and added to the server list.": "Персональный ключ получен и добавлен в список серверов.",
    "Your personal key has been refreshed": NOTICE,
    "and is available in the server list.": "и доступен в списке серверов.",
    "Creating a replacement personal key…": "Создаём замену персонального ключа…",
    "key saved": "ключ сохранён",
    "Hysteria2 QR key": "QR-ключ Hysteria2",
    "Close scanner": "Закрыть сканер",
    "Could not": "Не удалось",
}


def build_probe(sdk, output):
    """CI ONLY: build a tiny SDK-only Activity, with no downloaded dependencies.

    A fresh TLS-verified, uncached request is explicitly bound to the active VPN
    Network. Its UI reveals a fixed success/error marker, never a URL/key/body.
    The test key is ephemeral and unrelated to CyberVPN's persistent signer.
    """
    if os.environ.get('GITHUB_ACTIONS') != 'true':
        raise SmokeFailure('The HTTPS probe may only be built in GitHub Actions, not the sandbox.')
    sdk, output = Path(sdk), Path(output)
    output.mkdir(parents=True, exist_ok=True)
    tool_dirs = sorted((sdk / 'build-tools').glob('*'),
                       key=lambda p: tuple(int(n) for n in re.findall(r'\d+', p.name)))
    platforms = sorted((sdk / 'platforms').glob('android-*'),
                       key=lambda p: tuple(int(n) for n in re.findall(r'\d+', p.name)))
    if not tool_dirs or not platforms:
        raise SmokeFailure('Android build-tools/platforms are required to build the HTTPS probe in CI.')
    tools, android_jar = tool_dirs[-1], platforms[-1] / 'android.jar'
    started = time.monotonic()
    def run(*command):
        remaining = 120 - (time.monotonic() - started)
        if remaining <= 0:
            raise SmokeFailure('HTTPS probe build deadline exceeded.')
        try:
            subprocess.run(list(map(str, command)), check=True, timeout=min(60, remaining),
                           stdout=subprocess.PIPE, stderr=subprocess.PIPE)
        except subprocess.CalledProcessError as error:
            raw = error.stderr.decode('utf-8', 'replace') if error.stderr else ''
            safe_lines = []
            for line in raw.splitlines():
                line = re.sub(r'/[^\s:]+', '<path>', line)
                if (re.search(r'(?i)(error:|warning:|symbol:|location:|cannot find|does not override|unknown option|invalid flag)', line)
                        and not SENSITIVE.search(line)
                        and not re.search(r'https?://|\b[A-Za-z0-9_-]{32,}\b', line)):
                    safe_lines.append(line[:400])
            detail = '\n'.join(safe_lines[:12])
            message = 'SDK probe build command failed.'
            if detail:
                message += ' Safe compiler diagnostics:\n' + detail
            raise SmokeFailure(message) from None
        except subprocess.TimeoutExpired:
            raise SmokeFailure('SDK probe build command timed out.') from None
    with tempfile.TemporaryDirectory(prefix='cybervpn-https-probe-') as folder:
        temp = Path(folder)
        manifest = temp / 'AndroidManifest.xml'
        manifest.write_text('''<manifest xmlns:android="http://schemas.android.com/apk/res/android" package="space.manus.cybervpn.smokeprobe">
<uses-sdk android:minSdkVersion="29" android:targetSdkVersion="35"/>
<uses-permission android:name="android.permission.INTERNET"/>
<uses-permission android:name="android.permission.ACCESS_NETWORK_STATE"/>
<application android:label="CyberVPN HTTPS Smoke Probe" android:theme="@android:style/Theme.Material.Light.NoActionBar" android:allowBackup="false" android:usesCleartextTraffic="false">
<activity android:name=".ProbeActivity" android:exported="true"><intent-filter><action android:name="android.intent.action.MAIN"/><category android:name="android.intent.category.LAUNCHER"/></intent-filter></activity>
</application></manifest>\n''', encoding='utf-8')
        source = temp / 'ProbeActivity.java'
        source.write_text('''package space.manus.cybervpn.smokeprobe;
import android.app.Activity;
import android.os.Bundle;
import android.net.ConnectivityManager;
import android.net.Network;
import android.net.NetworkCapabilities;
import android.widget.TextView;
import javax.net.ssl.HttpsURLConnection;
import java.net.URL;
import java.io.InputStream;
import java.io.ByteArrayOutputStream;
import java.nio.charset.StandardCharsets;
import java.util.UUID;
public final class ProbeActivity extends Activity {
  private TextView text;
  @Override public void onCreate(Bundle state) {
    super.onCreate(state);
    text = new TextView(this); text.setTextSize(21); text.setPadding(30,70,30,30);
    text.setText("HTTPS_TUN_PENDING"); setContentView(text);
    new Thread(() -> probe()).start();
  }
  private void probe() {
    HttpsURLConnection connection = null;
    try {
      ConnectivityManager manager = (ConnectivityManager)getSystemService(CONNECTIVITY_SERVICE);
      Network network = manager.getActiveNetwork();
      NetworkCapabilities caps = manager.getNetworkCapabilities(network);
      if (network == null || caps == null || !caps.hasTransport(NetworkCapabilities.TRANSPORT_VPN))
        throw new IllegalStateException("VPN_REQUIRED");
      // Bind the HTTP socket and DNS to this VPN Network, not the physical network.
      connection = (HttpsURLConnection)network.openConnection(new URL("https://example.com/?cybervpn_smoke=" + UUID.randomUUID()));
      connection.setConnectTimeout(15000); connection.setReadTimeout(15000);
      connection.setInstanceFollowRedirects(false); connection.setUseCaches(false);
      connection.setRequestProperty("Cache-Control", "no-cache, no-store");
      if (connection.getResponseCode() != 200) throw new IllegalStateException("HTTP_STATUS");
      if (connection.getCipherSuite() == null) throw new IllegalStateException("TLS_REQUIRED");
      ByteArrayOutputStream body = new ByteArrayOutputStream();
      try (InputStream input = connection.getInputStream()) {
        byte[] buffer = new byte[2048]; int n;
        while ((n = input.read(buffer)) != -1) {
          body.write(buffer, 0, n);
          if (body.size() > 32768) throw new IllegalStateException("BODY_LIMIT");
        }
      }
      if (!new String(body.toByteArray(), StandardCharsets.UTF_8).contains("Example Domain"))
        throw new IllegalStateException("BODY_MISMATCH");
      Network after = manager.getActiveNetwork();
      caps = manager.getNetworkCapabilities(after);
      if (!network.equals(after) || caps == null || !caps.hasTransport(NetworkCapabilities.TRANSPORT_VPN))
        throw new IllegalStateException("VPN_CHANGED");
      final int bytes = body.size();
      runOnUiThread(() -> text.setText("HTTPS_TUN_OK\\nVPN-bound TLS verified\\nHTTP 200\\nExample Domain\\nResponse bytes: " + bytes));
    } catch (Exception error) {
      // Never display/log exception messages: they can include URLs or credentials.
      final String kind = error.getClass().getSimpleName();
      runOnUiThread(() -> text.setText("HTTPS_TUN_ERROR\\n" + kind));
    } finally { if (connection != null) connection.disconnect(); }
  }
}\n''', encoding='utf-8')
        classes, dex = temp / 'classes', temp / 'dex'
        classes.mkdir(); dex.mkdir()
        run('javac', '-source', '8', '-target', '8', '-classpath', android_jar,
            '-d', classes, source)
        run(tools / 'd8', '--min-api', '29', '--lib', android_jar, '--output', dex,
            *sorted(classes.rglob('*.class')))
        unsigned, aligned = temp / 'unsigned.apk', temp / 'aligned.apk'
        run(tools / 'aapt', 'package', '-f', '-M', manifest, '-I', android_jar, '-F', unsigned)
        with ZipFile(unsigned, 'a') as archive:
            archive.write(dex / 'classes.dex', 'classes.dex')
        run(tools / 'zipalign', '-f', '4', unsigned, aligned)
        keystore = temp / 'probe.p12'
        run('keytool', '-genkeypair', '-noprompt', '-storetype', 'PKCS12', '-keystore', keystore,
            '-storepass', 'android', '-keypass', 'android', '-alias', 'smoke', '-keyalg', 'RSA',
            '-validity', '7', '-dname', 'CN=Ephemeral CyberVPN HTTPS Probe')
        destination = output / 'CyberVPN-traffic-probe.apk'
        run(tools / 'apksigner', 'sign', '--ks', keystore, '--ks-pass', 'pass:android',
            '--key-pass', 'pass:android', '--out', destination, aligned)
        run(tools / 'apksigner', 'verify', destination)

        # A separate instrumentation package cannot stop the running HTTPS
        # Activity or CyberVPN. Snapshot stdout stays inside Python memory.
        hierarchy_source = temp / 'HierarchyInstrumentation.java'
        hierarchy_source.write_text((Path(__file__).parent / 'android-smoke' / 'HierarchyInstrumentation.java').read_text(), encoding='utf-8')
        hierarchy_manifest_dir = temp / 'hierarchy-manifest'
        hierarchy_manifest_dir.mkdir()
        hierarchy_manifest = hierarchy_manifest_dir / 'AndroidManifest.xml'
        hierarchy_manifest.write_text('''<manifest xmlns:android="http://schemas.android.com/apk/res/android" package="space.manus.cybervpn.hierarchyprobe">
<uses-sdk android:minSdkVersion="29" android:targetSdkVersion="35"/>
<application android:label="CyberVPN CI Hierarchy Probe" android:allowBackup="false"/>
<instrumentation android:name=".HierarchyInstrumentation" android:targetPackage="space.manus.cybervpn.hierarchyprobe" android:functionalTest="true"/>
</manifest>\n''', encoding='utf-8')
        hclasses, hdex = temp / 'hierarchy-classes', temp / 'hierarchy-dex'
        hclasses.mkdir(); hdex.mkdir()
        run('javac', '-source', '8', '-target', '8', '-classpath', android_jar,
            '-d', hclasses, hierarchy_source)
        run(tools / 'd8', '--min-api', '29', '--lib', android_jar, '--output', hdex,
            *sorted(hclasses.rglob('*.class')))
        hunsigned, haligned = temp / 'hierarchy-unsigned.apk', temp / 'hierarchy-aligned.apk'
        run(tools / 'aapt', 'package', '-f', '-M', hierarchy_manifest, '-I', android_jar, '-F', hunsigned)
        with ZipFile(hunsigned, 'a') as archive:
            archive.write(hdex / 'classes.dex', 'classes.dex')
        run(tools / 'zipalign', '-f', '4', hunsigned, haligned)
        hdestination = output / 'CyberVPN-hierarchy-probe.apk'
        run(tools / 'apksigner', 'sign', '--ks', keystore, '--ks-pass', 'pass:android',
            '--key-pass', 'pass:android', '--out', hdestination, haligned)
        run(tools / 'apksigner', 'verify', hdestination)
    print('Built CI-only SDK HTTPS and hierarchy probes; no emulator was exercised.')


class SmokeFailure(RuntimeError):
    """Messages are authored by this script; never include device output."""


def parse_hierarchy(raw):
    if len(raw) > 1_000_000:
        raise SmokeFailure("Accessibility snapshot exceeded its safety limit.")
    statuses = re.findall(rb"(?m)^INSTRUMENTATION_CODE:\s*(-?\d+)\s*$", raw)
    if statuses and statuses[-1] != b"-1":
        raise SmokeFailure("Accessibility instrumentation reported a failed result.")
    start = raw.find(b"<?xml")
    end = raw.find(b"</hierarchy>", max(0, start))
    if start < 0 or end < 0:
        raise SmokeFailure("Accessibility snapshot is unavailable; raw output withheld.")
    try:
        root = ET.fromstring(raw[start:end + len(b"</hierarchy>")])
    except ET.ParseError:
        raise SmokeFailure("Accessibility snapshot was incomplete.") from None
    if root.tag != "hierarchy" or next(root.iter("node"), None) is None:
        raise SmokeFailure("Accessibility snapshot has no real nodes.")
    return root


def values(node, include_invisible=False):
    if not include_invisible and node.get("visible-to-user", "true") == "false":
        return []
    raw = [node.get(key, "") for key in ("text", "content-desc")]
    aliases = []
    for text in raw:
        normalized = text
        for english in sorted(ENGLISH_UI_ALIASES, key=len, reverse=True):
            russian = ENGLISH_UI_ALIASES[english]
            normalized = normalized.replace(english, russian)
        if normalized != text:
            aliases.append(normalized)
    return raw + aliases


def labelled(node, label, contains=False, include_invisible=False):
    return any(label in text if contains else text.strip() == label
               for text in values(node, include_invisible=include_invisible))


def has(root, label, contains=False, include_invisible=False):
    return any(labelled(node, label, contains, include_invisible) for node in root.iter("node"))


def point(node):
    match = BOUNDS.fullmatch(node.get("bounds", ""))
    if not match:
        return None
    left, top, right, bottom = map(int, match.groups())
    return ((left + right) // 2, (top + bottom) // 2) if right > left and bottom > top else None


def target(root, label, contains=False):
    """Find text/content-desc, then tap its enabled clickable ancestor."""
    parents = {child: parent for parent in root.iter() for child in parent}
    for node in root.iter("node"):
        if not labelled(node, label, contains):
            continue
        candidate = node
        while candidate is not None:
            if candidate.get("enabled", "true") == "false":
                break
            if candidate.get("clickable") == "true" and point(candidate):
                return candidate
            candidate = parents.get(candidate)
    return None


def redact_logcat(raw):
    """Deny by default: free-form messages can contain unlabeled credentials.

    Preserve only timestamp/priority for relevant tags, fixed diagnostic hints,
    and strictly-shaped Java stack frames. No URL/token regex alone can promise
    to sanitize arbitrary native exception bodies, so those bodies are dropped.
    """
    result = ["Privacy-filtered logcat: all free-form message bodies are redacted."]
    header = re.compile(
        r"^(\d\d-\d\d \d\d:\d\d:\d\d\.\d+\s+\d+\s+\d+\s+[VDIWEF])\s+"
        r"(AndroidRuntime|ReactNativeJS|ReactNative|CyberVpnService|HysteriaLog|"
        r"HysteriaClientImpl|DEBUG|libc)\s*:\s*(.*)$"
    )
    hints = (
        "FATAL EXCEPTION", "UnsatisfiedLinkError", "ClassNotFoundException",
        "NoClassDefFoundError", "IllegalStateException", "SecurityException",
        "TimeoutException", "NullPointerException", "OutOfMemoryError",
        "Hysteria2 tunnel start failed", "VPN shutdown cleanup failed",
    )
    frame = re.compile(r"\s*at [a-zA-Z_$][\w$]*(?:\.[a-zA-Z_$][\w$]*)+\((?:[\w$]+\.(?:java|kt):\d+|Native Method|Unknown Source)\)\s*")
    for line in raw.splitlines():
        match = header.fullmatch(line)
        if not match:
            continue
        prefix, tag, message = match.groups()
        if not SENSITIVE.search(message) and frame.fullmatch(message):
            safe = message.strip()
        else:
            # Hints are copied from constants, never from a credential-bearing line.
            found = [hint for hint in hints if hint in message]
            safe = "; ".join(found) + "; [message redacted]" if found else "[message redacted]"
        result.append(f"{prefix} {tag}: {safe}")
    return "\n".join(result) + "\n"


class Smoke:
    def __init__(self, args):
        self.args = args
        self.output = Path(args.output)
        self.output.mkdir(parents=True, exist_ok=True)
        self.started = time.monotonic()
        self.deadline = self.started + args.timeout
        self.phase = "setup"
        self.events = []
        self.screenshots = []
        self.traffic_probes = []
        self.consent_count = 0
        self.device_ready = False
        self.observed_language = None
        self.hierarchy_failures = 0
        self.instrumentation_codes = []
        self.ui_observations = {}

    def event(self, message):
        # Only static messages and script-authored checkpoint names are accepted.
        self.events.append({"seconds": round(time.monotonic() - self.started, 1), "event": message})
        print(message, flush=True)

    def adb(self, *args, timeout=15, check=True):
        remaining = self.deadline - time.monotonic()
        if remaining <= 0:
            raise SmokeFailure("Overall smoke-test deadline exceeded.")
        try:
            proc = subprocess.run(
                ["adb", "-s", self.args.serial, *args],
                stdout=subprocess.PIPE, stderr=subprocess.PIPE,
                timeout=min(timeout, remaining), check=False,
            )
        except subprocess.TimeoutExpired:
            raise SmokeFailure("ADB command timed out.") from None
        except OSError:
            raise SmokeFailure("ADB is unavailable.") from None
        if check and proc.returncode:
            raise SmokeFailure("ADB command failed; raw output withheld for credential safety.")
        return proc.stdout

    def tree(self):
        try:
            # Real UiAutomation nodes, without waitForIdle on animated UI.
            # This separate package does not stop the foreground traffic probe.
            raw = self.adb("shell", "am", "instrument", "-w", "-r",
                           HIERARCHY_PACKAGE + "/.HierarchyInstrumentation", timeout=12)
            codes = re.findall(rb"(?m)^INSTRUMENTATION_CODE:\s*(-?\d+)\s*$", raw)
            for code in codes:
                self.instrumentation_codes.append(int(code))
            self.instrumentation_codes = self.instrumentation_codes[-20:]
            root = parse_hierarchy(raw)
            self.ui_observations = self.observe(root)
            return root
        except SmokeFailure:
            self.hierarchy_failures += 1
            raise

    @staticmethod
    def observe(root):
        errors = [kind for kind, markers in PROVISION_ERRORS.items()
                  if any(has(root, marker, True) for marker in markers)]
        all_errors = [kind for kind, markers in PROVISION_ERRORS.items()
                      if any(has(root, marker, True, include_invisible=True) for marker in markers)]
        recreate_target = target(root, RECREATE, True)
        success_marker = has(root, NOTICE, True) and has(root, "доступен в списке серверов.", True)
        success_text = has(root, NOTICE, True, include_invisible=True) and has(
            root, "доступен в списке серверов.", True, include_invisible=True)
        return {
            "vpn_package_visible": any(node.get("package") == PACKAGE for node in root.iter("node")),
            "recreate_button_visible": has(root, RECREATE, True),
            "recreate_button_enabled": recreate_target is not None,
            "recreate_progress_visible": has(root, "Создаём замену персонального ключа…", True),
            "recreate_success_visible": success_marker,
            "recreate_success_text_present_in_tree": success_text,
            "vpn_control_visible": has(root, CONNECT) or has(root, DISCONNECT),
            "provision_error_kinds": errors,
            "provision_error_kinds_any_visibility": all_errors,
            "client_busy_indicator_visible": any(
                node.get("package") == PACKAGE and node.get("visible-to-user", "true") != "false"
                and str(node.get("class", "")).endswith("ProgressBar") for node in root.iter("node")),
            "visible_node_count": sum(1 for node in root.iter("node") if node.get("visible-to-user", "true") != "false"),
        }

    def dismiss_permission(self, root):
        # Never blindly click a generic OK: verify a system VPN consent dialog.
        consent = any(
            node.get("package") in ("com.android.vpndialogs", "com.android.settings")
            and ("vpn" in " ".join(values(node)).lower()
                 or "Vpn" in node.get("resource-id", ""))
            for node in root.iter("node")
        )
        if consent:
            for node in root.iter("node"):
                if (node.get("package") in ("com.android.vpndialogs", "com.android.settings")
                        and node.get("resource-id") == "android:id/button1"
                        and node.get("enabled") == "true" and point(node)):
                    self.adb("shell", "input", "tap", *map(str, point(node)))
                    self.consent_count += 1
                    self.event("Accepted Android system VPN consent.")
                    return True
        # API 33+ notification prompt (install -g generally grants it already).
        for node in root.iter("node"):
            if (node.get("package") in ("com.android.permissioncontroller", "com.google.android.permissioncontroller")
                    and node.get("resource-id", "").endswith(":id/permission_allow_button")
                    and point(node)):
                self.adb("shell", "input", "tap", *map(str, point(node)))
                self.event("Accepted system notification permission.")
                return True
        return False

    def wait(self, predicate, description, seconds=60, stable=0, consent=False):
        end = min(self.deadline, time.monotonic() + seconds)
        since = None
        while time.monotonic() < end:
            try:
                root = self.tree()
            except SmokeFailure:
                since = None
                time.sleep(1)
                continue
            if consent and self.dismiss_permission(root):
                since = None
                time.sleep(1)
                continue
            if predicate(root):
                since = since if since is not None else time.monotonic()
                if time.monotonic() - since >= stable:
                    self.event("Verified: " + description)
                    return root
            else:
                since = None
            time.sleep(1)
        raise SmokeFailure("Timed out waiting for " + description + ".")

    def scroll(self, root, down):
        scrollable = next((node for node in root.iter("node")
                           if node.get("scrollable") == "true" and node.get("visible-to-user", "true") != "false" and point(node)), None)
        if scrollable is None:
            raise SmokeFailure("No scrollable app view was found.")
        left, top, right, bottom = map(int, BOUNDS.fullmatch(scrollable.get("bounds")).groups())
        x = (left + right) // 2
        high, low = top + (bottom - top) // 4, top + 3 * (bottom - top) // 4
        start, finish = (low, high) if down else (high, low)
        self.adb("shell", "input", "swipe", str(x), str(start), str(x), str(finish), "350")
        time.sleep(0.7)

    def tap_label(self, label, contains=False, seek=False, seconds=25):
        end = min(self.deadline, time.monotonic() + seconds)
        scrolls = 0
        while time.monotonic() < end:
            try:
                root = self.tree()
            except SmokeFailure:
                time.sleep(1)
                continue
            node = target(root, label, contains)
            if node is not None:
                self.adb("shell", "input", "tap", *map(str, point(node)))
                time.sleep(0.7)
                return
            # Do not scroll when a matching but disabled button is busy.
            if seek and not has(root, label, contains) and scrolls < 5:
                self.scroll(root, down=True)
                scrolls += 1
            else:
                time.sleep(1)
        raise SmokeFailure("Enabled UI control was not found: " + label + ".")

    def top(self):
        for _ in range(6):
            root = self.tree()
            status_visible = any(has(root, label) for label in (
                CONNECTED, DISCONNECTED, "ПОДКЛЮЧЕНИЕ", "ВОССТАНОВЛЕНИЕ", "ОТКЛЮЧЕНИЕ", "ОШИБКА"))
            if status_visible and (has(root, CONNECT) or has(root, DISCONNECT)):
                return
            self.scroll(root, down=False)
        raise SmokeFailure("Could not return to the VPN controls.")

    def screenshot(self, name):
        def safe(root):
            texts = "\n".join(text for node in root.iter("node") for text in values(node))
            trusted_view = any(node.get("package") == PACKAGE for node in root.iter("node"))
            trusted_probe = has(root, "HTTPS_TUN_OK", True) and any(
                node.get("package") == PROBE_PACKAGE for node in root.iter("node"))
            return ((trusted_view or trusted_probe)
                    and not SENSITIVE.search(texts)
                    and not has(root, "QR-ключ Hysteria2", True)
                    and not has(root, "Закрыть сканер", True)
                    and not has(root, "ОШИБКА")
                    and not has(root, "Не удалось", True))
        # Guard both sides of capture; never write a rejected image to disk.
        before = self.tree()
        if not safe(before):
            self.event("Screenshot omitted by privacy guard: " + name)
            return
        png = self.adb("exec-out", "screencap", "-p", timeout=10)
        after = self.tree()
        if not safe(after):
            self.event("Screenshot omitted by privacy guard: " + name)
            return
        if not png.startswith(b"\x89PNG\r\n\x1a\n"):
            raise SmokeFailure("Device did not return a PNG screenshot.")
        (self.output / (name + ".png")).write_bytes(png)
        self.screenshots.append(name + ".png")

    def connected(self, first):
        self.top()
        self.tap_label(CONNECT)
        self.wait(
            lambda root: has(root, CONNECTED) and has(root, DISCONNECT)
            and has(root, "Туннель Hysteria2 активен"),
            "stable native connected status (not connecting/reconnecting)",
            seconds=100, stable=8, consent=True,
        )
        if first and self.consent_count != 1:
            raise SmokeFailure("Fresh install did not exercise exactly one Android VPN consent dialog.")
        # Extra OS evidence: foreground native service and an OS VPN network.
        # Neither output is exported (dumpsys may contain network credentials).
        services = self.adb("shell", "dumpsys", "activity", "services", PACKAGE).decode("utf-8", "replace")
        connectivity = self.adb("shell", "dumpsys", "connectivity").decode("utf-8", "replace")
        if "CyberVpnService" not in services or "isForeground=true" not in services:
            raise SmokeFailure("Connected UI lacks a running foreground native VPN service.")
        if not re.search(r"Transports:\s*[^\n\]]*\bVPN\b", connectivity):
            raise SmokeFailure("Connected UI lacks an Android VPN network transport.")
        self.event("Verified: Android foreground VPN service and VPN network transport.")

    def tun_counters(self):
        raw = self.adb('shell', 'cat', '/proc/net/dev', timeout=5).decode('ascii', 'replace')
        interfaces = {}
        for line in raw.splitlines():
            match = re.fullmatch(r'\s*(tun\d+):\s*(\d+(?:\s+\d+){15})\s*', line)
            if match:
                fields = list(map(int, match.group(2).split()))
                interfaces[match.group(1)] = {'rx_bytes': fields[0], 'tx_bytes': fields[8]}
        if len(interfaces) != 1:
            raise SmokeFailure('Expected one live Android TUN interface for data-path verification.')
        name = next(iter(interfaces))
        return name, interfaces[name]

    def probe_traffic(self, checkpoint):
        self.phase = checkpoint + '-https-traffic'
        interface, before = self.tun_counters()
        if self.adb('shell', 'pm', 'clear', PROBE_PACKAGE).strip() != b'Success':
            raise SmokeFailure('Could not reset the HTTPS traffic probe app.')
        self.adb('shell', 'am', 'start', '-W', '-n', PROBE_PACKAGE + '/.ProbeActivity', timeout=20)
        end = min(self.deadline, time.monotonic() + 50)
        successful = False
        while time.monotonic() < end:
            try:
                root = self.tree()
            except SmokeFailure:
                time.sleep(1)
                continue
            if has(root, 'HTTPS_TUN_ERROR', True):
                raise SmokeFailure('VPN-bound HTTPS request failed; no fallback/direct request is allowed.')
            if has(root, 'HTTPS_TUN_OK', True):
                successful = True
                break
            time.sleep(1)
        if not successful:
            raise SmokeFailure('VPN-bound HTTPS request timed out.')
        name, after = self.tun_counters()
        rx, tx = after['rx_bytes'] - before['rx_bytes'], after['tx_bytes'] - before['tx_bytes']
        if name != interface or rx < 512 or tx < 512:
            raise SmokeFailure('HTTPS success lacks bidirectional packet-byte growth on the same TUN interface.')
        self.traffic_probes.append({
            'checkpoint': checkpoint, 'probe_package': PROBE_PACKAGE,
            'vpn_bound_https': True, 'tls_verified': True, 'http_status': 200,
            'body_marker_verified': True, 'tun_interface': interface,
            'tun_rx_delta_bytes': rx, 'tun_tx_delta_bytes': tx,
        })
        self.event('Verified: fresh VPN-bound HTTPS response and bidirectional live TUN byte growth.')
        self.screenshot(checkpoint + '-https-through-tun')
        self.adb('shell', 'am', 'force-stop', PROBE_PACKAGE, timeout=5)
        self.adb('shell', 'am', 'start', '-W', '-n', PACKAGE + '/.MainActivity', timeout=20)
        self.wait(lambda root: has(root, CONNECTED) and has(root, DISCONNECT),
                  'VPN remains connected after HTTPS data transfer', seconds=15, stable=2)

    def disconnected(self):
        self.top()
        self.tap_label(DISCONNECT)
        self.wait(lambda root: has(root, DISCONNECTED) and has(root, CONNECT),
                  "stable disconnected status", seconds=40, stable=3)

    def run(self):
        if not all(Path(path).is_file() for path in (self.args.apk, self.args.probe_apk, self.args.hierarchy_apk)):
            raise SmokeFailure("CyberVPN APK or a CI-only SDK probe APK is missing.")
        self.adb("wait-for-device", timeout=40)
        self.device_ready = True
        if self.adb("shell", "getprop", "sys.boot_completed").strip() != b"1":
            raise SmokeFailure("Emulator has not completed booting.")
        if self.adb("shell", "getprop", "ro.product.cpu.abi").strip() != b"x86_64":
            raise SmokeFailure("This smoke check requires an x86_64 emulator.")
        # google_apis userdebug images support root. It is used only to read
        # kernel TUN counters, never app storage/keys or to grant VPN consent.
        self.adb('root', timeout=15)
        self.adb('wait-for-device', timeout=40)
        if self.adb('shell', 'id', '-u').strip() != b'0':
            raise SmokeFailure('A rootable google_apis emulator is required to observe live TUN counters.')
        self.adb("shell", "input", "keyevent", "KEYCODE_WAKEUP")
        self.adb("shell", "wm", "dismiss-keyguard", check=False)
        self.adb("install", "-r", "-g", self.args.apk, timeout=90)
        self.adb("install", "-r", "-g", self.args.probe_apk, timeout=30)
        self.adb("install", "-r", self.args.hierarchy_apk, timeout=30)
        if self.adb("shell", "pm", "clear", PACKAGE).strip() != b"Success":
            raise SmokeFailure("Could not reset app data for a genuine first launch.")
        self.adb("logcat", "-c")
        self.adb("shell", "am", "start", "-W", "-n", PACKAGE + "/.MainActivity", timeout=30)
        self.event("Installed signed APK and launched with fresh app data.")

        self.phase = "initial-create"
        initial = self.wait(lambda root: has(root, CONNECT), "initial native Home screen", seconds=40)
        raw_labels = [node.get(key, "") for node in initial.iter("node") for key in ("text", "content-desc")]
        self.observed_language = "en" if "Connect VPN" in raw_labels else "ru" if CONNECT in raw_labels else None
        if self.observed_language is None:
            raise SmokeFailure("Initial screen did not expose a supported localized VPN control.")
        navigation = ("Apps", "Connections") if self.observed_language == "en" else ("Приложения", "Соединения")
        if not all(any(label in value for value in raw_labels) for label in navigation):
            raise SmokeFailure("Navigation language did not match the localized VPN control.")
        self.event("Verified: supported localized VPN control and matching navigation.")
        # The explicit server-card accessibility label hides its name descendants
        # on Android. Prove key availability here, then inspect the actual picker.
        for _ in range(4):
            root = self.tree()
            if has(root, RECREATE, True) or has(root, "Получить ключ", True):
                break
            self.scroll(root, down=True)
        self.wait(lambda root: has(root, "ключ сохранён", True) and has(root, RECREATE, True),
                  "first-launch personal key available without manual import", seconds=75)
        self.screenshot("01-personal-key-created")
        self.top()
        self.tap_label(PICKER, seek=True)
        self.wait(lambda root: has(root, "Выбор конфигурации", True) and has(root, PERSONAL, True),
                  "personal server exists in server picker", seconds=15)
        self.screenshot("02-personal-server-in-picker")
        self.tap_label(PERSONAL, contains=True)
        self.wait(lambda root: not has(root, "Выбор конфигурации", True) and has(root, PICKER),
                  "personal server selected", seconds=15)

        self.phase = "first-connect"
        self.connected(first=True)
        self.screenshot("03-vpn-connected")
        self.probe_traffic('03-first-connect')
        self.phase = "disconnect"
        self.disconnected()
        self.screenshot("04-vpn-disconnected")

        self.phase = "recreate"
        self.tap_label(RECREATE, contains=True, seek=True)
        # Move the notice below the buttons into view on compact API 29 devices.
        root = self.wait(lambda _root: True, "a usable UI snapshot after recreate", seconds=20)
        self.scroll(root, down=True)
        self.wait(lambda root: has(root, NOTICE, True) and has(root, "доступен в списке серверов.", True),
                  "successful recreate notice while disconnected", seconds=75)
        self.screenshot("05-key-recreated")
        self.top()
        self.tap_label(PICKER, seek=True)
        self.wait(lambda root: has(root, "Выбор конфигурации", True) and has(root, PERSONAL, True),
                  "recreated personal server remains available", seconds=15)
        self.tap_label(PERSONAL, contains=True)
        self.phase = "reconnect"
        self.connected(first=False)
        self.screenshot("06-vpn-reconnected")
        self.probe_traffic('06-reconnect')
        self.phase = "final-disconnect"
        self.disconnected()
        self.screenshot("07-final-disconnected")
        self.phase = "complete"

    def diagnostics(self):
        # A separate finite window leaves time for artifacts after any failure.
        self.deadline = time.monotonic() + 60
        if not self.device_ready:
            return
        try:
            root = self.tree()
            observation = {label: has(root, label, True) for label in SAFE_LABELS}
            observation.update(self.ui_observations)
            (self.output / "ui-observations.json").write_text(
                json.dumps(observation, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
            self.screenshot("99-final-state")
        except SmokeFailure:
            self.event("Final UI observation unavailable; raw hierarchy not exported.")
        try:
            raw = self.adb("logcat", "-d", "-v", "threadtime", "-t", "1500", timeout=15).decode("utf-8", "replace")
            (self.output / "logcat-redacted.txt").write_text(redact_logcat(raw), encoding="utf-8")
        except SmokeFailure:
            self.event("Privacy-filtered logcat unavailable.")
        try:
            self.adb("shell", "am", "force-stop", PACKAGE, timeout=5, check=False)
            self.adb("shell", "am", "force-stop", PROBE_PACKAGE, timeout=5, check=False)
            self.adb("shell", "am", "force-stop", HIERARCHY_PACKAGE, timeout=5, check=False)
            self.adb("shell", "rm", "-f", "/sdcard/cybervpn-smoke-ui.xml", timeout=5, check=False)
        except SmokeFailure:
            pass


def self_test():
    root = ET.fromstring('<hierarchy><node clickable="true" enabled="true" bounds="[0,0][100,60]" content-desc="01 Персональный сервер Hysteria2"><node text="Персональный сервер"/></node><node text="ОТКЛЮЧЕНО"/></hierarchy>')
    assert has(root, PERSONAL, True)
    assert not has(root, CONNECTED)
    assert point(target(root, PERSONAL, True)) == (50, 30)
    disabled = ET.fromstring('<hierarchy><node clickable="true" enabled="false" bounds="[0,0][100,60]"><node text="Пересоздать ключ"/></node></hierarchy>')
    assert target(disabled, RECREATE) is None
    english = ET.fromstring('<hierarchy><node clickable="true" enabled="true" bounds="[0,0][100,60]" content-desc="Connect VPN"/><node text="USER_ID: test · key saved"/><node text="Your personal key has been refreshed (primary) and is available in the server list."/></hierarchy>')
    assert target(english, CONNECT) is not None
    assert has(english, "ключ сохранён", True) and has(english, NOTICE, True)
    assert has(english, "доступен в списке серверов.", True)
    assert "Connect VPN" in values(next(english.iter("node")))
    snapshot = b'INSTRUMENTATION_RESULT: hierarchy=<?xml version="1.0"?><hierarchy><node text="Apps"/><node text="Connections"/></hierarchy>\nINSTRUMENTATION_CODE: -1'
    assert has(parse_hierarchy(snapshot), "Apps") and has(parse_hierarchy(snapshot), "Connections")
    # Older/quirky am clients may omit the footer after returning a complete result bundle.
    assert has(parse_hierarchy(snapshot.split(b'\nINSTRUMENTATION_CODE:')[0]), "Apps")
    hidden = ET.fromstring('<hierarchy><node text="Recreate key" clickable="true" enabled="true" visible-to-user="false" bounds="[0,0][100,60]"/></hierarchy>')
    assert not has(hidden, RECREATE) and target(hidden, RECREATE) is None
    try:
        parse_hierarchy(snapshot.replace(b'INSTRUMENTATION_CODE: -1', b'INSTRUMENTATION_CODE: 0'))
        raise AssertionError('A failed instrumentation must not pass.')
    except SmokeFailure:
        pass
    try:
        parse_hierarchy(b'INSTRUMENTATION_RESULT: error=HIERARCHY_UNAVAILABLE\nINSTRUMENTATION_CODE: 0')
        raise AssertionError('An unavailable hierarchy must not pass.')
    except SmokeFailure:
        pass
    try:
        parse_hierarchy(b'INSTRUMENTATION_RESULT: hierarchy=<?xml?><hierarchy><node text="Apps"></hierarchy>')
        raise AssertionError('Malformed or partial XML must not pass.')
    except SmokeFailure:
        pass
    for label, expected in (("CONNECTED", CONNECTED), ("DISCONNECTED", DISCONNECTED),
                            ("CONNECTING", "ПОДКЛЮЧЕНИЕ"), ("RECONNECTING", "ВОССТАНОВЛЕНИЕ"),
                            ("DISCONNECTING", "ОТКЛЮЧЕНИЕ"), ("ERROR", "ОШИБКА")):
        state = ET.fromstring('<hierarchy><node text="' + label + '"/></hierarchy>')
        assert has(state, expected)
        if label == "DISCONNECTED":
            assert not has(state, CONNECTED)
    secret = 'hy2://private-auth@example.test:443/?token=supersecret'
    log = ('12-05 01:02:03.000 123 124 E AndroidRuntime: FATAL EXCEPTION ' + secret + '\n'
           '12-05 01:02:03.001 123 124 E HysteriaLog: unlabeled-credential-value\n')
    sanitized = redact_logcat(log)
    assert secret not in sanitized and 'private-auth' not in sanitized
    assert 'unlabeled-credential-value' not in sanitized and 'FATAL EXCEPTION' in sanitized
    assert SENSITIVE.search(secret) and SENSITIVE.search('Authorization: Bearer confidential')
    print('Helper self-tests passed; no APK, backend, or emulator was exercised.')


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--apk')
    parser.add_argument('--probe-apk')
    parser.add_argument('--hierarchy-apk')
    parser.add_argument('--build-probe', action='store_true', help='Build the probe APK in GitHub CI only')
    parser.add_argument('--sdk', help='Android SDK root for --build-probe')
    parser.add_argument('--serial', default='emulator-5554')
    parser.add_argument('--output', default='smoke-artifacts/local')
    parser.add_argument('--timeout', type=int, default=600)
    parser.add_argument('--self-test', action='store_true')
    args = parser.parse_args()
    if args.self_test:
        self_test()
        return 0
    if args.build_probe:
        if not args.sdk:
            parser.error('--sdk is required with --build-probe')
        try:
            build_probe(args.sdk, args.output)
        except SmokeFailure as exc:
            print(str(exc), file=sys.stderr)
            return 1
        except Exception as exc:
            print('SDK probe build failed: ' + type(exc).__name__ + ' (details withheld).', file=sys.stderr)
            return 1
        return 0
    if not args.apk or not args.probe_apk or not args.hierarchy_apk or not 180 <= args.timeout <= 900:
        parser.error('--apk, --probe-apk and --hierarchy-apk are required; --timeout must be between 180 and 900 seconds')
    smoke = Smoke(args)
    def interrupted(_signum, _frame):
        raise SmokeFailure('Smoke check interrupted before completion.')
    signal.signal(signal.SIGTERM, interrupted)
    signal.signal(signal.SIGINT, interrupted)
    success, error = False, None
    try:
        smoke.run()
        success = True
    except SmokeFailure as exc:
        error = str(exc)
        smoke.event('FAILED: ' + error)
    except Exception as exc:
        # Exception text/tracebacks might include captured device data.
        error = 'Unexpected script failure: ' + type(exc).__name__ + ' (details withheld).'
        smoke.event('FAILED: ' + error)
    finally:
        smoke.diagnostics()
        result = {
            'passed': success, 'phase': smoke.phase, 'error': error,
            'duration_seconds': round(time.monotonic() - smoke.started, 1),
            'vpn_consent_count': smoke.consent_count,
            'observed_interface_language': smoke.observed_language,
            'hierarchy_snapshot_failures': smoke.hierarchy_failures,
            'instrumentation_result_codes': smoke.instrumentation_codes,
            'ui_observations': smoke.ui_observations,
            'apk_source_sha': os.environ.get('CYBERVPN_APK_SOURCE_SHA'),
            'harness_source_sha': os.environ.get('GITHUB_SHA'),
            'screenshots': smoke.screenshots, 'events': smoke.events,
            'traffic_probes': smoke.traffic_probes,
            'scope': 'Fresh UI provisioning, picker, native/OS VPN status, TLS-verified HTTPS explicitly bound to the VPN Network with bidirectional TUN byte growth before and after recreate. No speed benchmark, anonymity, DNS-leak, or key-URI comparison assertion.',
            'privacy': 'No raw XML/logcat/storage/QR exported. Free-form log messages redacted; screenshots privacy-guarded. USER_ID visible in successful UI screenshots is an installation identifier, not a VPN auth key.',
        }
        (smoke.output / 'result.json').write_text(json.dumps(result, ensure_ascii=False, indent=2) + '\n', encoding='utf-8')
    if success:
        print('Emulator smoke check completed successfully.', flush=True)
    return 0 if success else 1


if __name__ == '__main__':
    sys.exit(main())
