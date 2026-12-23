package com.oshri.multihotspot.mgmt

import com.oshri.multihotspot.mgmt.MgmtProtocol.Codes
import org.json.JSONObject
import java.io.File
import java.io.FileOutputStream
import java.io.IOException
import java.security.MessageDigest
import java.util.Base64

/**
 * Firmware images from the server (PROTOCOL.md "Firmware images from the server", cap `node.blob`): the server hands an
 * image over in pieces (`node.blob.put`, in order), then has the app upload it to a unit (`node.http` with `bodyBlob`,
 * HaLowRouter 1.10's signed POST /api/ota). At most [MAX_BLOBS] images of [MAX_SIZE] bytes, in the app's cache ([dir]),
 * dropped [IDLE_MS] after their last piece or use ([sweep]) and when the app starts ([reset]). [clock]: milliseconds
 * that only go forward.
 */
class BlobStore(private val dir: () -> File?, private val clock: () -> Long) {

    /** `node.blob.put`'s args. */
    class Put(val id: String, val size: Long, val sha256: String, val offset: Long, val data: ByteArray)

    private class Blob(val id: String, val size: Long, val sha256: String, val file: File) {
        var received = 0L
        var digest: MessageDigest? = MessageDigest.getInstance("SHA-256")
        val complete get() = digest == null
        var last = 0L
        var users = 0
    }

    /** A complete image being uploaded: [release] once the call is over. */
    class Use(val file: File, val size: Long, val release: () -> Unit)

    private val blobs = LinkedHashMap<String, Blob>()

    val count: Int @Synchronized get() = blobs.size

    /** `node.blob.put`: the piece is written at its offset; answers {blobId, received, complete}. Throws [OpError]. */
    @Synchronized
    fun put(p: Put): JSONObject {
        var b = blobs[p.id]
        if (b == null) {
            if (p.offset + p.data.size > p.size) throw invalidAt(0, "blob ${p.id}: the piece goes past its size (${p.size} bytes)")
            if (p.offset != 0L) throw invalidAt(0, "blob ${p.id} starts at offset 0")
            if (blobs.size >= MAX_BLOBS) throw OpError(Codes.BUSY, "This phone holds $MAX_BLOBS firmware images already: drop one first")
            val d = dir() ?: throw OpError(Codes.UNAVAILABLE, "This phone has no room for firmware images")
            val file = File(d, fileName(p.id))
            try {
                d.mkdirs()
                FileOutputStream(file).close()
            } catch (e: IOException) {
                throw OpError(Codes.FAILED, "Can't keep the image: ${e.message ?: e.javaClass.simpleName}")
            }
            b = Blob(p.id, p.size, p.sha256, file)
            blobs[p.id] = b
        }
        b.last = clock()
        if (b.size != p.size || b.sha256 != p.sha256) throw invalidAt(b.received, "blob ${p.id} is held with another size or SHA-256")
        if (b.complete || p.offset != b.received) throw invalidAt(b.received, "blob ${p.id}: the next piece starts at offset ${b.received}")
        if (p.offset + p.data.size > b.size) throw invalidAt(b.received, "blob ${p.id}: the piece goes past its size (${b.size} bytes)")
        try {
            FileOutputStream(b.file, true).use { it.write(p.data) }
        } catch (e: IOException) {
            dropLocked(p.id)
            throw OpError(Codes.FAILED, "Can't keep the image (dropped): ${e.message ?: e.javaClass.simpleName}")
        }
        b.digest!!.update(p.data)
        b.received += p.data.size
        if (b.received == b.size) {
            val got = b.digest!!.digest().joinToString("") { "%02x".format(it) }
            if (got != b.sha256) {
                dropLocked(p.id)
                throw OpError(Codes.INVALID, "blob ${p.id}: the image's SHA-256 doesn't match (dropped)")
            }
            b.digest = null
        }
        return JSONObject().put("blobId", p.id).put("received", b.received).put("complete", b.complete)
    }

    /** `node.blob.drop`. */
    @Synchronized
    fun drop(id: String): Boolean = dropLocked(id)

    private fun dropLocked(id: String): Boolean {
        val b = blobs.remove(id) ?: return false
        b.file.delete()
        return true
    }

    /** A complete image for an upload (else `invalid`); it isn't dropped while in use. */
    @Synchronized
    fun open(id: String): Use {
        val b = blobs[id] ?: throw OpError(Codes.INVALID, "bodyBlob: no blob ${id.take(64)} on this phone")
        if (!b.complete) throw OpError(Codes.INVALID, "bodyBlob: blob $id isn't complete (${b.received} of ${b.size} bytes)")
        b.users++
        b.last = clock()
        return Use(b.file, b.size) {
            synchronized(this) {
                b.users--
                b.last = clock()
            }
        }
    }

    /** Drops the images nothing used for [IDLE_MS]. */
    @Synchronized
    fun sweep() {
        val now = clock()
        blobs.values.filter { it.users == 0 && now - it.last >= IDLE_MS }.map { it.id }.forEach { dropLocked(it) }
    }

    /** Forgets every image and empties the folder (the app starts). */
    @Synchronized
    fun reset() {
        blobs.clear()
        dir()?.listFiles()?.forEach { it.delete() }
    }

    private fun invalidAt(received: Long, msg: String) = OpError(Codes.INVALID, msg, JSONObject().put("received", received))

    companion object {
        const val MAX_BLOBS = 2
        const val MAX_SIZE = 8L * 1024 * 1024
        const val MAX_PIECE = 196_608
        const val IDLE_MS = 15 * 60_000L
        private val SHA256 = Regex("^[0-9a-f]{64}$")

        /** The image's file: its id in hex, one file per id (ids may hold "." and ":"). */
        fun fileName(id: String) = "blob-" + id.toByteArray(Charsets.UTF_8).joinToString("") { "%02x".format(it) }

        /** Reads `node.blob.put`'s args (throws `invalid`). */
        fun parse(a: JSONObject): Put {
            val id = (a.opt("blobId") as? String)?.takeIf { NodeHttp.ID.matches(it) } ?: throw invalid("blobId must be 1-64 letters, digits or . _ : -")
            val size = whole(a, "size", 1, MAX_SIZE)
            val sha = (a.opt("sha256") as? String)?.takeIf { SHA256.matches(it) } ?: throw invalid("sha256 must be 64 lowercase hex digits")
            val offset = whole(a, "offset", 0, MAX_SIZE)
            val text = a.opt("data") as? String ?: throw invalid("data must be base64")
            if (text.length / 4 * 3 > MAX_PIECE + 3) throw invalid("data is larger than $MAX_PIECE bytes")
            val data = try {
                Base64.getDecoder().decode(text)
            } catch (e: IllegalArgumentException) {
                throw invalid("data must be base64")
            }
            if (data.isEmpty()) throw invalid("data is empty")
            if (data.size > MAX_PIECE) throw invalid("data is larger than $MAX_PIECE bytes")
            return Put(id, size, sha, offset, data)
        }

        private fun whole(a: JSONObject, key: String, lo: Long, hi: Long): Long {
            val n = (a.opt(key) as? Number)?.toDouble() ?: throw invalid("$key must be a number")
            if (n != Math.floor(n) || n < lo || n > hi) throw invalid("$key must be $lo-$hi")
            return n.toLong()
        }

        private fun invalid(msg: String) = OpError(Codes.INVALID, msg)
    }
}
