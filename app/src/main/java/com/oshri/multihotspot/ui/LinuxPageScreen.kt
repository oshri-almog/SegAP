package com.oshri.multihotspot.ui

import android.annotation.SuppressLint
import android.content.ActivityNotFoundException
import android.content.Intent
import android.net.Uri
import android.net.http.SslCertificate
import android.net.http.SslError
import android.webkit.CookieManager
import android.webkit.SslErrorHandler
import android.webkit.ValueCallback
import android.webkit.WebChromeClient
import android.webkit.WebResourceError
import android.webkit.WebResourceRequest
import android.webkit.WebStorage
import android.webkit.WebView
import android.webkit.WebViewClient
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
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.LinearProgressIndicator
import androidx.compose.material3.Scaffold
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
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
import com.oshri.multihotspot.rc32.LinuxBoard
import com.oshri.multihotspot.rc32.LinuxBoard.CertTrust
import com.oshri.multihotspot.rc32.LinuxBoards
import java.security.MessageDigest

/**
 * The own page of a board that runs SegAP itself ("Open the board's page"), inside SegAP: other apps, the browser too,
 * may not open connections to a board (the engine's mu_OUT). Fenced like the RC32's page ([Rc32WebScreen]): only HTTPS to
 * the board's address on the USB link, on its page's port ([boardWebAllowed]); every other link opens in the browser;
 * no pop-ups, no files or content; the page goes away with the link, and its login with the page. SegAP doesn't know
 * the board's password: the user signs in.
 *
 * The board made its certificate itself, so Android can't check who it is from. SegAP goes on only for that address and
 * only with the certificate it saw there the first time; another one is asked about. Nothing else is let through.
 */
@SuppressLint("SetJavaScriptEnabled")
@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun LinuxPageScreen(linkId: String, onDone: () -> Unit) {
    val config by HotspotController.config.collectAsStateWithLifecycle()
    val usb by HotspotController.usb.collectAsStateWithLifecycle()
    val context = LocalContext.current
    val link = config.usbLink(linkId)
    fun address(): String? = link?.takeIf { usbLinkManageable(it, usb) }?.let { usb?.link(linkId)?.peer }
    // The engine's address, fixed for the page's life; the page is there only while the link is up at that address.
    val peer = remember { address() }
    if (link == null || peer == null) {
        LaunchedEffect(Unit) { onDone() }
        return
    }
    val linkUp = address() == peer
    // The board may have closed its page over USB: asked again while this is open, in case its owner opens it.
    val boards by LinuxBoards.states.collectAsStateWithLifecycle()
    val closed = if (linkUp) boardPageProblem(link, usb, boards[link.serial]?.now(usb?.device(link.serial))) else null
    DisposableEffect(link.serial) {
        LinuxBoards.hold(link.serial)
        onDispose { LinuxBoards.release(link.serial) }
    }
    var webView by remember { mutableStateOf<WebView?>(null) }
    var loading by remember { mutableStateOf(true) }
    var title by remember { mutableStateOf(link.name) }
    var problem by remember { mutableStateOf<String?>(null) }
    // Another certificate than the first time: its SHA-256, until the user has decided.
    var changedCert by remember { mutableStateOf<String?>(null) }

    val client = remember {
        BoardWebClient(
            peer = peer,
            trust = { onPage, sha ->
                LinuxBoard.certTrust(onPage, sha, LinuxBoards.cert(link.serial)).also {
                    if (it == CertTrust.FIRST && sha != null) LinuxBoards.setCert(link.serial, sha)
                    if (it == CertTrust.CHANGED) changedCert = sha
                }
            },
            onOutside = { url ->
                try {
                    context.startActivity(Intent(Intent.ACTION_VIEW, Uri.parse(url)).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK))
                } catch (e: ActivityNotFoundException) {
                    // Nothing opens it: stay on the board's page.
                }
            },
            onFailed = { problem = "The board's page didn't open ($it). Wait a moment, then tap Reload." },
            onLoading = { loading = it; if (it) problem = null },
            onTitle = { t -> if (!t.isNullOrBlank() && !t.startsWith("http")) title = t },
        )
    }

    // The page's file fields (restore a backup, install a package): the system's picker, one file.
    var fileCallback by remember { mutableStateOf<ValueCallback<Array<Uri>>?>(null) }
    val picker = rememberLauncherForActivityResult(ActivityResultContracts.OpenDocument()) { uri ->
        fileCallback?.onReceiveValue(uri?.let { arrayOf(it) })
        fileCallback = null
    }
    val chrome = remember {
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

    /** The user's login on the page isn't kept beyond it. */
    fun forgetLogin() {
        CookieManager.getInstance().removeAllCookies(null)
        WebStorage.getInstance().deleteAllData()
    }

    BackHandler {
        val w = webView
        if (w != null && w.canGoBack()) w.goBack() else onDone()
    }

    DisposableEffect(Unit) {
        onDispose {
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
                actions = { IconButton(onClick = { problem = null; webView?.reload() }, enabled = linkUp && closed == null) { Icon(Icons.Default.Refresh, contentDescription = "Reload") } },
            )
        },
    ) { padding ->
        Column(Modifier.fillMaxSize().padding(padding)) {
            if (!linkUp) {
                // Not even a web view in the background: with the link gone, its address leads over Wi-Fi or mobile data.
                MessageCard(
                    "The board isn't reachable now",
                    "The page closed when the USB link went down (unplugged, or the board is reconnecting). It opens again when the link is back.",
                    error = false,
                )
                return@Column
            }
            if (closed != null) {
                MessageCard("The board's page is closed here", closed, error = false)
                return@Column
            }
            if (loading) LinearProgressIndicator(Modifier.fillMaxWidth())
            problem?.let { MessageCard("No answer", it, error = true) }
            AndroidView(
                modifier = Modifier.fillMaxSize(),
                onRelease = { w ->
                    w.stopLoading()
                    // What was let through here counts only for this page.
                    w.clearSslPreferences()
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
                        loadUrl("https://$peer:${LinuxBoard.PAGE_PORT}/")
                        webView = this
                    }
                },
            )
        }
    }

    changedCert?.let { sha ->
        AlertDialog(
            onDismissRequest = {},
            title = { Text("The board has another certificate") },
            text = {
                Text(
                    "It isn't the one SegAP saw on this board's page before. That is normal after SegAP was installed on the board again. " +
                        "If it wasn't, close the page and check which board is plugged in.\n\nSHA-256: ${sha.chunked(8).joinToString(" ")}",
                )
            },
            confirmButton = { TextButton(onClick = { LinuxBoards.setCert(link.serial, sha); changedCert = null; webView?.loadUrl("https://$peer:${LinuxBoard.PAGE_PORT}/") }) { Text("Open the page") } },
            dismissButton = { TextButton(onClick = { changedCert = null; onDone() }) { Text("Close") } },
        )
    }
}

/** Keeps the web view on the page of the board at [peer], and lets only its own certificate through ([trust]). */
private class BoardWebClient(
    private val peer: String,
    private val trust: (onPage: Boolean, sha: String?) -> CertTrust,
    private val onOutside: (String) -> Unit,
    private val onFailed: (String) -> Unit,
    private val onLoading: (Boolean) -> Unit,
    private val onTitle: (String?) -> Unit,
) : WebViewClient() {

    override fun shouldOverrideUrlLoading(view: WebView, request: WebResourceRequest): Boolean {
        val url = request.url.toString()
        if (boardWebAllowed(url, peer)) return false
        // Only what the user opened goes to the browser; a page can't send them away by itself (a redirect).
        if (request.hasGesture()) onOutside(url)
        return true
    }

    /** Android doesn't know who signed the certificate (the board did): see [LinuxBoard.certTrust]. */
    @SuppressLint("WebViewClientOnReceivedSslError")
    override fun onReceivedSslError(view: WebView, handler: SslErrorHandler, error: SslError) {
        // Not a broken certificate; its dates don't matter (small boards have no clock of their own).
        val onPage = boardWebAllowed(error.url ?: "", peer) && !error.hasError(SslError.SSL_INVALID)
        when (trust(onPage, sha256(error.certificate))) {
            CertTrust.YES, CertTrust.FIRST -> handler.proceed()
            CertTrust.CHANGED, CertTrust.NO -> handler.cancel()
        }
    }

    override fun onReceivedError(view: WebView, request: WebResourceRequest, error: WebResourceError) {
        if (request.isForMainFrame) onFailed(error.description?.toString() ?: "no connection")
    }

    override fun onPageStarted(view: WebView, url: String?, favicon: android.graphics.Bitmap?) = onLoading(true)

    override fun onPageFinished(view: WebView, url: String?) {
        onLoading(false)
        onTitle(view.title)
    }

    private fun sha256(c: SslCertificate?): String? = runCatching {
        c?.x509Certificate?.encoded?.let { der -> MessageDigest.getInstance("SHA-256").digest(der).joinToString("") { "%02x".format(it) } }
    }.getOrNull()
}
