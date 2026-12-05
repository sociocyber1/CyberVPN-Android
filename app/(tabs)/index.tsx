import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { ActivityIndicator, Alert, Animated, Easing, Image, Modal, Platform, Pressable, ScrollView, StyleSheet, Switch, Text, TextInput, View } from "react-native";
import { MaterialCommunityIcons } from "@expo/vector-icons";
import { useFonts } from "expo-font";
import Svg, { Path } from "react-native-svg";
import * as Clipboard from "expo-clipboard";
import * as Crypto from "expo-crypto";
import * as Linking from "expo-linking";
import { ScreenContainer } from "@/components/screen-container";
import { readCachedConfigs, refreshConfigs, type ServerConfig } from "@/lib/config-feed";
import { connectVpn, disconnectVpn, readTrafficStats, readVpnStatus, replaceVpnConnection, type VpnState, type VpnStatus } from "@/lib/vpn-native";
import { createLowSpeedMonitor, observeTraffic } from "@/lib/low-speed-watch";
import { DEFAULT_NO_TO_VPN_SETTINGS, MAX_NO_TO_VPN_RULES, loadNoToVpnSettings, parseNoToVpnSites, saveNoToVpnSettings } from "@/lib/no-to-vpn";
import { DEFAULT_VPN_DNS_SETTINGS, getVpnDnsProviderId, getVpnDnsSettingsForProvider, getCustomVpnDnsSettings, loadVpnDnsSettings, saveVpnDnsSettings } from "@/lib/dns-settings";
import { PUBLIC_DNS_PRESETS } from "@/lib/dns-presets";
import { noToVpnStyles } from "@/lib/no-to-vpn-styles";
import { BANK_CARD_NUMBER, CYBERCORD_REPOSITORY_URL, ORGANIZATION_NAME, PROJECT_YOUTUBE_URL, SOCIOCYBERNEERING_VIDEO_URL, copyBankCardNumber, openSupportDestination } from "@/lib/support-info";
import { VpnPlanet } from "@/components/vpn-planet";
import { CameraView, useCameraPermissions } from "expo-camera";
import QRCode from "react-native-qrcode-svg";
import { getClientUserId, normalizeClientKey, provisionClient, readStoredClientRecord, storeClientKey } from "@/lib/client-provisioning";

import { availableServers, CLIENT_SERVER_ID, resolveSelectedServer } from "@/lib/server-selection";
import { useI18n, translateMessage } from "@/lib/i18n";
import { interpolateMessage } from "@/lib/i18n/core";

import { readServerCountry } from "@/lib/server-location";
import { canRecoverPersonalSession, sessionIsCurrent, shouldRecoverFailedSession } from "@/lib/vpn-session";

const COLORS = { bg: "#F4F8FC", ink: "#101D2D", muted: "#708095", blue: "#2386F4", pale: "#E7F2FF", line: "#E3EAF2", white: "#FFFFFF", green: "#198754" };

export default function HomeScreen() {
  const { t, language } = useI18n();
  const [brandFontLoaded] = useFonts({ LatinModernSans: require("../../assets/fonts/lmsans10-regular.otf") });
  const refreshRotation = useMemo(() => new Animated.Value(0), []);
  const [servers, setServers] = useState<ServerConfig[]>([]);
  const [selected, setSelected] = useState<string | null>(null);
  const [refreshing, setRefreshing] = useState(true);
  const [serverCountry, setServerCountry] = useState<string | null>(null);
  const [updatedAt, setUpdatedAt] = useState<Date | null>(null);
  const [feedError, setFeedError] = useState(false);
  const [supportVisible, setSupportVisible] = useState(false);
  const [configPickerVisible, setConfigPickerVisible] = useState(false);
  const [dnsPickerVisible, setDnsPickerVisible] = useState(false);
  const [supportNotice, setSupportNotice] = useState<string | null>(null);
  const [projectNotice, setProjectNotice] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);
  const [vpnState, setVpnState] = useState<VpnState>("disconnected");
  const [vpnError, setVpnError] = useState<string | null>(null);
  const [noToVpnSettings, setNoToVpnSettings] = useState(DEFAULT_NO_TO_VPN_SETTINGS);
  const [vpnDns, setVpnDns] = useState(DEFAULT_VPN_DNS_SETTINGS);
  const [vpnDnsLoaded, setVpnDnsLoaded] = useState(false);
  const [vpnDnsBusy, setVpnDnsBusy] = useState(false);
  const [customDnsInput, setCustomDnsInput] = useState("");
  const [vpnDnsError, setVpnDnsError] = useState<string | null>(null);
  const [vpnDnsNotice, setVpnDnsNotice] = useState<string | null>(null);
  const [clientKey, setClientKey] = useState<string | null>(null);
  const [clientKeyOrigin, setClientKeyOrigin] = useState<"provisioned" | "imported">("imported");
  const [activeServerId, setActiveServerId] = useState<string | undefined>();
  const [attemptAccepted, setAttemptAccepted] = useState(false);
  const keyImportRevision = useRef(0);
  const sessionRevision = useRef(0);
  const expectedSession = useRef<string | undefined>(undefined);
  const allowNativeRestore = useRef(true);
  const nativeStatusRef = useRef<VpnStatus>({ state: "disconnected" });
  const [nativeStatus, setNativeStatus] = useState<VpnStatus>({ state: "disconnected" });
  const reconnectingSince = useRef<number | undefined>(undefined);
  const [clientIssuer, setClientIssuer] = useState<string | null>(null);
  const [clientUserId, setClientUserId] = useState<string | null>(null);
  const [clientBusy, setClientBusy] = useState(false);
  const [clientNotice, setClientNotice] = useState<string | null>(null);
  const [qrVisible, setQrVisible] = useState(false);
  const [scanVisible, setScanVisible] = useState(false);
  const [scanHandled, setScanHandled] = useState(false);
  const autoRefreshInFlight = useRef(false);
  const lastAutoRefreshAt = useRef(0);
  const [cameraPermission, requestCameraPermission] = useCameraPermissions();
  const [noToVpnSiteInput, setNoToVpnSiteInput] = useState(DEFAULT_NO_TO_VPN_SETTINGS.sites.join(", "));
  const [noToVpnLoaded, setNoToVpnLoaded] = useState(false);
  const [noToVpnBusy, setNoToVpnBusy] = useState(false);
  const [noToVpnError, setNoToVpnError] = useState<string | null>(null);
  const [noToVpnNotice, setNoToVpnNotice] = useState<string | null>(null);

  const updateFeed = useCallback(async () => {
    setRefreshing(true);
    setFeedError(false);
    try {
      const next = await refreshConfigs();
      setServers(next);
      setSelected((current) => current === CLIENT_SERVER_ID || next.some((server) => server.id === current) ? current : next[0]?.id ?? null);
      setUpdatedAt(new Date());
    } catch {
      const cached = await readCachedConfigs();
      setServers(cached);
      setSelected((current) => current ?? cached[0]?.id ?? null);
      setFeedError(true);
    } finally { setRefreshing(false); }
  }, []);

  useEffect(() => {
    if (!refreshing) {
      refreshRotation.stopAnimation();
      refreshRotation.setValue(0);
      return;
    }
    const spin = Animated.loop(Animated.timing(refreshRotation, { toValue: 1, duration: 850, easing: Easing.linear, useNativeDriver: true }));
    spin.start();
    return () => spin.stop();
  }, [refreshing, refreshRotation]);
  useEffect(() => {
    const timer = setTimeout(() => { void updateFeed(); }, 0);
    return () => clearTimeout(timer);
  }, [updateFeed]);
  useEffect(() => {
    if (Platform.OS !== "android") return;
    let active = true;
    const syncStatus = async () => {
      try {
        const revision = sessionRevision.current;
        const status = await readVpnStatus();
        if (active && revision === sessionRevision.current) {
          if (allowNativeRestore.current && status.sessionId) expectedSession.current = status.sessionId;
          allowNativeRestore.current = false;
          nativeStatusRef.current = status;
          setNativeStatus(status);
          if (status.state === "reconnecting") reconnectingSince.current ??= Date.now();
          else reconnectingSince.current = undefined;
          if (status.sessionId && expectedSession.current === status.sessionId) {
            setActiveServerId(status.profileId);
            setAttemptAccepted(true);
          }
          setVpnState(status.state);
          setVpnError(status.error ?? null);
        }
      } catch { /* Native status is retried on the next poll. */ }
    };
    void syncStatus();
    const timer = setInterval(() => void syncStatus(), 1400);
    return () => { active = false; clearInterval(timer); };
  }, []);
  useEffect(() => {
    let active = true;
    void loadVpnDnsSettings().then((settings) => { if (active) { setVpnDns(settings); setCustomDnsInput(getVpnDnsProviderId(settings) === "custom" ? settings.servers.join(", ") : ""); setVpnDnsLoaded(true); } });
    return () => { active = false; };
  }, []);
  useEffect(() => {
    let active = true;
    void loadNoToVpnSettings().then((settings) => {
      if (active) {
        setNoToVpnSettings(settings);
        setNoToVpnSiteInput(settings.sites.join(", "));
        setNoToVpnLoaded(true);
      }
    });
    return () => { active = false; };
  }, []);
  useEffect(() => {
    if (Platform.OS !== "android") return;
    let active = true;
    const revision = keyImportRevision.current;
    void Promise.all([getClientUserId(), readStoredClientRecord()]).then(([id, record]) => {
      if (!active) return;
      setClientUserId(id);
      if (revision !== keyImportRevision.current) return;
      setClientKey(record?.key ?? null); setClientKeyOrigin(record?.origin ?? "imported"); setClientIssuer(record?.serverId ?? null);
      if (record && !nativeStatusRef.current.isRunning) setSelected(CLIENT_SERVER_ID);
      if (!record) {
        setClientBusy(true);
        void provisionClient("create").then((client) => {
          if (active && revision === keyImportRevision.current) {
            setClientUserId(client.userId); setClientKey(client.key); setClientKeyOrigin("provisioned"); setClientIssuer(client.serverDomain ?? client.serverId);
            if (!nativeStatusRef.current.isRunning) setSelected(CLIENT_SERVER_ID);
            setClientNotice("Персональный ключ получен и добавлен в список серверов.");
          }
        }).catch((error) => { if (active) setClientNotice(error instanceof Error ? error.message : "Не удалось получить ключ."); }).finally(() => { if (active) setClientBusy(false); });
      }
    }).catch(() => { if (active) setClientNotice("Не удалось подготовить идентификатор клиента."); });
    return () => { active = false; };
  }, []);
  const serverChoices = useMemo(() => availableServers(servers, clientKey, clientKeyOrigin), [servers, clientKey, clientKeyOrigin]);
  const serverCount = serverChoices.length;
  const serverCountSource = language === "en"
    ? (serverCount === 1 ? "{count} сервер" : "{count} серверов")
    : serverCount % 10 === 1 && serverCount % 100 !== 11 ? "{count} сервер"
      : serverCount % 10 >= 2 && serverCount % 10 <= 4 && (serverCount % 100 < 12 || serverCount % 100 > 14) ? "{count} сервера" : "{count} серверов";
  const serverCountLabel = t(serverCountSource, { count: serverCount });
  const currentServer = useMemo(() => resolveSelectedServer(serverChoices, nativeStatus.isRunning ? activeServerId ?? selected : selected), [serverChoices, selected, activeServerId, nativeStatus.isRunning]);

  useEffect(() => {
    let current = true;
    const timer = setTimeout(() => { setServerCountry(null); }, 0);
    if (currentServer?.uri) void readServerCountry(currentServer.uri).then((country) => { if (current) setServerCountry(country); });
    return () => { current = false; clearTimeout(timer); };
  }, [currentServer?.uri]);

  const renewAndReconnectClient = useCallback(async (reason: string, automatic: boolean) => {
    const now = Date.now();
    if (autoRefreshInFlight.current) return;
    if (automatic && now - lastAutoRefreshAt.current < 10 * 60 * 1000) {
      setClientNotice("Автообновление ключа уже выполнялось недавно; новый запрос отложен, чтобы не создавать цикл.");
      return;
    }
    autoRefreshInFlight.current = true;
    if (automatic) lastAutoRefreshAt.current = now;
    setClientBusy(true);
    setClientNotice(reason);
    const revision = sessionRevision.current;
    const importRevision = keyImportRevision.current;
    const sessionId = expectedSession.current;
    const startedStatus = nativeStatusRef.current;
    try {
      const client = await provisionClient("recreate");
      if (importRevision !== keyImportRevision.current) return;
      setClientUserId(client.userId);
      setClientKey(client.key); setClientKeyOrigin("provisioned"); setClientIssuer(client.serverDomain ?? client.serverId);
      let shouldReconnect = false;
      if (startedStatus.profileId === CLIENT_SERVER_ID && startedStatus.profileOrigin === "provisioned"
          && ["connected", "reconnecting", "error"].includes(startedStatus.state)) {
        const dns = await loadVpnDnsSettings();
        const status = await readVpnStatus();
        shouldReconnect = sessionIsCurrent(revision, sessionRevision.current, sessionId, status.sessionId)
          && status.profileId === CLIENT_SERVER_ID && status.profileOrigin === "provisioned"
          && ["connected", "reconnecting", "error"].includes(status.state);
        if (shouldReconnect) {
          const nextSessionId = Crypto.randomUUID();
          expectedSession.current = nextSessionId;
          const domains = noToVpnSettings.enabled ? noToVpnSettings.sites : [];
          await replaceVpnConnection(client.key, domains, dns, { profileId: CLIENT_SERVER_ID, profileOrigin: "provisioned", sessionId: nextSessionId });
          if (revision === sessionRevision.current) setVpnState("reconnecting");
        }
      }
      if (!nativeStatusRef.current.isRunning && revision === sessionRevision.current) setSelected(CLIENT_SERVER_ID);
      // Store canonical copy; translate only when rendering. Locale changes must
      // not reset/re-arm recovery effects or their one-shot low-speed monitor.
      setClientNotice(interpolateMessage(shouldReconnect ? "Персональный ключ обновлён{server}; переподключаемся." : "Персональный ключ обновлён{server} и доступен в списке серверов.", { server: client.serverId ? ` (${client.serverId})` : "" }));
    } catch (error) {
      setClientNotice(error instanceof Error ? error.message : "Не удалось обновить ключ и переподключиться.");
    } finally {
      autoRefreshInFlight.current = false;
      setClientBusy(false);
    }
  }, [noToVpnSettings]);

  useEffect(() => {
    if (Platform.OS !== "android" || vpnState !== "connected" || !clientKey || !attemptAccepted || !canRecoverPersonalSession(nativeStatusRef.current, clientKeyOrigin)) return;
    const monitor = createLowSpeedMonitor();
    let active = true;
    let reading = false;
    const timer = setInterval(() => {
      if (reading || autoRefreshInFlight.current) return;
      reading = true;
      void readTrafficStats().then((sample) => {
        if (!active) return;
        if (!sample) return;
        const decision = observeTraffic(monitor, sample, Date.now());
        if (!canRecoverPersonalSession(nativeStatusRef.current, clientKeyOrigin) || expectedSession.current !== nativeStatusRef.current.sessionId) return;
        if (decision.shouldRecreate) {
          void renewAndReconnectClient("Скорость входящего трафика ниже 50 КБ/с более 20 секунд при активной передаче. Запрашиваем новый ключ…", true);
        }
      }).catch(() => { /* Sampling errors must never trigger a key rotation. */ }).finally(() => { reading = false; });
    }, 1000);
    return () => { active = false; clearInterval(timer); };
  }, [vpnState, clientKey, clientKeyOrigin, nativeStatus.profileId, nativeStatus.profileOrigin, nativeStatus.sessionId, nativeStatus.hasUnderlyingInternet, attemptAccepted, renewAndReconnectClient]);

  useEffect(() => {
    const elapsed = reconnectingSince.current === undefined ? 0 : Date.now() - reconnectingSince.current;
    if (Platform.OS === "android" && attemptAccepted && clientKey
        && expectedSession.current === nativeStatus.sessionId
        && shouldRecoverFailedSession(nativeStatus, clientKeyOrigin, elapsed)) {
      const timer = setTimeout(() => {
        void renewAndReconnectClient("Подключение не установлено. Один раз запрашиваем новый персональный ключ…", true);
      }, 0);
      return () => clearTimeout(timer);
    }
  }, [nativeStatus, clientKey, clientKeyOrigin, attemptAccepted, renewAndReconnectClient]);

  const requestProvision = async (action: "create" | "recreate") => {
    if (action === "recreate") {
      await renewAndReconnectClient("Создаём замену персонального ключа…", false);
      return;
    }
    setClientBusy(true);
    const revision = keyImportRevision.current;
    try {
      const client = await provisionClient(action);
      if (revision !== keyImportRevision.current) return;
      setClientUserId(client.userId); setClientKey(client.key); setClientKeyOrigin("provisioned"); setClientIssuer(client.serverDomain ?? client.serverId); setSelected(CLIENT_SERVER_ID);
      setClientNotice(t("Ключ получен ({server}).", { server: client.serverId }));
    } catch (error) { setClientNotice(error instanceof Error ? error.message : "Не удалось получить ключ."); }
    finally { setClientBusy(false); }
  };

  const pasteClientKey = async () => {
    try {
      const key = normalizeClientKey(await Clipboard.getStringAsync());
      if (!key) throw new Error("В буфере нет ссылки hy2:// или hysteria2://.");
      keyImportRevision.current++; sessionRevision.current++; allowNativeRestore.current = false;
      setClientKey(await storeClientKey(key)); setClientKeyOrigin("imported"); setClientIssuer(null); setSelected(CLIENT_SERVER_ID); setClientNotice("Ваш ключ сохранён и добавлен в список серверов.");
    } catch (error) { setClientNotice(error instanceof Error ? error.message : "Не удалось вставить ключ."); }
  };

  const openQrScanner = async () => {
    const permission = cameraPermission?.granted ? cameraPermission : await requestCameraPermission();
    if (!permission.granted) { setClientNotice("Разрешите камере доступ для сканирования QR-кода."); return; }
    setScanHandled(false); setScanVisible(true);
  };

  const acceptScannedKey = async (data: string) => {
    if (scanHandled) return;
    setScanHandled(true);
    try {
      const normalized = normalizeClientKey(data);
      if (!normalized) throw new Error("В QR-коде нет ключа Hysteria2.");
      keyImportRevision.current++; sessionRevision.current++; allowNativeRestore.current = false;
      const key = await storeClientKey(normalized);
      setClientKey(key); setClientKeyOrigin("imported"); setClientIssuer(null); setSelected(CLIENT_SERVER_ID); setClientNotice("Ключ из QR-кода сохранён и добавлен в список серверов.");
    } catch (error) { setClientNotice(error instanceof Error ? error.message : "В QR-коде нет ключа Hysteria2."); }
    setScanVisible(false);
  };

  const applyVpnDnsSettings = async (providerId: string) => {
    setVpnDnsBusy(true); setVpnDnsError(null); setVpnDnsNotice(null);
    try {
      const next = getVpnDnsSettingsForProvider(providerId);
      await saveVpnDnsSettings(next);
      setVpnDns(next);
      setVpnDnsNotice(vpnState === "connected" ? "DNS сохранён; переподключитесь, чтобы применить его к Go-ядру." : "DNS сохранён и будет применён при следующем подключении.");
    } catch (error) { setVpnDnsError(error instanceof Error ? error.message : "Не удалось сохранить DNS."); }
    finally { setVpnDnsBusy(false); }
  };

  const applyCustomDns = async () => {
    const parsed = getCustomVpnDnsSettings(customDnsInput);
    if (!parsed.ok) { setVpnDnsError(parsed.error); return; }
    setVpnDnsBusy(true); setVpnDnsError(null);
    try {
      await saveVpnDnsSettings(parsed.settings);
      setVpnDns(parsed.settings); setDnsPickerVisible(false);
      setVpnDnsNotice("Свой DNS сохранён и будет применён при следующем подключении.");
    } catch (error) { setVpnDnsError(error instanceof Error ? error.message : "Не удалось сохранить DNS."); }
    finally { setVpnDnsBusy(false); }
  };

  const addDnsPreset = (presetId: string) => {
    void applyVpnDnsSettings(presetId);
    setDnsPickerVisible(false);
  };

  const applyNoToVpnSettings = async (enabled: boolean) => {
    if (!noToVpnLoaded) {
      setNoToVpnError("Параметры NoToVPN ещё загружаются. Повторите через мгновение.");
      return;
    }
    if (vpnState !== "disconnected") {
      setNoToVpnError("Чтобы изменить NoToVPN, дождитесь полного отключения VPN, сохраните правила и подключитесь снова. Живое обновление туннеля отключено для защиты соединения.");
      setNoToVpnNotice(null);
      return;
    }
    const parsedSites = parseNoToVpnSites(noToVpnSiteInput);
    if (!parsedSites.ok) { setNoToVpnError(parsedSites.error); setNoToVpnNotice(null); return; }
    if (parsedSites.domains.length > MAX_NO_TO_VPN_RULES) {
      setNoToVpnError(t("Можно сохранить не более {count} сайтов NoToVPN.", { count: MAX_NO_TO_VPN_RULES }));
      setNoToVpnNotice(null);
      return;
    }

    const next = { enabled, suffixes: [], sites: parsedSites.domains };
    setNoToVpnBusy(true);
    setNoToVpnError(null);
    setNoToVpnNotice(null);
    try {
      await saveNoToVpnSettings(next);
      setNoToVpnSettings(next);
      setNoToVpnSiteInput(parsedSites.domains.join(", "));
      setNoToVpnNotice(enabled
        ? "NoToVPN включён только для указанных доменов; правила применятся после переподключения VPN."
        : "NoToVPN выключен; правила применятся после переподключения VPN.");
    } catch (error) {
      setNoToVpnError(error instanceof Error ? error.message : "Не удалось применить настройки NoToVPN.");
    } finally {
      setNoToVpnBusy(false);
    }
  };

  const stopVpn = async () => {
    sessionRevision.current++; allowNativeRestore.current = false; expectedSession.current = undefined;
    setAttemptAccepted(false); setVpnState("disconnecting");
    try { await disconnectVpn(); setVpnError(null); setActiveServerId(undefined); }
    catch (error) { Alert.alert(t("Не удалось отключить VPN"), translateMessage(error instanceof Error ? error.message : "Повторите попытку.", language)); }
  };

  const handleVpnToggle = async () => {
    if (Platform.OS !== "android") {
      setVpnError("VPN работает только в установленной нативной Android-сборке. Web Preview и Expo Go не могут запустить системный VpnService.");
      return;
    }
    if (vpnState === "disconnecting") return;
    if (vpnState === "connected" || vpnState === "connecting" || vpnState === "reconnecting") {
      await stopVpn();
      return;
    }
    if (!currentServer) {
      setVpnError(clientBusy ? "Дождитесь получения персонального ключа или вставьте свой ключ." : "Получите персональный ключ или вставьте свой ключ. Обновление публичных серверов не обязательно.");
      return;
    }
    if (!noToVpnLoaded) {
      setNoToVpnError("Параметры NoToVPN ещё загружаются. Повторите через мгновение.");
      return;
    }
    const parsedSites = parseNoToVpnSites(noToVpnSiteInput);
    if (!parsedSites.ok) { setNoToVpnError(parsedSites.error); return; }
    const revision = ++sessionRevision.current;
    allowNativeRestore.current = false;
    setAttemptAccepted(false);
    setVpnState("connecting");
    setVpnError(null);
    try {
      const nextSettings = { ...noToVpnSettings, suffixes: [], sites: parsedSites.domains };
      await saveNoToVpnSettings(nextSettings);
      setNoToVpnSettings(nextSettings);
      setNoToVpnSiteInput(parsedSites.domains.join(", "));
      const dns = await loadVpnDnsSettings();
      if (revision !== sessionRevision.current) return;
      const sessionId = Crypto.randomUUID();
      expectedSession.current = sessionId;
      setActiveServerId(currentServer.id);
      await connectVpn(currentServer.uri, noToVpnSettings.enabled ? parsedSites.domains : [], dns, {
        profileId: currentServer.id, profileOrigin: currentServer.id === CLIENT_SERVER_ID ? clientKeyOrigin : "feed", sessionId,
      });
      if (revision === sessionRevision.current) setAttemptAccepted(true);
    }
    catch (error) {
      if (revision !== sessionRevision.current) return;
      const message = error instanceof Error ? error.message : "Проверьте конфигурацию и повторите попытку.";
      setVpnState("error");
      setVpnError(message);
      Alert.alert(t("Не удалось подключиться"), translateMessage(message, language));
    }
  };

  const statusLabels: Record<VpnState, string> = {
    disconnected: "ОТКЛЮЧЕНО",
    connecting: "ПОДКЛЮЧЕНИЕ",
    connected: "ПОДКЛЮЧЕНО",
    reconnecting: "ВОССТАНОВЛЕНИЕ",
    disconnecting: "ОТКЛЮЧЕНИЕ",
    error: "ОШИБКА",
  };
  const active = vpnState === "connected" || vpnState === "connecting" || vpnState === "reconnecting" || vpnState === "disconnecting";
  const statusColor = vpnState === "connected" ? COLORS.green : vpnState === "error" ? "#D9485F" : active ? COLORS.blue : COLORS.muted;

  const copyCard = async () => {
    try {
      await copyBankCardNumber((text) => Clipboard.setStringAsync(text));
      setCopied(true);
      setSupportNotice(null);
      setTimeout(() => setCopied(false), 1800);
    } catch {
      setCopied(false);
      setSupportNotice(t("Не удалось скопировать. Номер карты: {number}", { number: BANK_CARD_NUMBER }));
    }
  };
  const openSupportLink = async (destination: "email" | "telegram" | "bank" | "cybercord", failure: string) => {
    setSupportVisible(false);
    setSupportNotice(null);
    try { await openSupportDestination(destination, (url) => Linking.openURL(url)); }
    catch {
      setSupportNotice(failure);
      setSupportVisible(true);
    }
  };
  const openProject = async () => {
    setProjectNotice(null);
    try { await openSupportDestination("project", (url) => Linking.openURL(url)); }
    catch { setProjectNotice(t("Не удалось открыть ссылку. Откройте вручную: {url}", { url: PROJECT_YOUTUBE_URL })); }
  };
  const openOrganizationVideo = async () => {
    setProjectNotice(null);
    try { await Linking.openURL(SOCIOCYBERNEERING_VIDEO_URL); }
    catch { setProjectNotice(t("Не удалось открыть ссылку. Откройте вручную: {url}", { url: SOCIOCYBERNEERING_VIDEO_URL })); }
  };
  return (
    <ScreenContainer containerClassName="bg-[#F4F8FC]">
      <ScrollView contentContainerStyle={styles.content} showsVerticalScrollIndicator={false}>
        <View style={styles.topRow}>
          <View style={[styles.brandMark, { width: 56, height: 56, backgroundColor: "transparent" }]}><Image source={require("../../assets/images/icon.png")} style={{ width: 56, height: 56 }} resizeMode="contain" accessible={false} /></View>
          <View style={{ flex: 1, minWidth: 0 }}>
            <Text style={styles.brand}>CyberVPN</Text>
            <Text numberOfLines={1} adjustsFontSizeToFit minimumFontScale={0.78} style={{ color: "#34445A", fontFamily: brandFontLoaded ? "LatinModernSans" : undefined, fontSize: 9, letterSpacing: 1.5, lineHeight: 13, marginTop: 1 }}>SocioCyberneering Inc.</Text>
            <Text numberOfLines={1} adjustsFontSizeToFit minimumFontScale={0.72} style={styles.caption}>{t("ПРОСТО. БЫСТРО. БЕЗ ЛИШНЕГО.")}</Text>
          </View>
          <Pressable onPress={() => void updateFeed()} style={styles.refreshButton} accessibilityRole="button" accessibilityLabel={refreshing ? t("Обновление серверов") : t("Обновить серверы")} accessibilityState={{ busy: refreshing }}>
            <Animated.View style={{ transform: [{ rotate: refreshRotation.interpolate({ inputRange: [0, 1], outputRange: ["0deg", "360deg"] }) }] }}>
              <Svg width={23} height={23} viewBox="0 0 24 24"><Path d="M17.65 6.35A7.95 7.95 0 0 0 12 4a8 8 0 1 0 7.93 9h-2.02A6 6 0 1 1 12 6c1.66 0 3.14.69 4.22 1.78L13 11h7V4l-2.35 2.35Z" fill={COLORS.blue} /></Svg>
            </Animated.View>
          </Pressable>
        </View>

        <View style={styles.hero}>
          <View style={styles.statusRow}><View style={[styles.statusDot, { backgroundColor: statusColor }]} /><Text style={[styles.statusText, { color: statusColor }]}>{t(statusLabels[vpnState])}</Text></View>
          <VpnPlanet onPress={() => void handleVpnToggle()} connected={vpnState === "connected"} label={active ? t("Отключить VPN") : t("Подключить VPN")} />
          <Text style={styles.heroTitle}>{vpnState === "connected" ? t("Защищённое соединение") : vpnState === "error" ? t("Подключение не удалось") : t("Подключиться к VPN")}</Text>
          <Text style={styles.heroSub}>{vpnError !== null ? translateMessage(vpnError, language) : (vpnState === "connected" ? t("Туннель Hysteria2 активен") : vpnState === "disconnecting" ? t("Закрываем туннель…") : active ? t("Ожидаем ответа сервера…") : t("Нажмите, чтобы начать защищённое соединение"))}</Text>
          {vpnState === "error" ? <Pressable onPress={() => void stopVpn()} style={styles.actionSecondary}><Text style={styles.actionSecondaryText}>{t("Сбросить ошибку и отключить VPN")}</Text></Pressable> : null}
        </View>

        <View style={styles.sectionHead}><Text style={styles.sectionTitle}>{t("Сервер")}</Text><Pressable onPress={() => void updateFeed()}><Text style={styles.blueText}>{refreshing ? t("Проверяем…") : t("Обновить")}</Text></Pressable></View>
        <Pressable style={styles.serverCard} onPress={() => {
          if (active) { Alert.alert(t("Сначала отключите VPN"), t("Чтобы сменить сервер, сначала остановите текущее соединение.")); return; }
          if (serverChoices.length > 0) setConfigPickerVisible(true);
        }} accessibilityRole="button" accessibilityLabel={t("Выбрать конфигурацию сервера")}>
          <View style={styles.flag}><MaterialCommunityIcons name="server-network-outline" size={21} color={COLORS.blue} /></View>
          <View style={{ flex: 1 }}><Text style={styles.serverName}>{currentServer ? t(currentServer.name) : (refreshing ? t("Загружаем список…") : t("Нет доступных серверов"))}</Text><Text style={styles.serverDetail}>{currentServer ? `#${String(serverChoices.findIndex((server) => server.id === currentServer.id) + 1).padStart(2, "0")} · ` : ""}{serverCountLabel} · {serverCountry ?? t("локация неизвестна")} · Hysteria2</Text></View>
          {refreshing ? <ActivityIndicator color={COLORS.blue} /> : <MaterialCommunityIcons name="chevron-right" size={23} color={COLORS.muted} />}
        </Pressable>
        <View style={[styles.supportCard, { marginTop: 10, padding: 13 }]}>
          <View style={{ flexDirection: "row", alignItems: "center", gap: 8 }}><MaterialCommunityIcons name="key-chain-variant" size={19} color={COLORS.blue} /><Text style={[styles.sectionTitle, { flex: 1, fontSize: 14 }]}>{t("Персональный ключ Hysteria2 / AnyTLS")}</Text>{clientBusy ? <ActivityIndicator color={COLORS.blue} size="small" /> : null}</View>
          <Text style={styles.footnote}>{t("Hysteria2 поддерживается. AnyTLS требует отдельного ядра и пока недоступен.")}</Text>
          <Text style={styles.serverDetail}>{clientKey ? t("USER_ID: {id} · ключ сохранён", { id: clientUserId ?? "…" }) : t("Получите ключ через API или вставьте свой; публичный список не обязателен.")}</Text>
          <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 7, marginTop: 9 }}>
            <Pressable onPress={() => void requestProvision(clientKey ? "recreate" : "create")} disabled={clientBusy} style={{ paddingVertical: 7, paddingHorizontal: 10, backgroundColor: COLORS.pale, borderRadius: 9 }}><Text style={{ color: COLORS.blue, fontWeight: "700", fontSize: 11 }}>{clientKey ? t("Пересоздать ключ") : t("Получить ключ")}</Text></Pressable>
            <Pressable onPress={() => void pasteClientKey()} style={{ paddingVertical: 7, paddingHorizontal: 10, backgroundColor: COLORS.pale, borderRadius: 9 }}><Text style={{ color: COLORS.blue, fontWeight: "700", fontSize: 11 }}>{t("Вставить")}</Text></Pressable>
            <Pressable onPress={() => void openQrScanner()} style={{ paddingVertical: 7, paddingHorizontal: 10, backgroundColor: COLORS.pale, borderRadius: 9 }}><Text style={{ color: COLORS.blue, fontWeight: "700", fontSize: 11 }}>{t("Сканировать QR")}</Text></Pressable>
            {clientKey ? <Pressable onPress={() => setQrVisible(true)} style={{ paddingVertical: 7, paddingHorizontal: 10, backgroundColor: COLORS.pale, borderRadius: 9 }}><Text style={{ color: COLORS.blue, fontWeight: "700", fontSize: 11 }}>{t("Показать QR")}</Text></Pressable> : null}
          </View>
          {clientIssuer ? <Text style={styles.serverDetail}>{t("Сервер выдачи: {server}. Пересоздание запрашивается у него.", { server: clientIssuer })}</Text> : null}
          {clientNotice ? <Text style={[styles.footnote, { marginTop: 6 }]}>{translateMessage(clientNotice, language)}</Text> : null}
        </View>
        <Text style={styles.feedNote}>{feedError ? t("Публичный список недоступен. Персональный и свой ключ работают независимо от него.") : updatedAt ? t("Список проверен {time}", { time: updatedAt.toLocaleTimeString(language === "ru" ? "ru-RU" : "en-US", { hour: "2-digit", minute: "2-digit" }) }) : t("Источник: sociocyber1/txt · README.md")}</Text>

        <Pressable onPress={() => { setSupportNotice(null); setSupportVisible(true); }} style={styles.supportCard} accessibilityRole="button">
          <View style={styles.supportIntro}><MaterialCommunityIcons name="heart-outline" size={27} color={COLORS.blue} /><View style={{ flex: 1 }}><Text style={styles.supportTitle}>{t("Поддержать автора")}</Text><Text style={styles.supportSub}>{t("Показать реквизиты")}</Text></View><MaterialCommunityIcons name="chevron-right" size={23} color={COLORS.muted} /></View>
        </Pressable>
        <View style={[styles.supportCard, { marginTop: 12 }]}>
          <Text style={styles.sectionTitle}>{t("О проекте")}</Text>
          <Text style={[styles.supportTitle, { marginTop: 8 }]}>{ORGANIZATION_NAME}</Text>
          <Pressable onPress={() => void openProject()} style={[styles.actionSecondary, { marginTop: 12, marginBottom: 0 }]} accessibilityRole="link">
            <Text style={styles.actionSecondaryText}>{t("Материалы о проекте на YouTube")}</Text>
          </Pressable>
          <Pressable onPress={() => void openOrganizationVideo()} style={styles.actionSecondary} accessibilityRole="link">
            <Text style={styles.actionSecondaryText}>{t("SocioCyberneering Inc. · видео с 22:42")}</Text>
          </Pressable>
          {projectNotice ? <Text style={[styles.footnote, { color: "#D9485F" }]}>{translateMessage(projectNotice, language)}</Text> : null}
        </View>
        <View style={[styles.supportCard, { marginTop: 12 }]}>
          <Text style={styles.sectionTitle}>{t("DNS через VPN")}</Text>
          <Text style={[noToVpnStyles.description, { marginTop: 5 }]}>{t("Обычные DNS-запросы идут через Hysteria-туннель к Go-ядру; прямого DNS fallback здесь нет.")}</Text>
          <Text style={[noToVpnStyles.description, { marginTop: 10 }]}>{t("DNS-запросы отправляются Go-ядром внутри Hysteria-туннеля к выбранному провайдеру. Сам факт VPN-соединения при этом не скрывается.")}</Text>
          <Pressable onPress={() => setDnsPickerVisible(true)} disabled={!vpnDnsLoaded || vpnDnsBusy || active} style={[noToVpnStyles.saveButton, { marginTop: 10 }]} accessibilityRole="button">
            <Text style={noToVpnStyles.saveText}>{t("{provider} · Изменить", { provider: PUBLIC_DNS_PRESETS.find((preset) => preset.id === getVpnDnsProviderId(vpnDns))?.name ?? (getVpnDnsProviderId(vpnDns) === "custom" ? t("Свой DNS · {servers}", { servers: vpnDns.servers.join(", ") }) : t("Выбрать DNS-сервер")) })}</Text>
          </Pressable>
          {vpnDnsBusy ? <ActivityIndicator color={COLORS.blue} style={{ marginTop: 8 }} /> : null}
          {vpnDnsError ? <Text style={noToVpnStyles.error}>{translateMessage(vpnDnsError, language)}</Text> : null}
          {vpnDnsNotice ? <Text style={noToVpnStyles.notice}>{translateMessage(vpnDnsNotice, language)}</Text> : null}
        </View>
        <View style={[styles.supportCard, { marginTop: 12 }]}>
          <View style={noToVpnStyles.header}>
            <View style={{ flex: 1 }}>
              <Text style={styles.sectionTitle}>NoToVPN</Text>
              <Text style={noToVpnStyles.description}>{t("Напрямую идут IP из DNS-ответов выбранных доменов; общий CDN-IP может временно затронуть другие домены.")}</Text>
            </View>
            <Switch
              value={noToVpnSettings.enabled}
              onValueChange={(enabled) => void applyNoToVpnSettings(enabled)}
              disabled={!noToVpnLoaded || noToVpnBusy || vpnState !== "disconnected"}
              trackColor={{ false: "#D4DDE8", true: "#91C6FF" }}
              thumbColor={noToVpnSettings.enabled ? COLORS.blue : "#FFFFFF"}
              accessibilityLabel={t("Включить или выключить NoToVPN")}
            />
          </View>
          <Text style={[noToVpnStyles.description, { marginTop: 10 }]}>{t("Список сайтов подготовлен как стартовый пример. NoToVPN выключен, пока вы сами его не включите.")}</Text>
          <Text style={[noToVpnStyles.description, { marginTop: 12 }]}>{t("Сайты (без https:// и пути; домен с точкой в начале включает поддомены)")}</Text>
          <TextInput
            value={noToVpnSiteInput}
            onChangeText={(value) => { setNoToVpnSiteInput(value); setNoToVpnError(null); setNoToVpnNotice(null); }}
            editable={noToVpnLoaded && !noToVpnBusy && vpnState === "disconnected"}
            placeholder="vk.ru, mail.ru, yandex.ru"
            placeholderTextColor="#9AA7B7"
            multiline
            autoCapitalize="none"
            autoCorrect={false}
            style={noToVpnStyles.input}
            accessibilityLabel={t("Сайты для обхода VPN; домены с точкой в начале включают поддомены")}
          />
          <Pressable
            onPress={() => void applyNoToVpnSettings(noToVpnSettings.enabled)}
            disabled={!noToVpnLoaded || noToVpnBusy || vpnState !== "disconnected"}
            style={({ pressed }) => [noToVpnStyles.saveButton, pressed && { opacity: 0.8 }, (!noToVpnLoaded || noToVpnBusy) && { opacity: 0.5 }]}
            accessibilityRole="button"
          >
            {noToVpnBusy ? <ActivityIndicator color={COLORS.blue} /> : <Text style={noToVpnStyles.saveText}>{t("Сохранить исключения")}</Text>}
          </Pressable>
          <Text style={noToVpnStyles.helper}>
            {t("DNS-запросы обычного VPN-трафика идут внутри Hysteria-туннеля. Для NoToVPN исключений домен разрешается напрямую через DNS физической сети; этот DNS-запрос не проходит через VPN.")}</Text>
          <Text style={noToVpnStyles.warning}>
            {t("Исключение сопоставляет домен через DNS и направляет напрямую только IP, полученные для него. Маршрут выбирается по IP из DNS-ответа: общий CDN-IP может временно обходить VPN и для других доменов до истечения TTL. Приложения с собственным DoH могут не раскрыть домен. Это не строгий доменный firewall.")}</Text>
          {noToVpnError ? <Text style={noToVpnStyles.error}>{translateMessage(noToVpnError, language)}</Text> : null}
          {noToVpnNotice ? <Text style={noToVpnStyles.notice}>{translateMessage(noToVpnNotice, language)}</Text> : null}
        </View>
        <Text style={styles.footnote}>{t("Конфигурации обновляются из открытого репозитория. Для создания VPN Android запросит системное разрешение.")}</Text>
      </ScrollView>

      <Modal visible={dnsPickerVisible} transparent animationType="slide" statusBarTranslucent onRequestClose={() => setDnsPickerVisible(false)}>
        <View style={styles.pickerScrim}>
          <Pressable style={StyleSheet.absoluteFill} onPress={() => setDnsPickerVisible(false)} accessibilityLabel={t("Закрыть список DNS")} />
          <View style={styles.pickerSheet}>
            <View style={styles.handle} />
            <View style={styles.pickerHeader}>
              <View style={{ flex: 1 }}><Text style={styles.sheetTitle}>{t("Бесплатные публичные DNS")}</Text><Text style={styles.pickerCount}>{t("Выберите один публичный DNS-сервер")}</Text></View>
              <Pressable onPress={() => setDnsPickerVisible(false)} style={styles.pickerClose} accessibilityRole="button" accessibilityLabel={t("Закрыть")}><MaterialCommunityIcons name="close" size={20} color={COLORS.muted} /></Pressable>
            </View>
            <ScrollView style={styles.pickerList} contentContainerStyle={{ paddingBottom: 8 }} showsVerticalScrollIndicator keyboardShouldPersistTaps="handled">
              {PUBLIC_DNS_PRESETS.map((preset) => <Pressable key={preset.id} onPress={() => addDnsPreset(preset.id)} style={({ pressed }) => [styles.dnsPresetRow, pressed && { opacity: 0.82 }]} accessibilityRole="button">
                <View style={{ flex: 1 }}><Text style={styles.serverName}>{preset.name}{getVpnDnsProviderId(vpnDns) === preset.id ? t(" · выбран") : ""}</Text><Text style={styles.serverDetail}>{t(preset.detail)}</Text><Text style={styles.dnsPresetServers}>{preset.servers.join(" · ")}</Text></View>
                <MaterialCommunityIcons name={getVpnDnsProviderId(vpnDns) === preset.id ? "check-circle" : "chevron-right"} size={22} color={COLORS.blue} />
              </Pressable>)}
              <View style={{ marginTop: 16 }}>
                <Text style={styles.serverName}>{t("Свой DNS-сервер")}</Text>
                <Text style={styles.pickerCount}>{t("Один или два IP-адреса IPv4/IPv6 через запятую. Например: 1.1.1.1, 8.8.8.8")}</Text>
                <TextInput value={customDnsInput} onChangeText={(text) => { setCustomDnsInput(text); setVpnDnsError(null); }} autoCapitalize="none" autoCorrect={false} placeholder={t("IP-адрес DNS")} style={noToVpnStyles.input} accessibilityLabel={t("Свой DNS-сервер: IP-адрес")} />
                <Pressable disabled={vpnDnsBusy || active} onPress={() => void applyCustomDns()} style={noToVpnStyles.saveButton}><Text style={noToVpnStyles.saveText}>{t("Сохранить свой DNS")}</Text></Pressable>
                {vpnDnsError ? <Text style={noToVpnStyles.error}>{translateMessage(vpnDnsError, language)}</Text> : null}
              </View>
              <Text style={styles.pickerCount}>{t("DNS-содержимое проходит внутри VPN-туннеля до Go-ядра, затем запрос отправляется выбранному провайдеру.")}</Text>
            </ScrollView>
          </View>
        </View>
      </Modal>

      <Modal visible={configPickerVisible} transparent animationType="slide" statusBarTranslucent onRequestClose={() => setConfigPickerVisible(false)}>
        <View style={styles.pickerScrim}>
          <Pressable style={StyleSheet.absoluteFill} onPress={() => setConfigPickerVisible(false)} accessibilityLabel={t("Закрыть список конфигураций")} />
          <View style={styles.pickerSheet}>
            <View style={styles.handle} />
            <View style={styles.pickerHeader}>
              <View style={{ flex: 1 }}><Text style={styles.sheetTitle}>{t("Выбор конфигурации")}</Text><Text style={styles.pickerCount}>{t("{servers} · выберите один", { servers: serverCountLabel })}</Text></View>
              <Pressable onPress={() => setConfigPickerVisible(false)} style={styles.pickerClose} accessibilityRole="button" accessibilityLabel={t("Закрыть")}><MaterialCommunityIcons name="close" size={20} color={COLORS.muted} /></Pressable>
            </View>
            <ScrollView style={styles.pickerList} contentContainerStyle={{ paddingBottom: 8 }} showsVerticalScrollIndicator keyboardShouldPersistTaps="handled">
              {serverChoices.map((server, index) => {
                const isSelected = server.id === selected;
                return <Pressable key={server.id} onPress={() => { setSelected(server.id); setConfigPickerVisible(false); }} style={({ pressed }) => [styles.pickerRow, isSelected && styles.pickerRowSelected, pressed && { opacity: 0.82 }]} accessibilityRole="button" accessibilityState={{ selected: isSelected }}>
                  <View style={[styles.pickerIndex, isSelected && styles.pickerIndexSelected]}><Text style={[styles.pickerIndexText, isSelected && { color: COLORS.green }]}>{String(index + 1).padStart(2, "0")}</Text></View>
                  <View style={{ flex: 1 }}><Text style={styles.serverName} numberOfLines={1}>{t(server.name)}</Text><Text style={styles.serverDetail} numberOfLines={1}>{t("Hysteria2 · конфигурация #{number}", { number: String(index + 1).padStart(2, "0") })}</Text></View>
                  <MaterialCommunityIcons name={isSelected ? "check-circle" : "chevron-right"} size={21} color={isSelected ? COLORS.green : COLORS.muted} />
                </Pressable>;
              })}
            </ScrollView>
          </View>
        </View>
      </Modal>

      <Modal visible={qrVisible} transparent animationType="fade" onRequestClose={() => setQrVisible(false)}>
        <View style={styles.pickerScrim}><Pressable style={StyleSheet.absoluteFill} onPress={() => setQrVisible(false)} /><View style={{ backgroundColor: COLORS.white, borderRadius: 20, padding: 24, alignItems: "center", gap: 14, marginHorizontal: 20 }}><Text style={styles.sheetTitle}>{t("QR-ключ Hysteria2")}</Text><Text style={styles.serverDetail}>{t("Код создан локально на устройстве.")}</Text>{clientKey ? <QRCode value={clientKey} size={220} backgroundColor="white" color="#101D2D" /> : null}<Pressable onPress={() => setQrVisible(false)} style={styles.actionSecondary}><Text style={styles.actionSecondaryText}>{t("Закрыть")}</Text></Pressable></View></View>
      </Modal>
      <Modal visible={scanVisible} animationType="slide" onRequestClose={() => setScanVisible(false)}>
        <View style={{ flex: 1, backgroundColor: "#0B1018" }}><CameraView style={{ flex: 1 }} facing="back" barcodeScannerSettings={{ barcodeTypes: ["qr"] }} onBarcodeScanned={({ data }) => void acceptScannedKey(data)} /><Pressable onPress={() => setScanVisible(false)} style={{ padding: 18, alignItems: "center" }}><Text style={{ color: "white", fontWeight: "700" }}>{t("Закрыть сканер")}</Text></Pressable></View>
      </Modal>
      <Modal visible={supportVisible} transparent animationType="fade" onRequestClose={() => setSupportVisible(false)}>
        <Pressable style={styles.scrim} onPress={() => setSupportVisible(false)}>
          <Pressable style={styles.sheet} onPress={(event) => event.stopPropagation()}>
            <View style={styles.handle} /><Text style={styles.sheetTitle}>{t("Поддержать автора")}</Text>
            <Text style={styles.supportCopy}>{t("Если вы считаете эту работу полезной — можно помочь деньгами. Коротко, без драматургии: автор делает всё сам, из своего кармана и бесплатно, а подписки, инструменты, сервера и время на них расходуются вполне материально.")}</Text>
            <Text style={[styles.bankName, { marginTop: 14 }]}>{t("Сбер")}</Text><Text style={styles.sheetCard}>{BANK_CARD_NUMBER}</Text>
            <Pressable style={styles.actionPrimary} onPress={() => void copyCard()}><Text style={styles.actionPrimaryText}>{copied ? t("Номер скопирован") : t("Скопировать номер карты")}</Text></Pressable>
            {supportNotice ? <Text style={[styles.footnote, { color: "#D9485F", marginBottom: 8 }]}>{translateMessage(supportNotice, language)}</Text> : null}
            <Pressable style={styles.actionSecondary} onPress={() => void openSupportLink("bank", t("Не удалось открыть Сбер. Скопируйте номер карты и откройте приложение банка вручную."))}><Text style={styles.actionSecondaryText}>{t("Открыть приложение Сбер")}</Text></Pressable>
            <Text style={styles.sbpHint}>{t("Ссылка открывает Сбербанк Онлайн, но не конкретный экран СБП. Для перевода выберите СБП вручную; автоматический перевод не выполняется.")}</Text>
            <Text style={[styles.bankName, { marginTop: 14, marginBottom: 7 }]}>{t("Другие проекты")}</Text>
            <Pressable style={styles.actionSecondary} onPress={() => void openSupportLink("cybercord", t("Не удалось открыть ссылку. Откройте вручную: {url}", { url: CYBERCORD_REPOSITORY_URL }))} accessibilityRole="link"><Text style={styles.actionSecondaryText}>CyberCord · GitHub</Text></Pressable>
            <Text style={[styles.bankName, { marginTop: 14, marginBottom: 7 }]}>{t("Связаться с автором")}</Text>
            <Pressable style={styles.actionSecondary} onPress={() => void openSupportLink("email", t("Не удалось открыть почту. Напишите автору: sociocyber1@gmail.com"))} accessibilityRole="link"><Text style={styles.actionSecondaryText}>sociocyber1@gmail.com</Text></Pressable>
            <Pressable style={styles.actionSecondary} onPress={() => void openSupportLink("telegram", t("Не удалось открыть Telegram. Найдите автора: @sc_sinus (https://t.me/sc_sinus)"))} accessibilityRole="link"><Text style={styles.actionSecondaryText}>Telegram · @sc_sinus</Text></Pressable>
            <Pressable onPress={() => setSupportVisible(false)} style={styles.cancel}><Text style={styles.cancelText}>{t("Закрыть")}</Text></Pressable>
          </Pressable>
        </Pressable>
      </Modal>
    </ScreenContainer>
  );
}

const styles = StyleSheet.create({
  screen: { flex: 1, backgroundColor: COLORS.bg }, content: { paddingHorizontal: 22, paddingTop: 18, paddingBottom: 36 }, topRow: { flexDirection: "row", alignItems: "center", gap: 12, marginBottom: 16 }, brandMark: { width: 42, height: 42, borderRadius: 14, alignItems: "center", justifyContent: "center", backgroundColor: COLORS.blue }, brandMarkText: { color: COLORS.white, fontSize: 23, fontWeight: "800" }, brand: { color: COLORS.ink, fontSize: 19, fontWeight: "800", letterSpacing: -0.5 }, caption: { color: COLORS.muted, fontSize: 9, fontWeight: "700", letterSpacing: 1.05, marginTop: 2 }, refreshButton: { width: 42, height: 42, alignItems: "center", justifyContent: "center", borderRadius: 14, backgroundColor: COLORS.white, borderWidth: 1, borderColor: COLORS.line }, refreshGlyph: { color: COLORS.blue, fontSize: 24, fontWeight: "600" }, hero: { backgroundColor: COLORS.white, borderRadius: 26, paddingVertical: 25, alignItems: "center", borderWidth: 1, borderColor: COLORS.line, marginBottom: 23 }, statusRow: { flexDirection: "row", alignItems: "center", gap: 7 }, statusDot: { width: 7, height: 7, borderRadius: 5 }, statusText: { color: COLORS.muted, fontSize: 11, fontWeight: "800", letterSpacing: 1.3 }, powerButton: { width: 128, height: 128, borderRadius: 64, marginTop: 20, alignItems: "center", justifyContent: "center", backgroundColor: COLORS.pale }, powerRing: { width: 94, height: 94, borderRadius: 47, alignItems: "center", justifyContent: "center", backgroundColor: COLORS.blue, elevation: 8, shadowColor: COLORS.blue, shadowOpacity: 0.22, shadowRadius: 16, shadowOffset: { width: 0, height: 8 } }, powerGlyph: { width: 44, height: 44, borderRadius: 22, borderWidth: 5, borderColor: COLORS.white, borderTopColor: "transparent", alignItems: "center", justifyContent: "center" }, powerStem: { position: "absolute", top: -5, width: 5, height: 24, borderRadius: 3, backgroundColor: COLORS.white }, heroTitle: { color: COLORS.ink, fontSize: 18, fontWeight: "700", marginTop: 17 }, heroSub: { color: COLORS.muted, fontSize: 12, marginTop: 5 }, sectionHead: { flexDirection: "row", justifyContent: "space-between", alignItems: "center", marginBottom: 10 }, sectionTitle: { color: COLORS.ink, fontSize: 16, fontWeight: "700" }, blueText: { color: COLORS.blue, fontSize: 13, fontWeight: "700" }, serverCard: { minHeight: 72, backgroundColor: COLORS.white, borderRadius: 18, borderWidth: 1, borderColor: COLORS.line, padding: 14, flexDirection: "row", alignItems: "center", gap: 12 }, flag: { width: 42, height: 42, borderRadius: 14, backgroundColor: COLORS.pale, justifyContent: "center", alignItems: "center" }, serverName: { color: COLORS.ink, fontSize: 14, fontWeight: "700" }, serverDetail: { color: COLORS.muted, fontSize: 12, marginTop: 3 }, chevron: { color: COLORS.muted, fontSize: 26, marginLeft: 8 }, feedNote: { color: COLORS.muted, fontSize: 11, marginTop: 8, marginBottom: 19 }, supportCard: { backgroundColor: COLORS.white, borderWidth: 1, borderColor: COLORS.line, borderRadius: 20, padding: 17 }, supportIntro: { flexDirection: "row", alignItems: "center", gap: 11 }, heart: { color: COLORS.blue, fontSize: 28, lineHeight: 34 }, supportTitle: { color: COLORS.ink, fontSize: 15, fontWeight: "700" }, supportSub: { color: COLORS.muted, fontSize: 11, marginTop: 2 }, supportCopy: { color: "#596A7E", fontSize: 12, lineHeight: 18, marginTop: 12 }, requisites: { marginTop: 14, borderRadius: 14, borderWidth: 1, borderColor: COLORS.line, backgroundColor: "#F9FBFD", minHeight: 62, paddingHorizontal: 13, flexDirection: "row", alignItems: "center", justifyContent: "space-between" }, bankName: { color: COLORS.muted, fontSize: 10, fontWeight: "700" }, cardNumber: { color: COLORS.ink, fontSize: 17, letterSpacing: 0.7, fontWeight: "800", marginTop: 3 }, copied: { color: COLORS.green, fontSize: 12, fontWeight: "700", marginTop: 10 }, pickerScrim: { flex: 1, justifyContent: "flex-end", backgroundColor: "rgba(9,22,39,0.42)" }, pickerSheet: { maxHeight: "88%", backgroundColor: COLORS.white, borderTopLeftRadius: 24, borderTopRightRadius: 24, paddingHorizontal: 18, paddingTop: 11, paddingBottom: Platform.OS === "web" ? 18 : 24 }, pickerHeader: { flexDirection: "row", alignItems: "center", marginBottom: 12 }, pickerCount: { color: COLORS.muted, fontSize: 11, marginTop: 4 }, pickerClose: { width: 36, height: 36, borderRadius: 11, borderWidth: 1, borderColor: COLORS.line, alignItems: "center", justifyContent: "center" }, pickerList: { flexGrow: 0, flexShrink: 1, height: 420 }, dnsPresetRow: { minHeight: 72, paddingHorizontal: 12, paddingVertical: 10, marginBottom: 7, flexDirection: "row", alignItems: "center", gap: 11, borderRadius: 13, borderWidth: 1, borderColor: COLORS.line, backgroundColor: "#F9FBFD" }, dnsPresetServers: { color: COLORS.green, fontFamily: "monospace", fontSize: 10, marginTop: 5 }, pickerRow: { minHeight: 65, paddingHorizontal: 10, paddingVertical: 9, marginBottom: 7, flexDirection: "row", alignItems: "center", gap: 11, borderRadius: 13, borderWidth: 1, borderColor: COLORS.line, backgroundColor: "#F9FBFD" }, pickerRowSelected: { borderColor: COLORS.blue, backgroundColor: COLORS.pale }, pickerIndex: { width: 38, height: 38, borderRadius: 11, backgroundColor: COLORS.pale, borderWidth: 1, borderColor: COLORS.line, alignItems: "center", justifyContent: "center" }, pickerIndexSelected: { borderColor: COLORS.blue }, pickerIndexText: { color: COLORS.blue, fontFamily: "monospace", fontSize: 13, fontWeight: "800" }, footnote: { textAlign: "center", color: COLORS.muted, fontSize: 10, lineHeight: 15, marginTop: 17, paddingHorizontal: 7 }, scrim: { flex: 1, justifyContent: "flex-end", backgroundColor: "rgba(9,22,39,0.42)" }, sheet: { backgroundColor: COLORS.white, borderTopLeftRadius: 26, borderTopRightRadius: 26, paddingHorizontal: 23, paddingTop: 11, paddingBottom: Platform.OS === "web" ? 25 : 36 }, handle: { width: 38, height: 4, borderRadius: 3, backgroundColor: "#D4DDE8", alignSelf: "center", marginBottom: 18 }, sheetTitle: { color: COLORS.ink, fontSize: 18, fontWeight: "800" }, sheetCard: { color: COLORS.muted, fontSize: 15, fontWeight: "700", marginTop: 6, marginBottom: 17 }, actionPrimary: { height: 50, borderRadius: 14, backgroundColor: COLORS.blue, alignItems: "center", justifyContent: "center", marginBottom: 9 }, actionPrimaryText: { color: COLORS.white, fontSize: 14, fontWeight: "700" }, actionSecondary: { height: 49, borderRadius: 14, borderWidth: 1, borderColor: COLORS.line, alignItems: "center", justifyContent: "center", marginBottom: 9, backgroundColor: COLORS.white }, actionSecondaryText: { color: COLORS.ink, fontSize: 14, fontWeight: "700" }, sbpHint: { color: COLORS.muted, fontSize: 11, lineHeight: 16, marginTop: 2 }, cancel: { alignItems: "center", paddingTop: 15, paddingBottom: 4 }, cancelText: { color: COLORS.blue, fontSize: 14, fontWeight: "700" },
});
