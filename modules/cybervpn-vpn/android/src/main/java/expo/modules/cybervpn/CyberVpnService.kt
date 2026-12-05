package expo.modules.cybervpn

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.content.Intent
import android.net.ConnectivityManager
import android.net.NetworkCapabilities
import android.net.VpnService
import android.os.Build
import android.os.ParcelFileDescriptor
import android.os.Process
import android.util.Log
import org.json.JSONArray
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.flow.collect
import kotlinx.coroutines.launch
import ru.shapovalov.hysteria.ConnectionState
import ru.shapovalov.hysteria.isActiveTunnel
import ru.shapovalov.hysteria.HysteriaClientImpl
import ru.shapovalov.hysteria.api.DisconnectReason
import ru.shapovalov.hysteria.api.DirectDnsConfig
import ru.shapovalov.hysteria.api.DirectDnsDomain
import ru.shapovalov.hysteria.api.DnsTransport
import ru.shapovalov.hysteria.api.DnsUpstream
import ru.shapovalov.hysteria.api.HysteriaClient
import ru.shapovalov.hysteria.api.Ipv6Mode
import ru.shapovalov.hysteria.api.TunConfig
import ru.shapovalov.hysteria.parseHysteriaUri
import java.net.InetAddress
import java.net.InetSocketAddress
import java.util.UUID
import java.util.concurrent.ConcurrentHashMap

internal data class VpnSessionIdentity(val profileId: String, val profileOrigin: String, val sessionId: String) {
  init {
    require(profileId.isNotBlank()) { "Не получен идентификатор профиля VPN" }
    require(profileOrigin in setOf("provisioned", "imported", "feed")) { "Некорректный источник профиля VPN" }
    require(runCatching { UUID.fromString(sessionId).toString().equals(sessionId, ignoreCase = true) }.getOrDefault(false)) {
      "Некорректный идентификатор сеанса VPN"
    }
  }
}

internal fun shouldAllowFirewallFlow(
  uid: Int,
  packages: List<String>,
  ownPackage: String,
  enabled: Boolean,
  blockAll: Boolean,
  blockedPackages: Set<String>,
): Boolean {
  if (!enabled) return true
  if (blockAll) return uid >= 0 && ownPackage in packages
  return uid >= 0 && packages.none(blockedPackages::contains)
}

class CyberVpnService : VpnService() {
  private val serviceScope = CoroutineScope(SupervisorJob() + Dispatchers.Main.immediate)
  private val hysteriaClient by lazy { HysteriaClientImpl() }
  private var connectionJob: Job? = null
  private var stateJob: Job? = null
  @Volatile internal var currentSessionIdentity: VpnSessionIdentity? = null
    private set
  private var directDnsBase = cloudflareDnsFallback()
  private var currentBypassDomains: List<String> = emptyList()
  private var currentDns = DnsUpstream.Default
  @Volatile private var currentFirewallEnabled = false
  @Volatile private var currentBlockAll = false
  @Volatile private var currentBlockedPackages: Set<String> = emptySet()
  @Volatile private var currentExcludedPackages: Set<String> = emptySet()
  private val liveFlows = ConcurrentHashMap<String, Map<String, Any>>()

  override fun onCreate() {
    super.onCreate()
    isRunning = true
    runningInstance = this
    createNotificationChannel()
    refreshLockdownState()
    refreshAlwaysOnState()
    stateJob = serviceScope.launch {
      hysteriaClient.state.collect { state ->
        when (state) {
          is ConnectionState.Connecting -> setState(STATE_CONNECTING)
          is ConnectionState.Connected -> setState(STATE_CONNECTED)
          is ConnectionState.Reconnecting -> setState(STATE_RECONNECTING)
          is ConnectionState.Error -> fail(state.message)
          is ConnectionState.Disconnected -> {
            if (state.reason == DisconnectReason.REVOKED) setState(STATE_DISCONNECTED)
          }
        }
      }
    }
  }

  override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
    when (intent?.action) {
      ACTION_DISCONNECT -> {
        if (refreshAlwaysOnState() && refreshLockdownState()) {
          fail("Отключите Block connections without VPN в настройках Android перед остановкой CyberVPN")
          return START_STICKY
        }
        getSharedPreferences(PREFERENCES, MODE_PRIVATE).edit()
          .remove(KEY_CONFIG_URI)
          .remove(KEY_PROFILE_ID)
          .remove(KEY_PROFILE_ORIGIN)
          .remove(KEY_SESSION_ID)
          .remove(KEY_ERROR)
          .apply()
        stopTunnel()
        return START_NOT_STICKY
      }
      ACTION_CONNECT -> {
        // start() finishes after establishing the tunnel, so a completed job is not proof of inactivity.
        if (connectionJob?.isActive == true || hysteriaClient.state.value.isActiveTunnel) return START_STICKY
        val uri = intent.getStringExtra(EXTRA_CONFIG_URI)
        if (uri.isNullOrBlank()) {
          fail("Не получена конфигурация сервера")
          stopSelf(startId)
          return START_NOT_STICKY
        }
        val identity = try { identityFromIntent(intent) }
        catch (error: IllegalArgumentException) {
          fail(error.message ?: "Не получены данные профиля VPN")
          stopSelf(startId)
          return START_NOT_STICKY
        }
        val domains = try {
          NoToVpnDomains.normalize(intent.getStringArrayListExtra(EXTRA_BYPASS_DOMAINS).orEmpty())
        } catch (error: Throwable) {
          fail(error.message ?: "Некорректный список исключений NoToVPN")
          stopSelf(startId)
          return START_NOT_STICKY
        }
        val dns = try {
          VpnDnsSettings.normalize(
            intent.getStringExtra(EXTRA_DNS_TRANSPORT) ?: "udp",
            intent.getStringArrayListExtra(EXTRA_DNS_SERVERS).orEmpty(),
          )
        } catch (error: Throwable) {
          fail(error.message ?: "Некорректные настройки DNS")
          stopSelf(startId)
          return START_NOT_STICKY
        }
        startForeground(NOTIFICATION_ID, notification(getString(R.string.cybervpn_notification_connecting)))
        saveAcceptedConfiguration(uri, identity, domains, dns)
        startTunnel(uri, domains, DnsUpstream(DnsTransport.values().first { it.wire == dns.first }, dns.second), identity)
        return START_STICKY
      }
      ACTION_RECONNECT -> {
        val uri = intent.getStringExtra(EXTRA_CONFIG_URI)
        if (uri.isNullOrBlank()) {
          fail("Не получена новая конфигурация Hysteria2")
          stopSelf(startId)
          return START_NOT_STICKY
        }
        val identity = try { identityFromIntent(intent) }
        catch (error: IllegalArgumentException) {
          fail(error.message ?: "Не получены данные нового профиля VPN")
          return START_NOT_STICKY
        }
        val domains = try { NoToVpnDomains.normalize(intent.getStringArrayListExtra(EXTRA_BYPASS_DOMAINS).orEmpty()) }
        catch (error: Throwable) { fail(error.message ?: "Некорректный список исключений NoToVPN"); return START_NOT_STICKY }
        val dns = try {
          VpnDnsSettings.normalize(intent.getStringExtra(EXTRA_DNS_TRANSPORT) ?: "udp", intent.getStringArrayListExtra(EXTRA_DNS_SERVERS).orEmpty())
        } catch (error: Throwable) { fail(error.message ?: "Некорректные настройки DNS"); return START_NOT_STICKY }
        val upstream = DnsUpstream(DnsTransport.values().first { it.wire == dns.first }, dns.second)
        startForeground(NOTIFICATION_ID, notification(getString(R.string.cybervpn_notification_refreshing_key)))
        saveAcceptedConfiguration(uri, identity, domains, dns)
        replaceTunnel(uri, domains, upstream, identity)
        return START_STICKY
      }
      else -> return restoreSavedConfiguration(startId)
    }
  }

  private fun identityFromIntent(intent: Intent) = VpnSessionIdentity(
    intent.getStringExtra(EXTRA_PROFILE_ID).orEmpty(),
    intent.getStringExtra(EXTRA_PROFILE_ORIGIN).orEmpty(),
    intent.getStringExtra(EXTRA_SESSION_ID).orEmpty(),
  )

  private fun saveAcceptedConfiguration(uri: String, identity: VpnSessionIdentity, domains: List<String>, dns: Pair<String, List<String>>) {
    // Keep URI and identity in one edit; ignored requests never reach this method.
    getSharedPreferences(PREFERENCES, MODE_PRIVATE).edit()
      .putString(KEY_CONFIG_URI, uri)
      .putString(KEY_PROFILE_ID, identity.profileId)
      .putString(KEY_PROFILE_ORIGIN, identity.profileOrigin)
      .putString(KEY_SESSION_ID, identity.sessionId)
      .putString(KEY_BYPASS_DOMAINS, JSONArray(domains).toString())
      .putString(KEY_DNS_TRANSPORT, dns.first)
      .putString(KEY_DNS_SERVERS, JSONArray(dns.second).toString())
      .apply()
  }

  private fun startTunnel(uri: String, bypassDomains: List<String>, dns: DnsUpstream, identity: VpnSessionIdentity?) {
    currentSessionIdentity = identity
    setState(STATE_CONNECTING)
    connectionJob = serviceScope.launch {
      try {
        currentBypassDomains = bypassDomains
        currentDns = dns
        loadFirewallPolicy()
        check(!currentFirewallEnabled || (refreshAlwaysOnState() && refreshLockdownState())) {
          "Firewall требует Always-on VPN и Block connections without VPN в настройках Android"
        }
        directDnsBase = discoverDirectDnsBase()
        val parsed = parseHysteriaUri(uri)
        hysteriaClient.validateConfig(parsed.config).getOrThrow()
        hysteriaClient.start(
          config = parsed.config,
          tunConfig = tunConfigFor(bypassDomains),
          protector = object : HysteriaClient.SocketProtector {
            override fun protect(fd: Int): Boolean = this@CyberVpnService.protect(fd)
            override fun bindAndProtect(fd: Int): Boolean = this@CyberVpnService.protect(fd)
          },
          tun = HysteriaClient.TunFactory(::establishTunnel),
          flowFilter = HysteriaClient.FlowFilter { protocol, source, sourcePort, destination, destinationPort ->
            observeFlow(protocol, source, sourcePort, destination, destinationPort)
          },
        )
        if (hysteriaClient.state.value is ConnectionState.Connected) {
          setState(STATE_CONNECTED)
        }
      } catch (error: CancellationException) {
        throw error
      } catch (error: Throwable) {
        Log.e(TAG, "Hysteria2 tunnel start failed", error)
        fail(error.message ?: "Не удалось подключиться к серверу")
        stopForeground(STOP_FOREGROUND_REMOVE)
        stopSelf()
      }
    }
  }

  private fun replaceTunnel(uri: String, bypassDomains: List<String>, dns: DnsUpstream, identity: VpnSessionIdentity) {
    connectionJob?.cancel()
    setState(STATE_RECONNECTING)
    connectionJob = serviceScope.launch {
      try {
        hysteriaClient.shutdown(DisconnectReason.USER)
        // Until the old tunnel is shut down, status must retain its actual identity.
        currentSessionIdentity = identity
        runCatching { hysteriaClient.stop(DisconnectReason.USER) }
        connectionJob = null
        startTunnel(uri, bypassDomains, dns, identity)
      } catch (error: CancellationException) {
        throw error
      } catch (error: Throwable) {
        fail(error.message ?: "Не удалось заменить ключ Hysteria2")
      }
    }
  }

  internal suspend fun updateBypassDomains(domains: List<String>) {
    val normalized = NoToVpnDomains.normalize(domains)
    check(hysteriaClient.state.value is ConnectionState.Connected) {
      "Нельзя применить NoToVPN: VPN-туннель не подключён"
    }
    try {
      hysteriaClient.updateTun(
        tunConfig = tunConfigFor(normalized),
        tun = HysteriaClient.TunFactory(::establishTunnel),
      )
      currentBypassDomains = normalized
      Log.i(TAG, "NoToVPN rules applied (${normalized.size} suffixes)")
    } catch (error: Throwable) {
      Log.e(TAG, "Could not apply NoToVPN rules; stopping the tunnel", error)
      hysteriaClient.shutdown(DisconnectReason.USER)
      connectionJob?.cancel()
      connectionJob = null
      fail("Не удалось безопасно применить NoToVPN. VPN остановлен; подключитесь снова.")
      stopForeground(STOP_FOREGROUND_REMOVE)
      stopSelf()
      throw IllegalStateException("Не удалось применить правила NoToVPN; VPN остановлен", error)
    }
  }

  internal suspend fun applyFirewallSettings(enabled: Boolean, blockAll: Boolean, blockedPackages: List<String>) {
    check(!enabled || currentExcludedPackages.isEmpty()) {
      "Firewall нельзя включить вместе с исключениями приложений из VPN"
    }
    refreshLockdownState()
    check(!enabled || (refreshAlwaysOnState() && isLockdownEnabled)) {
      "Firewall требует Always-on VPN и Block connections without VPN в настройках Android"
    }
    val state = hysteriaClient.state.value
    check(!enabled || state is ConnectionState.Connected) {
      "Сначала подключите CyberVPN: Firewall можно включить только при активном туннеле"
    }
    check(state !is ConnectionState.Connecting && state !is ConnectionState.Reconnecting) {
      "Дождитесь завершения подключения перед изменением Firewall"
    }
    val oldEnabled = currentFirewallEnabled
    val oldBlockAll = currentBlockAll
    val oldBlocked = currentBlockedPackages
    currentFirewallEnabled = enabled
    currentBlockAll = blockAll
    currentBlockedPackages = blockedPackages.toSet()
    if (state is ConnectionState.Connected) {
      try {
        hysteriaClient.updateTun(tunConfig = tunConfigFor(currentBypassDomains), tun = HysteriaClient.TunFactory(::establishTunnel))
      } catch (error: Throwable) {
        currentFirewallEnabled = oldEnabled
        currentBlockAll = oldBlockAll
        currentBlockedPackages = oldBlocked
        Log.e(TAG, "Firewall update failed; stopping VPN to avoid applying an uncertain policy", error)
        hysteriaClient.shutdown(DisconnectReason.USER)
        connectionJob?.cancel()
        connectionJob = null
        fail("Не удалось безопасно применить Firewall. VPN остановлен; подключитесь снова.")
        stopForeground(STOP_FOREGROUND_REMOVE)
        stopSelf()
        throw IllegalStateException("Не удалось применить правила Firewall; VPN остановлен", error)
      }
    }
  }

  private fun restoreSavedConfiguration(startId: Int): Int {
    if (connectionJob?.isActive == true || hysteriaClient.state.value.isActiveTunnel) return START_STICKY
    val preferences = getSharedPreferences(PREFERENCES, MODE_PRIVATE)
    val uri = preferences.getString(KEY_CONFIG_URI, null)
    if (uri.isNullOrBlank()) {
      fail("Для Always-on VPN нет сохранённой конфигурации. Откройте CyberVPN и подключитесь вручную.")
      stopSelf(startId)
      return START_NOT_STICKY
    }
    try {
      // Legacy saved configurations can reconnect without inventing a profile/session label.
      val identity = runCatching {
        VpnSessionIdentity(
          preferences.getString(KEY_PROFILE_ID, null).orEmpty(),
          preferences.getString(KEY_PROFILE_ORIGIN, null).orEmpty(),
          preferences.getString(KEY_SESSION_ID, null).orEmpty(),
        )
      }.getOrNull()
      val savedDomains = NoToVpnDomains.normalize(readStringList(preferences.getString(KEY_BYPASS_DOMAINS, "[]")))
      val previousBuiltInDefaults = setOf(
        ".ru", ".kz", ".eu", "gosuslugi.ru", "government.ru", "nalog.gov.ru", "kremlin.ru",
      )
      val domains = if (savedDomains.size == previousBuiltInDefaults.size && savedDomains.toSet() == previousBuiltInDefaults) {
        preferences.edit().putString(KEY_BYPASS_DOMAINS, "[]").apply()
        emptyList()
      } else savedDomains.filter { domain ->
        // Site-only UI removed country zones; don't revive them via system Always-on startup.
        domain.removePrefix("*.").removePrefix(".").contains('.')
      }.also { sites ->
        if (sites != savedDomains) preferences.edit().putString(KEY_BYPASS_DOMAINS, JSONArray(sites).toString()).apply()
      }
      val dns = VpnDnsSettings.normalize(
        preferences.getString(KEY_DNS_TRANSPORT, "udp") ?: "udp",
        readStringList(preferences.getString(KEY_DNS_SERVERS, "[]")),
      )
      startForeground(NOTIFICATION_ID, notification(getString(R.string.cybervpn_notification_restoring_always_on)))
      startTunnel(uri, domains, DnsUpstream(DnsTransport.values().first { it.wire == dns.first }, dns.second), identity)
      return START_STICKY
    } catch (error: Throwable) {
      fail(error.message ?: "Не удалось восстановить сохранённую конфигурацию")
      stopSelf(startId)
      return START_NOT_STICKY
    }
  }

  private fun readStringList(raw: String?): List<String> = try {
    val json = JSONArray(raw ?: "[]")
    (0 until json.length()).mapNotNull { json.optString(it).takeIf(String::isNotBlank) }
  } catch (_: Throwable) { emptyList() }

  private fun loadFirewallPolicy() {
    val preferences = getSharedPreferences(PREFERENCES, MODE_PRIVATE)
    currentFirewallEnabled = preferences.getBoolean(KEY_FIREWALL_ENABLED, false)
    currentBlockAll = preferences.getBoolean(KEY_BLOCK_ALL, false)
    val storedPackages = readStringList(preferences.getString(KEY_BLOCKED_PACKAGES, "[]"))
    val savedPackages = storedPackages.filter {
      it != packageName && runCatching { packageManager.getApplicationInfo(it, 0) }.isSuccess
    }
    currentBlockedPackages = savedPackages.toSet()
    val storedExcluded = readStringList(preferences.getString(KEY_EXCLUDED_PACKAGES, "[]"))
    val savedExcluded = storedExcluded.filter {
      it != packageName && runCatching { packageManager.getApplicationInfo(it, 0) }.isSuccess
    }
    currentExcludedPackages = savedExcluded.toSet()
    if (savedPackages != storedPackages) {
      preferences.edit().putString(KEY_BLOCKED_PACKAGES, JSONArray(savedPackages).toString()).apply()
    }
    if (savedExcluded != storedExcluded) {
      preferences.edit().putString(KEY_EXCLUDED_PACKAGES, JSONArray(savedExcluded).toString()).apply()
    }
  }

  internal fun setExcludedApplications(packages: List<String>) {
    currentExcludedPackages = packages.toSet()
  }

  fun refreshLockdownState(): Boolean {
    val enabled = runCatching { isLockdownEnabled }.getOrDefault(false)
    getSharedPreferences(PREFERENCES, MODE_PRIVATE).edit().putBoolean(KEY_LOCKDOWN_ENABLED, enabled).apply()
    return enabled
  }

  fun refreshAlwaysOnState(): Boolean {
    val enabled = Build.VERSION.SDK_INT >= Build.VERSION_CODES.N && runCatching { isAlwaysOn }.getOrDefault(false)
    getSharedPreferences(PREFERENCES, MODE_PRIVATE).edit().putBoolean(KEY_ALWAYS_ON, enabled).apply()
    return enabled
  }

  internal fun currentTrafficStats() =
    if (hysteriaClient.state.value is ConnectionState.Connected) hysteriaClient.stats() else null

  private fun observeFlow(protocol: Int, source: String, sourcePort: Int, destination: String, destinationPort: Int): Boolean {
    val uid = if (protocol == 6 || protocol == 17) runCatching {
      getSystemService(ConnectivityManager::class.java)?.getConnectionOwnerUid(
        protocol,
        InetSocketAddress(InetAddress.getByName(source), sourcePort),
        InetSocketAddress(InetAddress.getByName(destination), destinationPort),
      ) ?: Process.INVALID_UID
    }.getOrDefault(Process.INVALID_UID) else Process.INVALID_UID
    val packages = if (uid >= 0) packageManager.getPackagesForUid(uid).orEmpty().toList() else emptyList()
    val appPackage = packages.firstOrNull { it != this.packageName }
    val label = appPackage?.let { name ->
      runCatching { packageManager.getApplicationLabel(packageManager.getApplicationInfo(name, 0)).toString() }.getOrNull()
    } ?: if (uid >= 0) "Приложение UID $uid" else "Не определено"
    val id = "$protocol|$source:$sourcePort|$destination:$destinationPort"
    val item = buildMap<String, Any> {
      put("id", id)
      put("protocol", if (protocol == 6) "TCP" else if (protocol == 17) "UDP" else "OTHER")
      put("appUid", uid)
      if (appPackage != null) put("packageName", appPackage)
      put("appLabel", label)
      put("remoteAddress", destination)
      put("remotePort", destinationPort)
      put("lastSeenMillis", System.currentTimeMillis())
    }
    liveFlows[id] = item
    return shouldAllowFirewallFlow(
      uid = uid,
      packages = packages,
      ownPackage = packageName,
      enabled = currentFirewallEnabled,
      blockAll = currentBlockAll,
      blockedPackages = currentBlockedPackages,
    )
  }

  fun getLiveConnections(): List<Map<String, Any>> {
    val cutoff = System.currentTimeMillis() - FLOW_RETENTION_MILLIS
    liveFlows.entries.removeIf { entry -> (entry.value["lastSeenMillis"] as? Long ?: 0L) < cutoff }
    return liveFlows.values.sortedByDescending { it["lastSeenMillis"] as? Long ?: 0L }
  }

  private fun tunConfigFor(domains: List<String>): TunConfig = TunConfig.Default.copy(
    dns = currentDns,
    directDns = directDnsBase.copy(
      domains = domains.map { suffix -> DirectDnsDomain(id = "notovpn:$suffix", name = suffix) },
    ),
  )

  private fun discoverDirectDnsBase(): DirectDnsConfig {
    val connectivity = getSystemService(ConnectivityManager::class.java)
      ?: return cloudflareDnsFallback()
    val physicalNetworks = connectivity.allNetworks.filter { network ->
      val capabilities = connectivity.getNetworkCapabilities(network)
      capabilities?.hasCapability(NetworkCapabilities.NET_CAPABILITY_INTERNET) == true &&
        capabilities.hasCapability(NetworkCapabilities.NET_CAPABILITY_NOT_VPN)
    }
    val active = connectivity.activeNetwork
    val selected = physicalNetworks.firstOrNull { it == active }
      ?: physicalNetworks.firstOrNull { network ->
        connectivity.getNetworkCapabilities(network)
          ?.hasCapability(NetworkCapabilities.NET_CAPABILITY_VALIDATED) == true
      }
      ?: physicalNetworks.firstOrNull()
      ?: return cloudflareDnsFallback()
    val link = connectivity.getLinkProperties(selected) ?: return cloudflareDnsFallback()
    val resolverIps = link.dnsServers.mapNotNull(::numericResolverAddress).distinct().take(4)
    val privateDnsName = link.privateDnsServerName?.trim()?.takeIf(String::isNotEmpty)

    if (link.isPrivateDnsActive) {
      if (privateDnsName != null && resolverIps.isNotEmpty()) {
        Log.i(TAG, "Using Android Private DNS over TLS for NoToVPN queries")
        return DirectDnsConfig(
          servers = listOf("$privateDnsName:853"),
          transport = DnsTransport.Tls,
          bootstrap = mapOf(privateDnsName to resolverIps),
        )
      }
      Log.w(TAG, "Android Private DNS is active without an exposed server name; using encrypted DoH fallback")
      return cloudflareDnsFallback()
    }
    if (resolverIps.isNotEmpty()) {
      val servers = resolverIps.map(::dnsServerAddress)
      Log.i(TAG, "Using ${servers.size} DNS server(s) from the underlying Android network")
      return DirectDnsConfig(servers = servers, transport = DnsTransport.Udp)
    }
    Log.w(TAG, "No underlying DNS server was available; using encrypted DoH fallback")
    return cloudflareDnsFallback()
  }

  private fun numericResolverAddress(address: InetAddress): String? {
    if (address.isAnyLocalAddress || address.isLoopbackAddress || address.isLinkLocalAddress || address.isMulticastAddress) {
      return null
    }
    return address.hostAddress?.substringBefore('%')
  }

  private fun dnsServerAddress(address: String): String =
    if (address.contains(':')) "[$address]:53" else "$address:53"

  private fun cloudflareDnsFallback(): DirectDnsConfig = DirectDnsConfig(
    servers = listOf("https://cloudflare-dns.com/dns-query"),
    transport = DnsTransport.Https,
    bootstrap = mapOf("cloudflare-dns.com" to listOf("1.1.1.1", "1.0.0.1")),
  )

  private fun establishTunnel(config: TunConfig): ParcelFileDescriptor {
    check(!currentFirewallEnabled || currentExcludedPackages.isEmpty()) {
      "Firewall нельзя использовать одновременно с исключениями приложений из VPN"
    }
    if (currentExcludedPackages.isNotEmpty()) {
      check(!(refreshAlwaysOnState() && refreshLockdownState())) {
        "Отключите Android Lockdown: он блокирует трафик исключённых из VPN приложений"
      }
    }
    if (currentFirewallEnabled) {
      check(refreshAlwaysOnState() && refreshLockdownState()) {
        "Firewall требует Always-on VPN и Block connections without VPN в настройках Android"
      }
    }
    val builder = Builder()
      .setSession("CyberVPN — Hysteria2")
      .setMtu(config.mtu)
      .addAddress(TunConfig.IPV4_ADDRESS, TunConfig.IPV4_PREFIX_LENGTH)
      .addDnsServer(TunConfig.IPV4_DNS_ADDRESS)
      .addRoute("0.0.0.0", 0)

    if (config.ipv6Mode == Ipv6Mode.Enabled) {
      builder
        .addAddress(TunConfig.IPV6_ADDRESS, TunConfig.IPV6_PREFIX_LENGTH)
        .addDnsServer(TunConfig.IPV6_DNS_ADDRESS)
        .addRoute("::", 0)
    }

    if (currentFirewallEnabled) {
      if (currentBlockAll) {
        // Keep CyberVPN itself inside the VPN so the UI and tunnel can continue to operate.
        builder.addAllowedApplication(packageName)
      } else {
        currentBlockedPackages.forEach { blockedPackage ->
          // A removed package must not take down the VPN when the saved policy is restored.
          if (runCatching { packageManager.getApplicationInfo(blockedPackage, 0) }.isSuccess) {
            runCatching { builder.addDisallowedApplication(blockedPackage) }
              .onFailure { Log.w(TAG, "Skipping unavailable blocked package: $blockedPackage", it) }
          }
        }
      }
    } else {
      currentExcludedPackages.forEach { excludedPackage ->
        if (runCatching { packageManager.getApplicationInfo(excludedPackage, 0) }.isSuccess) {
          runCatching { builder.addDisallowedApplication(excludedPackage) }
            .onFailure { Log.w(TAG, "Skipping unavailable VPN-excluded package: $excludedPackage", it) }
        }
      }
    }

    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) builder.setMetered(false)
    return builder.establish() ?: throw IllegalStateException("Android не создал VPN-интерфейс")
  }

  private fun stopTunnel() {
    setState(STATE_DISCONNECTING)
    hysteriaClient.shutdown(DisconnectReason.USER)
    connectionJob?.cancel()
    connectionJob = null
    serviceScope.launch {
      runCatching { hysteriaClient.stop(DisconnectReason.USER) }
        .onFailure { Log.w(TAG, "VPN shutdown cleanup failed", it) }
      setState(STATE_DISCONNECTED)
      stopForeground(STOP_FOREGROUND_REMOVE)
      stopSelf()
    }
  }

  override fun onRevoke() {
    setState(STATE_DISCONNECTED)
    hysteriaClient.shutdown(DisconnectReason.REVOKED)
    connectionJob?.cancel()
    stopForeground(STOP_FOREGROUND_REMOVE)
    stopSelf()
    super.onRevoke()
  }

  override fun onDestroy() {
    connectionJob?.cancel()
    stateJob?.cancel()
    hysteriaClient.shutdown(DisconnectReason.USER)
    isRunning = false
    if (runningInstance === this) runningInstance = null
    currentSessionIdentity = null
    val preferences = getSharedPreferences(PREFERENCES, MODE_PRIVATE)
    if (preferences.getString(KEY_STATE, STATE_DISCONNECTED) in listOf(STATE_CONNECTING, STATE_CONNECTED, STATE_RECONNECTING, STATE_DISCONNECTING)) {
      preferences.edit().putString(KEY_STATE, STATE_DISCONNECTED).remove(KEY_ERROR).apply()
    }
    serviceScope.cancel()
    super.onDestroy()
  }

  private fun fail(message: String) {
    val safeMessage = message.take(280)
    getSharedPreferences(PREFERENCES, MODE_PRIVATE).edit()
      .putString(KEY_STATE, STATE_ERROR)
      .putString(KEY_ERROR, safeMessage)
      .apply()
    updateNotification(getString(R.string.cybervpn_notification_connection_error))
  }

  private fun setState(state: String) {
    if (state == STATE_DISCONNECTED) currentSessionIdentity = null
    getSharedPreferences(PREFERENCES, MODE_PRIVATE).edit()
      .putString(KEY_STATE, state)
      .remove(KEY_ERROR)
      .apply()
    val text = when (state) {
      STATE_CONNECTED -> getString(R.string.cybervpn_notification_connected)
      STATE_RECONNECTING -> getString(R.string.cybervpn_notification_reconnecting)
      STATE_CONNECTING -> getString(R.string.cybervpn_notification_connecting)
      STATE_DISCONNECTING -> getString(R.string.cybervpn_notification_disconnecting)
      else -> getString(R.string.cybervpn_notification_disconnected)
    }
    if (state != STATE_DISCONNECTED) updateNotification(text)
  }

  private fun createNotificationChannel() {
    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
      val channel = NotificationChannel(
        CHANNEL_ID,
        getString(R.string.cybervpn_notification_channel_name),
        NotificationManager.IMPORTANCE_LOW,
      ).apply { description = getString(R.string.cybervpn_notification_channel_description) }
      getSystemService(NotificationManager::class.java).createNotificationChannel(channel)
    }
  }

  private fun notification(text: String): Notification {
    val builder = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
      Notification.Builder(this, CHANNEL_ID)
    } else {
      @Suppress("DEPRECATION")
      Notification.Builder(this)
    }
    return builder
      .setSmallIcon(applicationInfo.icon)
      .setContentTitle(getString(R.string.cybervpn_notification_title))
      .setContentText(text)
      .setOngoing(true)
      .setCategory(Notification.CATEGORY_SERVICE)
      .build()
  }

  private fun updateNotification(text: String) {
    val manager = getSystemService(NotificationManager::class.java) ?: return
    manager.notify(NOTIFICATION_ID, notification(text))
  }

  companion object {
    @Volatile
    var isRunning: Boolean = false
      private set

    @Volatile
    var runningInstance: CyberVpnService? = null
      private set

    const val ACTION_CONNECT = "expo.modules.cybervpn.CONNECT"
    const val ACTION_RECONNECT = "expo.modules.cybervpn.RECONNECT"
    const val ACTION_DISCONNECT = "expo.modules.cybervpn.DISCONNECT"
    const val EXTRA_CONFIG_URI = "config_uri"
    const val EXTRA_PROFILE_ID = "profile_id"
    const val EXTRA_PROFILE_ORIGIN = "profile_origin"
    const val EXTRA_SESSION_ID = "session_id"
    const val EXTRA_BYPASS_DOMAINS = "bypass_domains"
    const val EXTRA_DNS_TRANSPORT = "dns_transport"
    const val EXTRA_DNS_SERVERS = "dns_servers"
    const val PREFERENCES = "cybervpn_vpn_status"
    const val KEY_STATE = "state"
    const val KEY_ERROR = "error"
    const val KEY_BYPASS_DOMAINS = "bypass_domains"
    const val KEY_DNS_TRANSPORT = "dns_transport"
    const val KEY_DNS_SERVERS = "dns_servers"
    const val KEY_CONFIG_URI = "config_uri"
    const val KEY_PROFILE_ID = "profile_id"
    const val KEY_PROFILE_ORIGIN = "profile_origin"
    const val KEY_SESSION_ID = "session_id"
    const val KEY_FIREWALL_ENABLED = "firewall_enabled"
    const val KEY_BLOCK_ALL = "block_all_apps"
    const val KEY_BLOCKED_PACKAGES = "blocked_packages"
    const val KEY_EXCLUDED_PACKAGES = "excluded_packages"
    const val KEY_LOCKDOWN_ENABLED = "lockdown_enabled"
    const val KEY_ALWAYS_ON = "always_on"
    const val STATE_DISCONNECTED = "disconnected"
    const val STATE_CONNECTING = "connecting"
    const val STATE_CONNECTED = "connected"
    const val STATE_RECONNECTING = "reconnecting"
    const val STATE_DISCONNECTING = "disconnecting"
    const val STATE_ERROR = "error"
    private const val CHANNEL_ID = "cybervpn_vpn"
    private const val NOTIFICATION_ID = 7201
    private const val FLOW_RETENTION_MILLIS = 60_000L
    private const val TAG = "CyberVpnService"
  }
}
