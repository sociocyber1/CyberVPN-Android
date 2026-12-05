package expo.modules.cybervpn

import android.app.Activity
import android.content.Context
import android.content.Intent
import android.graphics.Bitmap
import android.graphics.Canvas
import android.net.ConnectivityManager
import android.net.Network
import android.net.NetworkCapabilities
import android.net.VpnService
import android.net.Uri
import android.provider.Settings
import androidx.core.content.ContextCompat
import org.json.JSONArray
import org.json.JSONException
import org.json.JSONObject
import org.json.JSONTokener
import java.io.ByteArrayOutputStream
import java.io.File
import java.io.IOException
import java.io.InputStream
import java.net.URI
import java.net.URL
import java.net.SocketTimeoutException
import javax.net.ssl.HttpsURLConnection
import javax.net.ssl.SSLException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import expo.modules.kotlin.activityresult.AppContextActivityResultContract
import expo.modules.kotlin.activityresult.AppContextActivityResultLauncher
import expo.modules.kotlin.functions.Coroutine
import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition
import java.util.concurrent.atomic.AtomicLong

class CyberVpnModule : Module() {
  private lateinit var permissionLauncher: AppContextActivityResultLauncher<String, Boolean>
  private val operationRevision = AtomicLong(0L)

  override fun definition() = ModuleDefinition {
    Name("CyberVpn")

    RegisterActivityContracts {
      permissionLauncher = registerForActivityResult(
        object : AppContextActivityResultContract<String, Boolean> {
          override fun createIntent(context: Context, input: String): Intent =
            VpnService.prepare(context) ?: Intent()

          override fun parseResult(input: String, resultCode: Int, intent: Intent?): Boolean =
            resultCode == Activity.RESULT_OK
        }
      )
    }

    AsyncFunction("provisionClientRequest") Coroutine { backendBaseUrl: String, bodyJson: String ->
      withContext(Dispatchers.IO) {
        val context = requireNotNull(appContext.reactContext) { "Приложение уже закрыто" }
        provisionClientRequest(context, backendBaseUrl, bodyJson)
      }
    }

    AsyncFunction("connect") Coroutine { configUri: String, bypassDomains: List<String>, dnsTransport: String, dnsServers: List<String>, profileId: String, profileOrigin: String, sessionId: String ->
      val context = requireNotNull(appContext.reactContext) { "Приложение уже закрыто" }
      val revision = synchronized(operationRevision) { operationRevision.incrementAndGet() }
      require(configUri.startsWith("hy2://") || configUri.startsWith("hysteria2://")) {
        "Выбранная конфигурация не является ссылкой Hysteria2"
      }
      val identity = VpnSessionIdentity(profileId, profileOrigin, sessionId)
      val normalizedDomains = NoToVpnDomains.normalize(bypassDomains)
      val normalizedDns = VpnDnsSettings.normalize(dnsTransport, dnsServers)
      val approved = if (VpnService.prepare(context) != null) permissionLauncher.launch(configUri) else true

      val serviceIntent = Intent(context, CyberVpnService::class.java)
        .setAction(CyberVpnService.ACTION_CONNECT)
        .putExtra(CyberVpnService.EXTRA_CONFIG_URI, configUri)
        .putExtra(CyberVpnService.EXTRA_PROFILE_ID, identity.profileId)
        .putExtra(CyberVpnService.EXTRA_PROFILE_ORIGIN, identity.profileOrigin)
        .putExtra(CyberVpnService.EXTRA_SESSION_ID, identity.sessionId)
        .putStringArrayListExtra(CyberVpnService.EXTRA_BYPASS_DOMAINS, ArrayList(normalizedDomains))
        .putExtra(CyberVpnService.EXTRA_DNS_TRANSPORT, normalizedDns.first)
        .putStringArrayListExtra(CyberVpnService.EXTRA_DNS_SERVERS, ArrayList(normalizedDns.second))
      synchronized(operationRevision) {
        if (operationRevision.get() == revision) {
          check(approved) { "Разрешение на VPN-подключение не выдано" }
          ContextCompat.startForegroundService(context, serviceIntent)
        }
      }
      readStatus(context)
    }

    AsyncFunction("replaceConnection") Coroutine { configUri: String, bypassDomains: List<String>, dnsTransport: String, dnsServers: List<String>, profileId: String, profileOrigin: String, sessionId: String ->
      val context = requireNotNull(appContext.reactContext) { "Приложение уже закрыто" }
      val revision = synchronized(operationRevision) { operationRevision.incrementAndGet() }
      require(configUri.startsWith("hy2://") || configUri.startsWith("hysteria2://")) { "Новый ключ не является ссылкой Hysteria2" }
      val identity = VpnSessionIdentity(profileId, profileOrigin, sessionId)
      val normalizedDomains = NoToVpnDomains.normalize(bypassDomains)
      val normalizedDns = VpnDnsSettings.normalize(dnsTransport, dnsServers)
      val approved = if (VpnService.prepare(context) != null) permissionLauncher.launch(configUri) else true
      val serviceIntent = Intent(context, CyberVpnService::class.java)
        .setAction(CyberVpnService.ACTION_RECONNECT)
        .putExtra(CyberVpnService.EXTRA_CONFIG_URI, configUri)
        .putExtra(CyberVpnService.EXTRA_PROFILE_ID, identity.profileId)
        .putExtra(CyberVpnService.EXTRA_PROFILE_ORIGIN, identity.profileOrigin)
        .putExtra(CyberVpnService.EXTRA_SESSION_ID, identity.sessionId)
        .putStringArrayListExtra(CyberVpnService.EXTRA_BYPASS_DOMAINS, ArrayList(normalizedDomains))
        .putExtra(CyberVpnService.EXTRA_DNS_TRANSPORT, normalizedDns.first)
        .putStringArrayListExtra(CyberVpnService.EXTRA_DNS_SERVERS, ArrayList(normalizedDns.second))
      synchronized(operationRevision) {
        if (operationRevision.get() == revision) {
          check(approved) { "Разрешение на VPN-подключение не выдано" }
          ContextCompat.startForegroundService(context, serviceIntent)
        }
      }
      readStatus(context)
    }

    AsyncFunction("setBypassDomains") Coroutine { domains: List<String> ->
      val context = requireNotNull(appContext.reactContext) { "Приложение уже закрыто" }
      val normalizedDomains = NoToVpnDomains.normalize(domains)
      val preferences = context.getSharedPreferences(CyberVpnService.PREFERENCES, Context.MODE_PRIVATE)
      val currentState = preferences.getString(CyberVpnService.KEY_STATE, CyberVpnService.STATE_DISCONNECTED)
      if (currentState == CyberVpnService.STATE_CONNECTED) {
        val service = CyberVpnService.runningInstance
          ?: throw IllegalStateException("Служба VPN недоступна для обновления правил")
        service.updateBypassDomains(normalizedDomains)
      } else if (currentState in listOf(CyberVpnService.STATE_CONNECTING, CyberVpnService.STATE_RECONNECTING)) {
        throw IllegalStateException("Дождитесь завершения подключения перед изменением NoToVPN")
      }
      preferences.edit()
        .putString(CyberVpnService.KEY_BYPASS_DOMAINS, JSONArray(normalizedDomains).toString())
        .apply()
      readStatus(context)
    }

    AsyncFunction("disconnect") {
      val context = requireNotNull(appContext.reactContext) { "Приложение уже закрыто" }
      synchronized(operationRevision) {
        operationRevision.incrementAndGet()
        val preferences = context.getSharedPreferences(CyberVpnService.PREFERENCES, Context.MODE_PRIVATE)
        if (!CyberVpnService.isRunning) {
          // Terminal errors and pending consent do not need a background service to be cleared.
          preferences.edit()
            .putString(CyberVpnService.KEY_STATE, CyberVpnService.STATE_DISCONNECTED)
            .remove(CyberVpnService.KEY_CONFIG_URI)
            .remove(CyberVpnService.KEY_PROFILE_ID)
            .remove(CyberVpnService.KEY_PROFILE_ORIGIN)
            .remove(CyberVpnService.KEY_SESSION_ID)
            .remove(CyberVpnService.KEY_ERROR)
            .apply()
        } else {
          preferences.edit()
            .putString(CyberVpnService.KEY_STATE, CyberVpnService.STATE_DISCONNECTING)
            .remove(CyberVpnService.KEY_ERROR)
            .apply()
          val serviceIntent = Intent(context, CyberVpnService::class.java)
            .setAction(CyberVpnService.ACTION_DISCONNECT)
          context.startService(serviceIntent)
        }
      }
      readStatus(context)
    }

    Function("getStatus") {
      val context = requireNotNull(appContext.reactContext) { "Приложение уже закрыто" }
      readStatus(context)
    }

    AsyncFunction("getInstalledApps") {
      val context = requireNotNull(appContext.reactContext) { "Приложение уже закрыто" }
      val launcherIntent = Intent(Intent.ACTION_MAIN).addCategory(Intent.CATEGORY_LAUNCHER)
      @Suppress("DEPRECATION")
      context.packageManager.queryIntentActivities(launcherIntent, 0)
        .mapNotNull { info ->
          val packageName = info.activityInfo?.packageName ?: return@mapNotNull null
          if (packageName == context.packageName) return@mapNotNull null
          mapOf(
            "packageName" to packageName,
            "label" to info.loadLabel(context.packageManager).toString(),
            "iconUri" to runCatching {
              val updated = info.activityInfo.applicationInfo?.sourceDir?.let(::File)?.lastModified() ?: 0L
              val iconDir = File(context.cacheDir, "vpn-app-icons").apply { mkdirs() }
              val iconFile = File(iconDir, "${packageName.replace('.', '_')}-$updated.png")
              if (!iconFile.isFile) {
                val size = 96
                val bitmap = Bitmap.createBitmap(size, size, Bitmap.Config.ARGB_8888)
                val drawable = info.loadIcon(context.packageManager)
                drawable.setBounds(0, 0, size, size)
                drawable.draw(Canvas(bitmap))
                iconFile.outputStream().use { bitmap.compress(Bitmap.CompressFormat.PNG, 100, it) }
                bitmap.recycle()
              }
              Uri.fromFile(iconFile).toString()
            }.getOrNull(),
          )
        }
        .distinctBy { it["packageName"] }
        .sortedBy { (it["label"] as? String)?.lowercase() ?: "" }
    }

    Function("getFirewallSettings") {
      val context = requireNotNull(appContext.reactContext) { "Приложение уже закрыто" }
      readFirewallSettings(context)
    }

    AsyncFunction("setFirewallSettings") Coroutine { enabled: Boolean, blockAll: Boolean, blockedPackages: List<String> ->
      val context = requireNotNull(appContext.reactContext) { "Приложение уже закрыто" }
      val policy = blockedPackages.distinct().filter { packageName ->
        packageName.isNotBlank() && packageName != context.packageName &&
          runCatching { context.packageManager.getApplicationInfo(packageName, 0) }.isSuccess
      }.take(500)
      val service = CyberVpnService.runningInstance
      val preferences = context.getSharedPreferences(CyberVpnService.PREFERENCES, Context.MODE_PRIVATE)
      val excluded = readPackageList(preferences.getString(CyberVpnService.KEY_EXCLUDED_PACKAGES, "[]"))
      if (enabled && excluded.isNotEmpty()) {
        throw IllegalStateException("Firewall нельзя включить вместе с исключениями из VPN. Сначала удалите исключения приложений.")
      }
      val state = preferences.getString(CyberVpnService.KEY_STATE, CyberVpnService.STATE_DISCONNECTED)
      if (enabled && (state != CyberVpnService.STATE_CONNECTED || service == null)) {
        throw IllegalStateException("Сначала подключите CyberVPN: правила Firewall можно активировать только при установленном туннеле")
      }
      if (enabled && service?.let { it.refreshAlwaysOnState() && it.refreshLockdownState() } != true) {
        throw IllegalStateException("Firewall недоступен: включите Always-on VPN и Block connections without VPN в настройках Android")
      }
      if (state in listOf(CyberVpnService.STATE_CONNECTING, CyberVpnService.STATE_RECONNECTING)) {
        throw IllegalStateException("Дождитесь завершения подключения перед изменением Firewall")
      }
      service?.applyFirewallSettings(enabled, blockAll, policy)
      preferences.edit()
        .putBoolean(CyberVpnService.KEY_FIREWALL_ENABLED, enabled)
        .putBoolean(CyberVpnService.KEY_BLOCK_ALL, blockAll)
        .putString(CyberVpnService.KEY_BLOCKED_PACKAGES, JSONArray(policy).toString())
        .apply()
      readFirewallSettings(context)
    }

    AsyncFunction("setExcludedApplications") Coroutine { excludedPackages: List<String> ->
      val context = requireNotNull(appContext.reactContext) { "Приложение уже закрыто" }
      val packages = excludedPackages.distinct().filter { packageName ->
        packageName.isNotBlank() && packageName != context.packageName &&
          runCatching { context.packageManager.getApplicationInfo(packageName, 0) }.isSuccess
      }.take(500)
      val preferences = context.getSharedPreferences(CyberVpnService.PREFERENCES, Context.MODE_PRIVATE)
      val state = preferences.getString(CyberVpnService.KEY_STATE, CyberVpnService.STATE_DISCONNECTED)
      if (state != CyberVpnService.STATE_DISCONNECTED) {
        throw IllegalStateException("Для изменения исключений полностью отключите VPN. Правила применятся при следующем подключении.")
      }
      if (preferences.getBoolean(CyberVpnService.KEY_FIREWALL_ENABLED, false)) {
        throw IllegalStateException("Сначала отключите правила Firewall: блокировка и обход VPN несовместимы.")
      }
      val service = CyberVpnService.runningInstance
      if (service?.refreshLockdownState() == true) {
        throw IllegalStateException("Отключите Android Lockdown (Block connections without VPN), чтобы исключённые приложения могли выйти напрямую.")
      }
      preferences.edit().putString(CyberVpnService.KEY_EXCLUDED_PACKAGES, JSONArray(packages).toString()).apply()
      service?.setExcludedApplications(packages)
      readFirewallSettings(context)
    }

    AsyncFunction("openVpnSettings") {
      val context = requireNotNull(appContext.reactContext) { "Приложение уже закрыто" }
      context.startActivity(Intent(Settings.ACTION_VPN_SETTINGS).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK))
    }

    Function("getLiveConnections") {
      CyberVpnService.runningInstance?.getLiveConnections().orEmpty()
    }

    Function("getTrafficStats") {
      CyberVpnService.runningInstance?.currentTrafficStats()?.let { stats ->
        mapOf("txBytes" to stats.txBytes, "rxBytes" to stats.rxBytes)
      }
    }
  }

  private fun readStatus(context: Context): Map<String, Any> {
    val preferences = context.getSharedPreferences(CyberVpnService.PREFERENCES, Context.MODE_PRIVATE)
    val service = CyberVpnService.runningInstance
    val isRunning = CyberVpnService.isRunning && service != null
    var state = preferences.getString(CyberVpnService.KEY_STATE, CyberVpnService.STATE_DISCONNECTED)
      ?: CyberVpnService.STATE_DISCONNECTED
    if (!isRunning && state in listOf(
        CyberVpnService.STATE_CONNECTING,
        CyberVpnService.STATE_CONNECTED,
        CyberVpnService.STATE_RECONNECTING,
        CyberVpnService.STATE_DISCONNECTING,
      )
    ) {
      state = CyberVpnService.STATE_DISCONNECTED
      preferences.edit().putString(CyberVpnService.KEY_STATE, state).remove(CyberVpnService.KEY_ERROR).apply()
    }
    val error = preferences.getString(CyberVpnService.KEY_ERROR, null)
    return buildMap {
      put("state", state)
      put("isRunning", isRunning)
      put("hasUnderlyingInternet", hasUnderlyingInternet(context))
      if (!error.isNullOrBlank()) put("error", error)
      if (isRunning && state != CyberVpnService.STATE_DISCONNECTED) {
        service?.currentSessionIdentity?.let { identity ->
          put("profileId", identity.profileId)
          put("profileOrigin", identity.profileOrigin)
          put("sessionId", identity.sessionId)
        }
      }
    }
  }

  private fun hasUnderlyingInternet(context: Context): Boolean = runCatching {
    val connectivity = context.getSystemService(ConnectivityManager::class.java)
      ?: return@runCatching false
    // INTERNET is sufficient: Android may not expose VALIDATED for a usable physical network.
    connectivity.allNetworks.any { network ->
      val capabilities = connectivity.getNetworkCapabilities(network) ?: return@any false
      capabilities.hasCapability(NetworkCapabilities.NET_CAPABILITY_INTERNET) &&
        capabilities.hasCapability(NetworkCapabilities.NET_CAPABILITY_NOT_VPN) &&
        !capabilities.hasTransport(NetworkCapabilities.TRANSPORT_VPN)
    }
  }.getOrDefault(false)

  private fun provisionClientRequest(context: Context, backendBaseUrl: String, bodyJson: String): Map<String, Any?> {
    val url = provisioningUrl(backendBaseUrl)
    val body = provisioningBody(bodyJson)
    val network = underlyingProvisioningNetwork(context)
      ?: throw IllegalStateException("Нет интернета: подключитесь к Wi-Fi или мобильной сети и повторите запрос ключа.")
    var connection: HttpsURLConnection? = null
    try {
      // Network.openConnection binds DNS and HTTPS to this physical network, not the TUN.
      // Android Lockdown availability still requires device/emulator verification.
      val https = network.openConnection(url) as? HttpsURLConnection
        ?: throw IllegalStateException("Безопасное соединение с сервером выдачи ключей недоступно.")
      connection = https
      https.requestMethod = "POST"
      https.instanceFollowRedirects = false
      https.connectTimeout = 8_000
      https.readTimeout = 30_000
      https.useCaches = false
      https.doOutput = true
      https.setRequestProperty("Content-Type", "application/json; charset=utf-8")
      https.setRequestProperty("Accept", "application/json")
      https.setRequestProperty("Cache-Control", "no-store")
      https.setFixedLengthStreamingMode(body.size)
      // Keep Android's standard TLS trust and hostname verification. No API key is sent.
      https.outputStream.use { it.write(body) }
      val status = https.responseCode
      check(status in 100..599) { "Сервер выдачи ключей вернул некорректный HTTP-ответ." }
      check(status !in 300..399) { "Сервер выдачи ключей перенаправил запрос. Перенаправления запрещены." }
      val stream = if (status >= 400) https.errorStream else https.inputStream
      val responseBody = stream?.use { readProvisioningResponse(it) } ?: ""
      val retryAfter = https.getHeaderField("Retry-After")?.takeIf { value ->
        value.length in 1..128 && value.all { it in ' '..'~' }
      }
      // The untrusted response stays in memory for the existing JS validator; never log it.
      return mapOf("status" to status, "body" to responseBody, "retryAfter" to retryAfter)
    } catch (_: SocketTimeoutException) {
      throw IllegalStateException("Сервер выдачи ключей не ответил вовремя. Повторите запрос позже.")
    } catch (_: SSLException) {
      throw IllegalStateException("Не удалось установить безопасное соединение с сервером выдачи ключей.")
    } catch (_: IOException) {
      throw IllegalStateException("Не удалось связаться с сервером выдачи ключей. Проверьте интернет и повторите запрос.")
    } catch (_: SecurityException) {
      throw IllegalStateException("Android заблокировал доступ к сети для запроса ключа. Проверьте настройки VPN и интернета.")
    } finally {
      runCatching { connection?.disconnect() }
    }
  }

  private fun provisioningUrl(backendBaseUrl: String): URL {
    val invalidAddress = "Некорректный адрес API CyberVPN в настройках сборки."
    require(backendBaseUrl.length <= 128) { invalidAddress }
    val base = try { URI(backendBaseUrl) } catch (_: Exception) {
      throw IllegalArgumentException(invalidAddress)
    }
    val host = "cybervpn-yz9eomdg.manus.space"
    require(!base.isOpaque && base.scheme == "https" && base.host == host && base.rawAuthority == host &&
      base.rawUserInfo == null && base.port == -1 && base.rawQuery == null && base.rawFragment == null &&
      (base.rawPath.isNullOrEmpty() || base.rawPath == "/")) { invalidAddress }
    // Only the configured origin is accepted; callers cannot choose a path or upstream.
    return URL("https://$host/api/vpn/client-key")
  }

  private fun provisioningBody(bodyJson: String): ByteArray {
    val invalidBody = "Некорректный запрос выдачи ключа CyberVPN."
    require(bodyJson.length <= 512 && bodyJson.toByteArray(Charsets.UTF_8).size <= 512) { invalidBody }
    val json = try {
      val input = JSONTokener(bodyJson)
      val parsed = input.nextValue() as? JSONObject ?: throw IllegalArgumentException(invalidBody)
      require(input.nextClean() == '\u0000') { invalidBody }
      parsed
    } catch (_: JSONException) {
      throw IllegalArgumentException(invalidBody)
    }
    val fields = json.keys()
    while (fields.hasNext()) require(fields.next() in setOf("action", "userId", "serverId")) { invalidBody }
    val action = json.opt("action") as? String
    val userId = json.opt("userId") as? String
    val serverId = json.opt("serverId") as? String
    require(action == "create" || action == "recreate") { invalidBody }
    require(userId != null && Regex("[a-zA-Z0-9._-]{8,80}").matches(userId)) { invalidBody }
    require(!json.has("serverId") || serverId in setOf("primary", "s1", "s2", "s3")) { invalidBody }
    // Serialize only allowlisted fields, rather than forwarding arbitrary caller JSON.
    return JSONObject().put("action", action).put("userId", userId).apply {
      if (serverId != null) put("serverId", serverId)
    }.toString().toByteArray(Charsets.UTF_8)
  }

  private fun underlyingProvisioningNetwork(context: Context): Network? = runCatching {
    val connectivity = context.getSystemService(ConnectivityManager::class.java)
      ?: return@runCatching null
    // Match hasUnderlyingInternet: INTERNET + NOT_VPN, without requiring VALIDATED.
    connectivity.allNetworks.firstOrNull { network ->
      val capabilities = connectivity.getNetworkCapabilities(network) ?: return@firstOrNull false
      capabilities.hasCapability(NetworkCapabilities.NET_CAPABILITY_INTERNET) &&
        capabilities.hasCapability(NetworkCapabilities.NET_CAPABILITY_NOT_VPN) &&
        !capabilities.hasTransport(NetworkCapabilities.TRANSPORT_VPN)
    }
  }.getOrNull()

  private fun readProvisioningResponse(stream: InputStream): String {
    val limit = 32 * 1024
    val output = ByteArrayOutputStream()
    val buffer = ByteArray(4096)
    while (true) {
      // At most one extra byte is inspected to detect an oversized body.
      val count = stream.read(buffer, 0, minOf(buffer.size, limit + 1 - output.size()))
      if (count == -1) break
      check(output.size() + count <= limit) { "Ответ сервера выдачи ключей слишком большой. Сохранённый ключ не изменён." }
      output.write(buffer, 0, count)
    }
    return output.toString(Charsets.UTF_8.name())
  }

  private fun readFirewallSettings(context: Context): Map<String, Any> {
    val preferences = context.getSharedPreferences(CyberVpnService.PREFERENCES, Context.MODE_PRIVATE)
    val service = CyberVpnService.runningInstance
    val lockdown = service?.refreshLockdownState() == true
    val alwaysOn = service?.refreshAlwaysOnState() == true
    val storedPackages = try {
      val json = JSONArray(preferences.getString(CyberVpnService.KEY_BLOCKED_PACKAGES, "[]") ?: "[]")
      (0 until json.length()).mapNotNull { index -> json.optString(index).takeIf(String::isNotBlank) }
    } catch (_: Throwable) { emptyList() }
    val packages = storedPackages.filter { packageName ->
      packageName != context.packageName && runCatching { context.packageManager.getApplicationInfo(packageName, 0) }.isSuccess
    }
    val storedExcluded = readPackageList(preferences.getString(CyberVpnService.KEY_EXCLUDED_PACKAGES, "[]"))
    val excluded = storedExcluded.filter { packageName ->
      packageName != context.packageName && runCatching { context.packageManager.getApplicationInfo(packageName, 0) }.isSuccess
    }
    if (packages != storedPackages) preferences.edit()
      .putString(CyberVpnService.KEY_BLOCKED_PACKAGES, JSONArray(packages).toString())
      .apply()
    if (excluded != storedExcluded) preferences.edit()
      .putString(CyberVpnService.KEY_EXCLUDED_PACKAGES, JSONArray(excluded).toString())
      .apply()
    return mapOf(
      "enabled" to preferences.getBoolean(CyberVpnService.KEY_FIREWALL_ENABLED, false),
      "blockAll" to preferences.getBoolean(CyberVpnService.KEY_BLOCK_ALL, false),
      "blockedPackages" to packages,
      "excludedPackages" to excluded,
      "lockdownEnabled" to lockdown,
      "alwaysOn" to alwaysOn,
      "hasSavedConfig" to !preferences.getString(CyberVpnService.KEY_CONFIG_URI, null).isNullOrBlank(),
    )
  }

  private fun readPackageList(raw: String?): List<String> = try {
    val json = JSONArray(raw ?: "[]")
    (0 until json.length()).mapNotNull { index -> json.optString(index).takeIf(String::isNotBlank) }
  } catch (_: Throwable) { emptyList() }
}
