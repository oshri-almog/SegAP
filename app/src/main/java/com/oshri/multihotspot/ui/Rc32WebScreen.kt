package com.oshri.multihotspot.ui

import android.annotation.SuppressLint
import android.content.ActivityNotFoundException
import android.content.Intent
import android.net.Uri
import android.webkit.CookieManager
import android.webkit.HttpAuthHandler
import android.webkit.ValueCallback
import android.webkit.WebChromeClient
import android.webkit.WebResourceRequest
import android.webkit.WebView
import android.webkit.WebViewClient
import android.webkit.WebViewDatabase
import androidx.activity.compose.BackHandler
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.filled.ArrowBack
import androidx.compose.material.icons.filled.Refresh
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.LinearProgressIndicator
import androidx.compose.material3.Scaffold
import androidx.compose.material3.Text
import androidx.compose.material3.TopAppBar
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.unit.dp
import androidx.compose.ui.viewinterop.AndroidView
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import com.oshri.multihotspot.HotspotController
import com.oshri.multihotspot.rc32.Rc32Api
import com.oshri.multihotspot.rc32.Rc32Manager

/**
 * The RC32's own web pages ("Open full web UI"), inside SegAP, signed in automatically. Tightly fenced: SegAP holds
 * the RC32's admin login, and the pages show names that any device in the HaLow or Wi-Fi network chooses itself.
 * - Only the RC32 itself opens here: http to its address on the USB link (from the engine), port 80. Every other
 *   link opens in the browser, without the login ([rc32WebAllowed]).
 * - The login is given only to that address, for HaLowRouter's realm, once per password SegAP knows; a refusal
 *   after that isn't answered again.
 * - No pop-up windows, no file or content access, nothing of the app exposed to the page's JavaScript.
 * - Leaving forgets the login and cookies the web view may keep. So does the link going down (unplugged, the RC32
 *   restarting): the page goes away at once, before its own polling (with the login) could reach the address over
 *   the phone's other networks, and comes back when the link is up again at the same address.
 * - The page's confirmations (restart, factory reset, firmware) show as dialogs, and its file fields (restore,
 *   flash) open the system's file picker.
 * The app allows plain http (network security config) because of this page: the checks here are what limits it.
 */
@SuppressLint("SetJavaScriptEnabled")
@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun Rc32WebScreen(linkId: String, onDone: () -> Unit) {
    val config by HotspotController.config.collectAsStateWithLifecycle()
    val usb by HotspotController.usb.collectAsStateWithLifecycle()
    val context = LocalContext.current
    val link = config.usbLink(linkId)
    // The address as the engine reports it, checked like the API does (a plain IPv4 literal of a link that is up).
    // Fixed for the page's life; the page is shown only while the link is up at that address.
    val peer = remember { link?.let { Rc32Api.forLink(usb?.link(linkId), it.serial, Rc32Manager.logins)?.host } }
    if (link == null || peer == null) {
        LaunchedEffect(Unit) { onDone() }
        return
    }
    val linkUp = Rc32Api.forLink(usb?.link(linkId), link.serial, Rc32Manager.logins)?.host == peer
    var webView by remember { mutableStateOf<WebView?>(null) }
    var loading by remember { mutableStateOf(true) }
    var title by remember { mutableStateOf(link.name) }
    var authError by remember { mutableStateOf<String?>(null) }
    val client = remember {
        Rc32WebClient(
            peer = peer,
            passwords = { Rc32Manager.logins.get(link.serial).let { l -> l.passwords.map { l.user to it } } },
            onOutside = { url ->
                try {
                    context.startActivity(Intent(Intent.ACTION_VIEW, Uri.parse(url)).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK))
                } catch (e: ActivityNotFoundException) {
                    // Nothing opens it: stay on the RC32's page.
                }
            },
            onAuthFailed = { authError = "The RC32 refused SegAP's login. Enter its password in Manage RC32 (or reset it over USB)." },
            onLoading = { loading = it },
            onTitle = { t -> if (!t.isNullOrBlank() && !t.startsWith("http")) title = t },
        )
    }

    // The page's file fields (restore a backup, flash a .bin): the system's picker, one file.
    var fileCallback by remember { mutableStateOf<ValueCallback<Array<Uri>>?>(null) }
    val picker = rememberLauncherForActivityResult(ActivityResultContracts.OpenDocument()) { uri ->
        fileCallback?.onReceiveValue(uri?.let { arrayOf(it) })
        fileCallback = null
    }
    val chrome = remember {
        // JavaScript dialogs (confirm before a restart, a reset, a flash): the web view's own (the defaults of
        // WebChromeClient). Without a WebChromeClient they are cancelled and every confirm() says no.
        object : WebChromeClient() {
            override fun onShowFileChooser(view: WebView, callback: ValueCallback<Array<Uri>>, params: FileChooserParams): Boolean {
                fileCallback?.onReceiveValue(null)
                fileCallback = callback
                try {
                    picker.launch(arrayOf("*/*"))
                } catch (e: ActivityNotFoundException) {
                    fileCallback = null
                    callback.onReceiveValue(null)
                }
                return true
            }
        }
    }

    /** The login the page was given, and its cookies, aren't kept beyond the page. */
    fun forgetLogin() {
        WebViewDatabase.getInstance(context).clearHttpAuthUsernamePassword()
        CookieManager.getInstance().removeAllCookies(null)
    }

    BackHandler {
        val w = webView
        if (w != null && w.canGoBack()) w.goBack() else onDone()
    }

    DisposableEffect(Unit) {
        onDispose {
            // (The web view itself goes with its AndroidView: onRelease.)
            forgetLogin()
            fileCallback?.onReceiveValue(null)
            fileCallback = null
        }
    }

    Scaffold(
        topBar = {
            TopAppBar(
                title = { Text(title, maxLines = 1) },
                navigationIcon = { IconButton(onClick = onDone) { Icon(Icons.AutoMirrored.Filled.ArrowBack, contentDescription = "Close") } },
                actions = {
                    IconButton(onClick = { authError = null; client.retryLogin(); webView?.reload() }, enabled = linkUp) { Icon(Icons.Default.Refresh, contentDescription = "Reload") }
                },
            )
        },
    ) { padding ->
        Column(Modifier.fillMaxSize().padding(padding)) {
            if (!linkUp) {
                // Not even a web view in the background: its scripts poll the RC32 with SegAP's login, and with the
                // link gone that address leads over Wi-Fi or mobile data.
                MessageCard(
                    "The RC32 isn't reachable now",
                    "The page closed when the USB link went down (unplugged, or the RC32 is restarting). It opens again when the link is back.",
                    error = false,
                )
                return@Column
            }
            if (loading) LinearProgressIndicator(Modifier.fillMaxWidth())
            authError?.let { MessageCard("Wrong RC32 password", it, error = true) }
            AndroidView(
                modifier = Modifier.fillMaxSize(),
                // The screen closes or the link went down: the web view goes, with the login it was given.
                onRelease = { w ->
                    w.stopLoading()
                    w.destroy()
                    if (webView == w) webView = null
                    forgetLogin()
                },
                factory = { ctx ->
                    WebView(ctx).apply {
                        settings.apply {
                            javaScriptEnabled = true
                            domStorageEnabled = true
                            setSupportMultipleWindows(false)
                            javaScriptCanOpenWindowsAutomatically = false
                            allowFileAccess = false
                            allowContentAccess = false
                            setGeolocationEnabled(false)
                        }
                        webViewClient = client
                        webChromeClient = chrome
                        loadUrl("http://$peer/")
                        webView = this
                    }
                },
            )
        }
    }
}

/**
 * Keeps the web view on the RC32 at [peer] and signs in there only. [passwords]: the logins to offer, in order (the
 * saved one, then one SegAP set that may not be in effect yet); each is offered once, until [retryLogin].
 */
private class Rc32WebClient(
    private val peer: String,
    private val passwords: () -> List<Pair<String, String>>,
    private val onOutside: (String) -> Unit,
    private val onAuthFailed: () -> Unit,
    private val onLoading: (Boolean) -> Unit,
    private val onTitle: (String?) -> Unit,
) : WebViewClient() {
    private var tries = 0

    /** The user asked to load again (Reload): offer the logins once more. */
    fun retryLogin() { tries = 0 }

    override fun shouldOverrideUrlLoading(view: WebView, request: WebResourceRequest): Boolean {
        val url = request.url.toString()
        if (rc32WebAllowed(url, peer)) return false
        // Only what the user opened goes to the browser; a page can't send them away by itself (a redirect).
        if (request.hasGesture()) onOutside(url)
        return true
    }

    override fun onReceivedHttpAuthRequest(view: WebView, handler: HttpAuthHandler, host: String?, realm: String?) {
        if (host != peer || realm != "HaLowRouter") {
            handler.cancel()
            return
        }
        val logins = passwords()
        val login = logins.getOrNull(tries)
        if (login == null) {
            handler.cancel()
            onAuthFailed()
            return
        }
        tries++
        handler.proceed(login.first, login.second)
    }

    override fun onPageStarted(view: WebView, url: String?, favicon: android.graphics.Bitmap?) = onLoading(true)

    override fun onPageFinished(view: WebView, url: String?) {
        onLoading(false)
        onTitle(view.title)
    }
}
