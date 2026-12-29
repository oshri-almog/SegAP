package com.oshri.multihotspot.ui

import android.Manifest
import android.content.pm.PackageManager
import android.os.Build
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.imePadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.foundation.verticalScroll
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.filled.ArrowBack
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.Button
import androidx.compose.material3.Card
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.LinearProgressIndicator
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Scaffold
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.material3.TopAppBar
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableLongStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.input.KeyboardCapitalization
import androidx.compose.ui.text.input.KeyboardType
import androidx.compose.ui.unit.dp
import androidx.core.content.ContextCompat
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.compose.LifecycleEventEffect
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import com.oshri.multihotspot.mgmt.LocationTracker
import com.oshri.multihotspot.mgmt.MgmtAgent
import com.oshri.multihotspot.mgmt.MgmtSettings
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch

/** Hotspot tab, bottom: the management server, with what it is doing; [onOpen] opens [MgmtScreen]. */
@Composable
fun MgmtSection(onOpen: () -> Unit) {
    val settings by MgmtAgent.settings.collectAsStateWithLifecycle()
    val state by MgmtAgent.state.collectAsStateWithLifecycle()
    val now = tickingNow(state)
    val s = settings
    Column(verticalArrangement = Arrangement.spacedBy(4.dp)) {
        SectionLabel(
            "Management server",
            "Lets your own SegAP management server (reached over Tailscale) see this phone's status and " +
                "manage its settings, its hotspot and the RC32 boards on its USB port.",
        )
        if (s != null) Text(
            "Managed by ${s.displayName}: ${mgmtStateLine(state, now)}",
            style = MaterialTheme.typography.bodySmall,
            color = MaterialTheme.colorScheme.onSurfaceVariant,
        )
        OutlinedButton(onClick = onOpen) { Text(if (s == null) "Connect to a server" else "Management server") }
    }
}

/** What the agent is doing, in one line. [now]: epoch ms (for "trying again in"; see [tickingNow]). */
fun mgmtStateLine(st: MgmtAgent.State, now: Long): String = when (st.phase) {
    MgmtAgent.Phase.OFF -> "not enrolled"
    MgmtAgent.Phase.PAUSED -> "off (not connected)"
    MgmtAgent.Phase.CONNECTING -> st.message ?: "connecting..."
    MgmtAgent.Phase.CONNECTED -> "connected"
    MgmtAgent.Phase.WAITING -> {
        val s = ((st.retryAt - now + 999) / 1000).coerceAtLeast(0)
        "not connected: ${st.message ?: "no connection"}." + when {
            st.retryAt == 0L -> "" // no attempt planned
            s > 0 -> " Trying again in ${formatWait(s)}."
            else -> " Trying again..."
        }
    }
    MgmtAgent.Phase.REMOVED -> MgmtAgent.REMOVED_MESSAGE
}

/** The time for [mgmtStateLine]: ticks every second while the agent waits, so "Trying again in ..." counts down. */
@Composable
private fun tickingNow(state: MgmtAgent.State): Long {
    var now by remember { mutableLongStateOf(System.currentTimeMillis()) }
    LaunchedEffect(state.phase, state.retryAt) {
        now = System.currentTimeMillis()
        while (state.phase == MgmtAgent.Phase.WAITING && state.retryAt != 0L) {
            delay(1_000)
            now = System.currentTimeMillis()
        }
    }
    return now
}

private fun formatWait(s: Long): String = if (s < 60) "$s s" else "${s / 60} min ${s % 60} s"

/**
 * The management server: enroll this phone (server address and code, or a segap://mgmt/enroll link the user
 * confirms here), see the connection, pause it, share the phone's location, forget the server.
 */
@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun MgmtScreen(onDone: () -> Unit) {
    val settings by MgmtAgent.settings.collectAsStateWithLifecycle()
    val state by MgmtAgent.state.collectAsStateWithLifecycle()
    val pending by MgmtAgent.pendingEnroll.collectAsStateWithLifecycle()
    val context = LocalContext.current
    val scope = rememberCoroutineScope()
    val showMessage = LocalShowMessage.current

    var url by rememberSaveable { mutableStateOf(pending?.url ?: settings?.serverUrl ?: "") }
    var code by rememberSaveable { mutableStateOf(pending?.code ?: "") }
    // A link that arrives while the screen is open fills the fields in too.
    LaunchedEffect(pending) { pending?.let { url = it.url; code = it.code } }
    var enrolling by remember { mutableStateOf(false) }
    var error by remember { mutableStateOf<String?>(null) }
    var confirmForget by remember { mutableStateOf(false) }
    var enrollAgain by rememberSaveable { mutableStateOf(false) }

    val now = tickingNow(state)

    // The location permission may be granted (or revoked) in Android's settings while SegAP is away: looked at again
    // each time this screen comes back, and the running agent takes it (its service becomes a location one).
    var permitted by remember { mutableStateOf(LocationTracker.hasPermission(context)) }
    LifecycleEventEffect(Lifecycle.Event.ON_RESUME) {
        val p = LocationTracker.hasPermission(context)
        if (p != permitted) {
            permitted = p
            MgmtAgent.startIfEnabled(context)
        }
    }

    val locationPermission = rememberLauncherForActivityResult(ActivityResultContracts.RequestMultiplePermissions()) { granted ->
        permitted = LocationTracker.hasPermission(context)
        if (granted.values.any { it }) MgmtAgent.setShareLocation(true)
        else showMessage("Without the location permission SegAP can't share this phone's location")
    }
    // The "Managed by" notification: on Android 13+ only shown with this permission.
    val notificationPermission = rememberLauncherForActivityResult(ActivityResultContracts.RequestPermission()) { }

    fun enroll() {
        error = null
        enrolling = true
        scope.launch {
            val err = MgmtAgent.enroll(url, code)
            enrolling = false
            error = err
            if (err == null) {
                code = ""
                enrollAgain = false
                showMessage("Enrolled with ${MgmtAgent.settings.value?.displayName ?: "the server"}")
                if (Build.VERSION.SDK_INT >= 33 &&
                    ContextCompat.checkSelfPermission(context, Manifest.permission.POST_NOTIFICATIONS) != PackageManager.PERMISSION_GRANTED
                ) notificationPermission.launch(Manifest.permission.POST_NOTIFICATIONS)
            }
        }
    }

    Scaffold(
        topBar = {
            TopAppBar(
                title = { Text("Management server") },
                navigationIcon = { IconButton(onClick = onDone) { Icon(Icons.AutoMirrored.Filled.ArrowBack, contentDescription = "Back") } },
            )
        },
    ) { padding ->
        Column(
            Modifier.fillMaxSize().padding(padding).imePadding().verticalScroll(rememberScrollState()).padding(16.dp),
            verticalArrangement = Arrangement.spacedBy(10.dp),
        ) {
            val s = settings
            if (s != null) {
                ConnectionCard(s, state, now)
                if (!s.removed) {
                    SwitchRow(
                        "Connected to the server",
                        "Off: the server shows this phone as offline and can't manage it. It stays enrolled.",
                        s.enabled,
                    ) { MgmtAgent.setEnabled(it) }
                    SwitchRow(
                        "Share this phone's location",
                        "Sent with the phone's reports, so the server can map signal strength by place. Only while the " +
                            "server asks for it; uses GPS meanwhile. Allow location while using the app: SegAP keeps " +
                            "getting it while its \"Managed by\" notification shows.",
                        s.shareLocation,
                        note = when {
                            s.shareLocation && !permitted -> "The location permission is off: allow it in Android's settings."
                            s.shareLocation && !s.serverWantsLocation -> "The server doesn't ask for it at the moment."
                            else -> null
                        },
                    ) { on ->
                        when {
                            !on -> MgmtAgent.setShareLocation(false)
                            permitted -> MgmtAgent.setShareLocation(true)
                            else -> locationPermission.launch(
                                arrayOf(Manifest.permission.ACCESS_FINE_LOCATION, Manifest.permission.ACCESS_COARSE_LOCATION),
                            )
                        }
                    }
                }
                OutlinedButton(onClick = { confirmForget = true }) { Text("Forget this server") }
            }

            val showForm = s == null || s.removed || enrollAgain || pending != null
            if (showForm) {
                SectionLabel(if (s == null) "Enroll this phone" else "Enroll again")
                val p = pending
                if (p != null) {
                    MessageCard(
                        "Connect to this server?",
                        "${p.url}\n\nOnly enroll with your own server: it will see this phone's status and can change all of " +
                            "SegAP's settings (Wi-Fi passwords included), start and stop the hotspot, and manage the RC32 " +
                            "boards on the phone's USB port.",
                        error = false,
                    )
                } else {
                    Text(
                        "Create an enrollment code on the server (or scan its QR code with the camera), then enter it " +
                            "here. The server will see this phone's status and can change SegAP's settings, start and " +
                            "stop the hotspot, and manage the RC32 boards on the phone's USB port.",
                        style = MaterialTheme.typography.bodySmall,
                        color = MaterialTheme.colorScheme.onSurfaceVariant,
                    )
                }
                if (s != null && !s.removed) {
                    Text(
                        "Enrolling again replaces the enrollment with ${s.displayName}.",
                        style = MaterialTheme.typography.bodySmall,
                        color = MaterialTheme.colorScheme.onSurfaceVariant,
                    )
                }
                OutlinedTextField(
                    value = url, onValueChange = { url = it.trim() },
                    label = { Text("Server address") },
                    placeholder = { Text("https://segap-mgmt.your-tailnet.ts.net") },
                    supportingText = { Text("Reachable only over Tailscale: Tailscale must be on, on this phone.") },
                    singleLine = true,
                    keyboardOptions = KeyboardOptions(keyboardType = KeyboardType.Uri),
                    modifier = Modifier.fillMaxWidth(),
                )
                OutlinedTextField(
                    value = code, onValueChange = { code = it },
                    label = { Text("Enrollment code") },
                    supportingText = { Text("From the server. Each code works once, for 24 hours.") },
                    singleLine = true,
                    keyboardOptions = KeyboardOptions(capitalization = KeyboardCapitalization.Characters, keyboardType = KeyboardType.Ascii),
                    modifier = Modifier.fillMaxWidth(),
                )
                error?.let { MessageCard("Couldn't enroll", it, error = true, onDismiss = { error = null }) }
                if (enrolling) LinearProgressIndicator(Modifier.fillMaxWidth())
                Row(horizontalArrangement = Arrangement.spacedBy(8.dp), verticalAlignment = Alignment.CenterVertically) {
                    Button(onClick = { enroll() }, enabled = !enrolling && url.isNotBlank() && code.isNotBlank()) { Text("Enroll") }
                    if (pending != null || enrollAgain) TextButton(onClick = {
                        MgmtAgent.dismissPendingEnroll()
                        enrollAgain = false
                        code = ""
                        error = null
                    }) { Text("Cancel") }
                }
            } else {
                TextButton(onClick = { enrollAgain = true; url = s?.serverUrl ?: url }) { Text("Enroll again with a new code") }
            }
        }
    }

    if (confirmForget) {
        val name = settings?.displayName ?: "the server"
        AlertDialog(
            onDismissRequest = { confirmForget = false },
            title = { Text("Forget this server?") },
            text = {
                Text(
                    "SegAP disconnects from $name and deletes its login there. The server still lists the phone until it " +
                        "is removed there. Connecting again needs a new enrollment code.",
                )
            },
            confirmButton = {
                TextButton(onClick = {
                    confirmForget = false
                    MgmtAgent.forget()
                    showMessage("Forgot $name")
                }) { Text("Forget") }
            },
            dismissButton = { TextButton(onClick = { confirmForget = false }) { Text("Cancel") } },
        )
    }
}

@Composable
private fun ConnectionCard(s: MgmtSettings, state: MgmtAgent.State, now: Long) {
    Card(Modifier.fillMaxWidth()) {
        Column(Modifier.padding(16.dp), verticalArrangement = Arrangement.spacedBy(4.dp)) {
            Text("Managed by ${s.displayName}", style = MaterialTheme.typography.titleMedium)
            Text(s.serverUrl, fontFamily = FontFamily.Monospace, style = MaterialTheme.typography.bodySmall)
            if (s.deviceName.isNotBlank()) {
                Text("This phone is \"${s.deviceName}\" on the server.", style = MaterialTheme.typography.bodySmall)
            }
            val line = mgmtStateLine(state, now).replaceFirstChar { it.uppercase() }
            Text(
                line,
                style = MaterialTheme.typography.bodyMedium,
                color = when (state.phase) {
                    MgmtAgent.Phase.CONNECTED -> MaterialTheme.colorScheme.primary
                    MgmtAgent.Phase.WAITING, MgmtAgent.Phase.REMOVED -> MaterialTheme.colorScheme.error
                    else -> MaterialTheme.colorScheme.onSurfaceVariant
                },
            )
            if (state.phase == MgmtAgent.Phase.REMOVED) {
                Text(
                    "Enroll it again with a new code from the server, or forget the server.",
                    style = MaterialTheme.typography.bodySmall,
                )
            }
            if (state.phase == MgmtAgent.Phase.WAITING) {
                TextButton(onClick = { MgmtAgent.retryNow() }) { Text("Try now") }
            }
        }
    }
}
