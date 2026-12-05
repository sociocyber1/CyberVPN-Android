import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { ActivityIndicator, FlatList, Image, Platform, Pressable, RefreshControl, Switch, Text, TextInput, View } from "react-native";
import { MaterialCommunityIcons } from "@expo/vector-icons";
import { ScreenContainer } from "@/components/screen-container";
import { useI18n } from "@/lib/i18n";
import { type FirewallSettings, type InstalledVpnApp, listInstalledApps, openAndroidVpnSettings, readFirewallSettings, readVpnStatus, saveExcludedApplications, saveFirewallSettings } from "@/lib/vpn-native";

const C = { bg: "#F4F8FC", panel: "#FFFFFF", edge: "#E3EAF2", text: "#101D2D", muted: "#708095", neon: "#2386F4", warn: "#916A25", red: "#D9485F" };
const empty: FirewallSettings = { enabled: false, blockAll: false, blockedPackages: [], excludedPackages: [], lockdownEnabled: false, alwaysOn: false, hasSavedConfig: false };

function LauncherIcon({ item }: { item: InstalledVpnApp }) {
  const [failedUri, setFailedUri] = useState<string | null>(null);
  return <View style={{ width: 40, height: 40, borderRadius: 10, alignItems: "center", justifyContent: "center", overflow: "hidden", backgroundColor: "#E7F2FF" }}>
    {item.iconUri && failedUri !== item.iconUri ? <Image source={{ uri: item.iconUri }} onError={() => setFailedUri(item.iconUri ?? null)} style={{ width: 34, height: 34 }} resizeMode="contain" /> : <MaterialCommunityIcons name="application-outline" size={23} color={C.neon} />}
  </View>;
}

export default function FirewallScreen() {
  const { t, language } = useI18n();
  const [apps, setApps] = useState<InstalledVpnApp[]>([]);
  const [settings, setSettings] = useState<FirewallSettings>(empty);
  const [vpnState, setVpnState] = useState("disconnected");
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [details, setDetails] = useState(false);
  const [search, setSearch] = useState("");
  const [error, setError] = useState<string | null>(null);
  const updating = useRef(false);

  const refresh = useCallback(async () => {
    if (Platform.OS !== "android") { setError("Список приложений доступен в установленной Android-сборке."); setLoading(false); return; }
    if (updating.current) return;
    try {
      const [appList, policy, status] = await Promise.all([listInstalledApps(), readFirewallSettings(), readVpnStatus()]);
      if (updating.current) return;
      setApps(appList); setSettings(policy); setVpnState(status.state); setError(null);
    } catch (e) { setError(e instanceof Error ? e.message : "Не удалось получить список приложений."); }
    finally { setLoading(false); }
  }, []);
  useEffect(() => { const initial = setTimeout(() => void refresh(), 0); const timer = setInterval(() => void refresh(), 4000); return () => { clearTimeout(initial); clearInterval(timer); }; }, [refresh]);
  const excluded = useMemo(() => new Set(settings.excludedPackages), [settings.excludedPackages]);
  const visible = useMemo(() => apps.filter((app) => `${app.label} ${app.packageName}`.toLocaleLowerCase(language).includes(search.trim().toLocaleLowerCase(language))), [apps, search, language]);
  const canEdit = vpnState === "disconnected" && !settings.enabled && !settings.lockdownEnabled && !busy;

  const save = async (packages: string[]) => {
    if (!canEdit || updating.current) return;
    updating.current = true; setBusy(true); setError(null);
    try { setSettings(await saveExcludedApplications(packages)); }
    catch (e) { setError(e instanceof Error ? e.message : "Не удалось сохранить исключения."); }
    finally { updating.current = false; setBusy(false); }
  };
  const toggle = (pkg: string) => {
    const next = new Set(excluded);
    if (next.has(pkg)) next.delete(pkg); else next.add(pkg);
    void save([...next]);
  };
  const allVisibleSelected = visible.length > 0 && visible.every((app) => excluded.has(app.packageName));
  const toggleVisible = () => {
    const next = new Set(excluded);
    visible.forEach((app) => { if (allVisibleSelected) next.delete(app.packageName); else next.add(app.packageName); });
    void save([...next]);
  };
  const clearLegacyFirewall = async () => {
    if (updating.current) return;
    updating.current = true; setBusy(true); setError(null);
    try { setSettings(await saveFirewallSettings({ enabled: false, blockAll: false, blockedPackages: [] })); }
    catch (e) { setError(e instanceof Error ? e.message : "Не удалось отключить старые правила."); }
    finally { updating.current = false; setBusy(false); }
  };

  return <ScreenContainer containerClassName="bg-[#F4F8FC]">
    <View style={{ flex: 1, minHeight: 0, paddingHorizontal: 18, paddingTop: 12 }}>
      <View style={{ flexDirection: "row", alignItems: "center", gap: 10, marginBottom: 12 }}>
        <MaterialCommunityIcons name="apps" size={28} color={C.neon} />
        <View style={{ flex: 1 }}><Text style={{ color: C.text, fontSize: 21, fontWeight: "800" }}>{t("Приложения")}</Text><Text style={{ color: C.muted, fontSize: 11, marginTop: 2 }}>{t("{count} исключено из VPN", { count: excluded.size })}</Text></View>
        <Pressable onPress={() => setDetails((value) => !value)} accessibilityRole="button" accessibilityLabel={t(details ? "Свернуть подсказки" : "Развернуть подсказки")} accessibilityState={{ expanded: details }} style={{ padding: 8 }}><MaterialCommunityIcons name={details ? "chevron-up" : "chevron-down"} size={22} color={C.neon} /><Text style={{ color: C.neon, fontSize: 10 }}>{t("Подробнее")}</Text></Pressable>
      </View>
      {details ? <View style={{ borderWidth: 1, borderColor: C.edge, borderRadius: 12, backgroundColor: C.panel, padding: 12, marginBottom: 10 }}>
        <Text style={{ color: C.muted, fontSize: 12, lineHeight: 18 }}>{t("Включите переключатель у приложения, чтобы оно работало напрямую, без VPN. Это не блокировка: сервисы увидят обычный IP вашего подключения. Изменяйте список при отключённом VPN; настройки применятся при следующем подключении.")}</Text>
        <Text style={{ color: C.warn, fontSize: 12, lineHeight: 18, marginTop: 6 }}>{t("Android «Блокировать подключения без VPN» не разрешает такие исключения. Этот системный режим нужно выключить, если вы хотите прямую сеть для выбранных приложений.")}</Text>
        <Pressable onPress={() => void openAndroidVpnSettings().catch((e) => setError(e instanceof Error ? e.message : "Не удалось открыть настройки Android."))} style={{ paddingTop: 8 }}><Text style={{ color: C.neon, fontWeight: "700", fontSize: 12 }}>{t("Настройки Android VPN")}</Text></Pressable>
      </View> : null}
      {settings.enabled || settings.blockAll ? <Pressable disabled={busy} onPress={() => void clearLegacyFirewall()} style={{ borderWidth: 1, borderColor: C.warn, borderRadius: 10, padding: 10, marginBottom: 10 }}><Text style={{ color: C.warn, fontSize: 12 }}>{t("Отключить прежние блокировки, чтобы настроить исключения")}</Text></Pressable> : null}
      {settings.lockdownEnabled ? <Text style={{ color: C.warn, fontSize: 12, marginBottom: 8 }}>{t("Исключения недоступны: Android блокирует подключения без VPN.")}</Text> : vpnState !== "disconnected" ? <Text style={{ color: C.muted, fontSize: 12, marginBottom: 8 }}>{t("Отключите VPN перед изменением исключений.")}</Text> : null}
      <TextInput value={search} onChangeText={setSearch} placeholder={t("Поиск приложения")} accessibilityLabel={t("Поиск приложения по имени или пакету")} autoCorrect={false} style={{ borderWidth: 1, borderColor: C.edge, borderRadius: 12, backgroundColor: C.panel, paddingHorizontal: 12, paddingVertical: 10, color: C.text, marginBottom: 9 }} />
      <View style={{ flexDirection: "row", justifyContent: "space-between", alignItems: "center", marginBottom: 8 }}><Text style={{ color: C.muted, fontSize: 11 }}>{t("Найдено: {count}", { count: visible.length })}</Text><Pressable onPress={toggleVisible} disabled={!canEdit || !visible.length} style={{ padding: 6, opacity: canEdit ? 1 : 0.4 }}><Text style={{ color: C.neon, fontWeight: "700", fontSize: 12 }}>{t(allVisibleSelected ? "Снять выделение" : "Выделить всё")}</Text></Pressable></View>
      {error ? <Text style={{ color: C.red, fontSize: 12, marginBottom: 8 }}>{t(error)}</Text> : null}
      {loading ? <ActivityIndicator color={C.neon} /> : <FlatList style={{ flex: 1 }} data={visible} keyExtractor={(item) => item.packageName} refreshControl={<RefreshControl refreshing={busy} onRefresh={() => void refresh()} />} contentContainerStyle={{ paddingBottom: 16 }} ListEmptyComponent={<Text style={{ color: C.muted, marginTop: 16 }}>{t("Приложения не найдены.")}</Text>} renderItem={({ item }) => <View style={{ minHeight: 66, borderBottomWidth: 1, borderBottomColor: C.edge, flexDirection: "row", alignItems: "center", gap: 10, paddingVertical: 9 }}>
        <LauncherIcon item={item} />
        <View style={{ flex: 1 }}><Text numberOfLines={1} style={{ color: C.text, fontSize: 14, fontWeight: "700" }}>{item.label}</Text><Text numberOfLines={1} style={{ color: excluded.has(item.packageName) ? C.warn : C.muted, fontSize: 10, marginTop: 3 }}>{t(excluded.has(item.packageName) ? "Напрямую · вне VPN" : "Через VPN")}</Text></View>
        <Switch value={excluded.has(item.packageName)} onValueChange={() => toggle(item.packageName)} disabled={!canEdit} trackColor={{ false: C.edge, true: "#91C6FF" }} thumbColor={excluded.has(item.packageName) ? C.neon : "#FFFFFF"} accessibilityLabel={t("Исключить {app} из VPN", { app: item.label })} />
      </View>} />}
    </View>
  </ScreenContainer>;
}
