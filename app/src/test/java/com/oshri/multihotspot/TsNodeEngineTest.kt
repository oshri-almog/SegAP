package com.oshri.multihotspot

import com.oshri.multihotspot.model.EngineStatus
import com.oshri.multihotspot.engine.TsKeyLogin
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Assume.assumeTrue
import org.junit.Before
import org.junit.Test
import java.io.File
import java.nio.file.Files
import java.util.concurrent.TimeUnit

/**
 * A network's Tailscale node signed in with the management server's key, by the real script ("ts-authkey", run by
 * bash) against a stand-in tailscale CLI that records how it was called. The node's network namespace isn't made
 * (ts_net_up is stubbed): what is checked is the login, and that the key goes only where it must. Needs bash (Git
 * Bash on Windows): skipped without it.
 */
class TsNodeEngineTest {

    /** What outlives the process that starts it needs its own process group: Android's sh, ended by a TERM, ends the whole group. */
    @Test fun instancesOutliveTheWatchdog() {
        val s = File("src/main/assets/mh_engine.sh").readText().replace("\\\n", " ").lines().filter { it.trimEnd().endsWith(" &") }
        for (what in listOf("sleep \$((TS_HOLD", "\$TSD/bin/tailscaled ")) {
            val l = s.filter { it.contains(what) }
            assertTrue(what, l.isNotEmpty() && l.all { it.contains("setsid ") })
        }
    }

    private val script = File("src/main/assets/mh_engine.sh").readText()
    private lateinit var tmp: File
    private lateinit var copy: File
    private lateinit var tsd: File
    private var bash: String? = null

    private val key = "tskey-auth-kQ7a1b2c3CNTRL-good9y8w7v6u5"
    private val name = "segap-s10-4f2a-home"

    /** A tailscale CLI: logs its arguments, keeps the key file it was handed, answers status from a state file. */
    private val fakeCli = """
        #!/bin/bash
        d=${'$'}(dirname "${'$'}0")
        echo "${'$'}*" >> "${'$'}d/calls"
        for a in "${'$'}@"; do case "${'$'}a" in --auth-key=file:*) cp "${'$'}{a#--auth-key=file:}" "${'$'}d/key.seen" ;; esac; done
        case " ${'$'}* " in
          *" up "*)
            sleep 1
            if grep -q good "${'$'}d/key.seen" 2>/dev/null; then echo Running > "${'$'}d/state"; exit 0; fi
            echo "backend error: invalid key: ${'$'}(cat "${'$'}d/key.seen")"; exit 1 ;;
          *" status "*)
            st=${'$'}(cat "${'$'}d/state" 2>/dev/null || echo NeedsLogin)
            printf '{\n  "BackendState": "%s",\n  "AuthURL": "",\n  "TailscaleIPs": [\n    "100.101.1.7",\n    "fd7a:115c:a1e0::1"\n  ],\n  "Self": {\n    "ID": "nTEST123",\n    "PublicKey": "nodekey:abc",\n    "HostName": "$name",\n    "TailscaleIPs": [\n      "100.101.1.7"\n    ]\n  }\n}\n' "${'$'}st" ;;
        esac
        exit 0
    """.trimIndent() + "\n"

    @Before fun setUp() {
        val onPath = System.getenv("PATH").orEmpty().split(File.pathSeparator).filter { it.isNotBlank() }
            .flatMap { listOf(File(it, "bash"), File(it, "bash.exe")) }
            .filterNot { it.path.contains("System32", ignoreCase = true) || it.path.contains("WindowsApps", ignoreCase = true) }
        bash = (listOf(File("/bin/bash"), File("/usr/bin/bash"), File("C:/Program Files/Git/bin/bash.exe")) + onPath)
            .firstOrNull { it.isFile && it.canExecute() }?.path
        assumeTrue("bash not available", bash != null)
        tmp = Files.createTempDirectory("tsnode").toFile()
        val root = tmp.absolutePath.replace('\\', '/')
        val dispatcher = "\ncase \"\$1\" in\n  start)  start \"\$2\" ;;"
        assertTrue("dispatcher not found", script.contains(dispatcher))
        copy = File(tmp, "mh_engine.sh").apply {
            writeText(script.replace("\nST=/data/adb/multihotspot\n", "\nST=$root/st\n")
                .replace(dispatcher, "\n[ \"\$1\" = __test ] && { eval \"\$2\"; exit \$?; }$dispatcher"))
        }
        tsd = File(tmp, "st/ts")
        File(tsd, "bin").mkdirs()
        File(tsd, "bin/tailscale").writeText(fakeCli)
        File(tsd, "bin/tailscaled").writeText("#!/bin/bash\nexit 0\n")
        File(tmp, "app").mkdirs()
    }

    @After fun tearDown() {
        if (::tmp.isInitialized) tmp.deleteRecursively()
    }

    private fun sh(code: String): Pair<Int, String> {
        val f = File(tmp, "cmd.sh").apply { writeText(code + "\n") }
        val pb = ProcessBuilder(bash, f.name).redirectErrorStream(true).directory(tmp)
        pb.environment()["COPY"] = copy.absolutePath.replace('\\', '/')
        pb.environment()["MH_TSMODE"] = "ns" // Git Bash has no /proc/self/ns; the other mode: TsMainEngineTest
        val p = pb.start()
        val out = p.inputStream.bufferedReader().readText()
        assertTrue("bash timed out: $code", p.waitFor(120, TimeUnit.SECONDS))
        return p.exitValue() to out.replace("\r", "")
    }

    /** "mh_engine.sh ts-authkey" with the node's namespace stubbed, the key in a file of the "app" as Engine.kt writes it. */
    private fun login(k: String, hostname: String?): Pair<Int, String> {
        File(tmp, "app/tskey-1").writeText(k + "\n")
        val stubs = "ts_net_up() { return 0; }; pkill() { return 1; }"
        val call = "ts_authkey g1 \"\$(pwd)/app/tskey-1\"" + (hostname?.let { " $it" } ?: "")
        return sh("sh \"\$COPY\" __test '$stubs; $call'")
    }

    private fun calls() = File(tsd, "bin/calls").takeIf { it.exists() }?.readLines() ?: emptyList()

    @Test fun aNodeSignsInWithTheServersKeyAndKeepsItsName() {
        val (code, out) = login(key, name)
        assertEquals(out, 0, code)
        assertEquals("TSSTATE=Running\nTSID=nTEST123\n", out)
        // The login: the key from a file of the node's own, the name, never the key itself.
        val up = calls().single { " up " in " $it " }
        assertTrue(up, up.contains("--hostname=$name"))
        assertTrue(up, up.contains("--auth-key=file:" + tsd.absolutePath.replace('\\', '/') + "/g1/authkey"))
        assertTrue(up, up.contains("--socket=") && up.contains("/g1/tailscaled.sock up --json --reset"))
        assertFalse(calls().joinToString("\n"), calls().any { it.contains(key) })
        assertEquals(key, File(tsd, "bin/key.seen").readText().trim())
        // Gone: the app's file and the node's copy.
        assertFalse(File(tmp, "app/tskey-1").exists())
        assertFalse(File(tsd, "g1/authkey").exists())
        // The name stays for the node's later logins (also the interactive one), and who it is now.
        assertEquals(name, File(tsd, "g1/name").readText().trim())
        assertEquals("nTEST123 100.101.1.7 $name", File(tsd, "g1/self").readText().trim())
        assertFalse(File(tmp, "st/engine.log").readText().contains(key))
        assertTrue(File(tmp, "st/engine.log").readText().contains("g1: signed in with the auth key (Running)"))
        val s = script.substringAfter("\nts_session() {").substringBefore("\n}\n")
        assertTrue(s.contains("ss_host=\$(cat \$TSD/\$1/name 2>/dev/null)"))

        // Signed in already: the state at once, the key not used.
        File(tsd, "bin/calls").delete()
        val again = login(key.replace("good", "gold"), null)
        assertEquals("TSSTATE=Running\nTSID=nTEST123\n", again.second)
        assertFalse(calls().any { " up " in " $it " })
        assertFalse(File(tmp, "app/tskey-1").exists())
        assertEquals(name, File(tsd, "g1/name").readText().trim())
    }

    @Test fun aRefusedKeyIsReportedWithoutIt() {
        val bad = "tskey-auth-kQ7a1b2c3CNTRL-badbad7v6u5"
        val (code, out) = login(bad, name)
        assertEquals(out, 1, code)
        assertTrue(out, out.startsWith("TSFAIL=failed Tailscale refused the login: backend error: invalid key: tskey-..."))
        assertFalse(out.contains(bad))
        assertFalse(File(tmp, "st/engine.log").readText().contains(bad))
        assertFalse(File(tsd, "g1/authkey").exists())
        assertFalse(File(tmp, "app/tskey-1").exists())
        // What the app makes of it.
        TsKeyLogin.parse(code, out, bad).let {
            assertFalse(it.ok); assertEquals("failed", it.code); assertFalse(it.message!!.contains(bad))
        }
        // Not a key at all: refused before anything runs.
        File(tsd, "bin/calls").delete()
        assertEquals("TSFAIL=invalid that is not a Tailscale auth key (tskey-...)\n", login("hunter2", name).second)
        assertTrue(calls().isEmpty())
        assertEquals("TSFAIL=invalid bad host name\n", login(key, "segap_home").second)
    }

    @Test fun theStatusSaysWhoEachNodeIs() {
        File(tmp, "st/cfg").mkdirs()
        File(tmp, "st/cfg/ts.conf").writeText("g1 100.64.0.9 1 segap-home\ng2 - 1 segap-guest\n")
        File(tmp, "st/state").writeText("running\n")
        File(tsd, "g1").mkdirs()
        File(tsd, "g1/bstate").writeText("Running\n")
        File(tsd, "g1/exiton").writeText("1\n")
        File(tsd, "g1/self").writeText("nTEST123 100.101.1.7 $name\n")
        File(tsd, "g2").mkdirs()
        File(tsd, "g2/bstate").writeText("NeedsLogin\n")
        File(tsd, "g2/up.json").writeText("{\n  \"BackendState\": \"NeedsLogin\",\n  \"AuthURL\": \"https://login.tailscale.com/a/abc123\"\n}\n")
        val block = script.substringAfter("  # Per group with an instance (ts.conf):\n").substringBefore("\n  # The access policy the firewall runs")
        val (code, out) = sh("sh \"\$COPY\" __test '" + "s_state=running\n" + block.replace("'", "'\\''") + "'")
        assertEquals(out, 0, code)
        assertEquals(
            "TSNODE g1 Running nTEST123 100.101.1.7 $name 1\nTSNODE g2 NeedsLogin - - - -\nTSNODEURL g2 https://login.tailscale.com/a/abc123\n",
            out,
        )
        val s = EngineStatus.parse("STATE=running\n$out")
        assertEquals("nTEST123", s.tsNode("g1")!!.nodeId)
        assertEquals("https://login.tailscale.com/a/abc123", s.tsNode("g2")!!.authUrl)
        // ...and from the node's last status, as the watchdog keeps it.
        File(tsd, "g3").mkdirs()
        sh("sh \"\$COPY\" __test 'mkdir -p \$TSD/g3; \$TSD/bin/tailscale status --json > \$TSD/g3/status.json; ts_self g3'").let {
            assertEquals("nTEST123 100.101.1.7 $name\n", it.second)
        }
    }
}
