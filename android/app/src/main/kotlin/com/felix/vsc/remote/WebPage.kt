package com.felix.vsc.remote

import android.annotation.SuppressLint
import android.content.Intent
import android.net.Uri
import android.net.http.SslError
import android.webkit.CookieManager
import android.webkit.SslErrorHandler
import android.webkit.ValueCallback
import android.webkit.WebChromeClient
import android.webkit.WebResourceError
import android.webkit.WebResourceRequest
import android.webkit.WebResourceResponse
import android.webkit.WebView
import android.webkit.WebViewClient
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.navigationBarsPadding
import androidx.compose.foundation.layout.padding
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.key
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.toArgb
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.unit.dp
import androidx.compose.ui.viewinterop.AndroidView
import androidx.core.net.toUri

// One view of VSC itself: EQ, Routing, loudspeakers and the rest, without the bar that it has on the
// computer. They come from there, so they always fit its version.
@Composable fun WebPage(remote: Remote, page: Page, onBack: () -> Unit) = Column(Modifier.fillMaxSize().navigationBarsPadding()) {
    val c = remote.computer ?: return@Column
    var title by remember(page) { mutableStateOf(page.title) }
    Top(title, onBack)
    var failed by remember(c.base) { mutableStateOf(false) }; var again by remember { mutableIntStateOf(0) }
    LaunchedEffect(remote.link) { if (failed && remote.link == Link.On) { failed = false; again++ } }
    if (failed) Column(Modifier.fillMaxSize().padding(24.dp), Arrangement.spacedBy(14.dp, Alignment.CenterVertically), Alignment.CenterHorizontally) {
        Text("${c.title} does not answer.", align = TextAlign.Center); Btn("Try again", go = true) { failed = false; again++ }
    } else {
        // A measurement or a calibration file, chosen on this phone.
        var give by remember { mutableStateOf<ValueCallback<Array<Uri>>?>(null) }
        val choose = rememberLauncherForActivityResult(ActivityResultContracts.OpenDocument()) { file -> give?.onReceiveValue(listOfNotNull(file).toTypedArray()); give = null }
        Box(Modifier.fillMaxSize()) { key(c.base, c.token, again) { Web(c, page.view, onFail = { failed = true }, onTitle = { title = it }) { give?.onReceiveValue(null); give = it; choose.launch(arrayOf("*/*")) } } }
    }
}

@SuppressLint("SetJavaScriptEnabled")                                  // only the page of VSC runs in here, see shouldOverrideUrlLoading
@Composable private fun Web(c: Computer, view: String, onFail: () -> Unit, onTitle: (String) -> Unit, onFile: (ValueCallback<Array<Uri>>) -> Unit) = AndroidView(modifier = Modifier.fillMaxSize(), onRelease = { it.destroy() }, factory = { context ->
    WebView(context).apply {
        setBackgroundColor(Look.back.toArgb())
        settings.javaScriptEnabled = true; settings.domStorageEnabled = true
        settings.allowFileAccess = false; settings.allowContentAccess = false; settings.setGeolocationEnabled(false)
        webViewClient = object : WebViewClient() {
            private fun isOurs(r: WebResourceRequest) = r.url.scheme == "http" && r.url.host == c.host && r.url.port == c.port
            // Other links, such as the source code, open in the browser.
            override fun shouldOverrideUrlLoading(view: WebView, request: WebResourceRequest): Boolean {
                if (isOurs(request)) return false
                if (request.url.scheme == "https") runCatching { context.startActivity(Intent(Intent.ACTION_VIEW, request.url.toString().toUri())) }
                return true
            }
            override fun onReceivedError(view: WebView, request: WebResourceRequest, error: WebResourceError) { if (request.isForMainFrame) onFail() }
            override fun onReceivedHttpError(view: WebView, request: WebResourceRequest, errorResponse: WebResourceResponse) { if (request.isForMainFrame) onFail() }
            override fun onReceivedSslError(view: WebView, handler: SslErrorHandler, error: SslError) = handler.cancel()
        }
        webChromeClient = object : WebChromeClient() {
            // From one view to another, such as from a measurement to the EQ. Before the page has a name, it is its address.
            override fun onReceivedTitle(view: WebView, title: String) { if (title.endsWith(" · VSC")) onTitle(title.removeSuffix(" · VSC")) }
            override fun onShowFileChooser(view: WebView, give: ValueCallback<Array<Uri>>, params: FileChooserParams): Boolean { onFile(give); return true }
        }
        CookieManager.getInstance().setCookie(c.base, "vsc_pair=${c.token}; Path=/; HttpOnly; SameSite=Strict") { loadUrl("${c.base}/?app=$view") }
    }
})
