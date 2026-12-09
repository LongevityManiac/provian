package expo.modules.provianmailbox

import android.content.Context
import android.security.keystore.KeyGenParameterSpec
import android.security.keystore.KeyProperties
import android.system.Os
import android.system.OsConstants
import android.util.Log
import org.json.JSONArray
import org.json.JSONObject
import java.io.File
import java.io.FileOutputStream
import java.net.HttpURLConnection
import java.net.URI
import java.net.URLEncoder
import java.security.KeyStore
import java.security.MessageDigest
import java.util.zip.GZIPInputStream
import javax.crypto.Cipher
import javax.crypto.KeyGenerator
import javax.crypto.SecretKey
import javax.crypto.spec.GCMParameterSpec

/** Runs in a native job. The mailbox grant cannot authorize any wallet or cloud operation. */
internal class MailboxReceiver(private val context: Context) {
  data class Outcome(var complete: Boolean = false, var downloaded: Int = 0, var acknowledged: Int = 0)
  private data class Grant(val credential: String, val scope: String, val relay: String, val renewAt: Long, val backupVersion: Int)
  private class RejectedCredential : Exception()
  private val root = File(context.noBackupFilesDir, "mailbox-receipts")
  private val grantFile = File(root, "credential")
  companion object {
    private const val ALIAS = "provian.mailbox.receipt"
    private const val MAX_BYTES = 6 * 1024 * 1024
    private val fileName = Regex("[a-f0-9]{64}\\.json")
    private val keystoreLock = Any()
  }

  private fun key(create: Boolean): SecretKey? = synchronized(keystoreLock) {
    val store = KeyStore.getInstance("AndroidKeyStore").apply { load(null) }
    val current = store.getKey(ALIAS, null) as? SecretKey
    if (current != null || !create) return@synchronized current
    KeyGenerator.getInstance(KeyProperties.KEY_ALGORITHM_AES, "AndroidKeyStore").apply {
      init(KeyGenParameterSpec.Builder(ALIAS, KeyProperties.PURPOSE_ENCRYPT or KeyProperties.PURPOSE_DECRYPT)
        .setBlockModes(KeyProperties.BLOCK_MODE_GCM)
        .setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE)
        .build())
    }.generateKey()
  }

  private fun persist(file: File, data: ByteArray) {
    val parent = requireNotNull(file.parentFile)
    val temp = File.createTempFile("receipt-", ".tmp", parent)
    try {
      FileOutputStream(temp).use { stream -> stream.write(data); stream.fd.sync() }
      Os.rename(temp.path, file.path)
      syncDirectory(parent)
    } finally {
      temp.delete()
    }
  }

  private fun syncDirectory(directory: File) {
    val dir = Os.open(directory.path, OsConstants.O_RDONLY, 0)
    try { Os.fsync(dir) } finally { Os.close(dir) }
  }

  fun writeMeterFile(path: String, text: String) {
    require(path.matches(Regex("""^(dirty\.json|mailbox-acks\.json|received/(?!\.{1,2}/)[A-Za-z0-9_.-]{1,200}/[0-9]{6,}\.json)$""")))
    val file = File(context.filesDir, "pe_meter/$path")
    val parent = requireNotNull(file.parentFile)
    check(parent.isDirectory || parent.mkdirs())
    persist(file, text.toByteArray())
    var directory = parent
    while (directory != context.filesDir) {
      directory = requireNotNull(directory.parentFile)
      syncDirectory(directory)
    }
  }

  private fun store(grant: Grant) {
    check(root.exists() || root.mkdirs())
    val plain = JSONObject().put("credential", grant.credential).put("scope", grant.scope)
      .put("relay", grant.relay).put("renewAt", grant.renewAt).put("backupVersion", grant.backupVersion).toString().toByteArray()
    val cipher = Cipher.getInstance("AES/GCM/NoPadding")
    cipher.init(Cipher.ENCRYPT_MODE, key(true))
    check(cipher.iv.size == 12)
    persist(grantFile, cipher.iv + cipher.doFinal(plain))
  }

  private fun load(): Grant? = runCatching {
    val ciphertext = grantFile.readBytes()
    val cipher = Cipher.getInstance("AES/GCM/NoPadding")
    cipher.init(Cipher.DECRYPT_MODE, key(false), GCMParameterSpec(128, ciphertext, 0, 12))
    val json = JSONObject(cipher.doFinal(ciphertext, 12, ciphertext.size - 12).toString(Charsets.UTF_8))
    Grant(json.getString("credential"), json.getString("scope"), json.getString("relay"), json.getLong("renewAt"), json.optInt("backupVersion"))
  }.getOrNull()

  fun needsCredential(): Boolean {
    val grant = load() ?: return true
    return grant.backupVersion != 1 || grant.renewAt <= System.currentTimeMillis()
  }

  fun install(credential: String, scope: String, relay: String, renewAt: Long) {
    val base = URI(relay)
    require(credential.startsWith("mb1.") && credential.length <= 385 && scope.matches(Regex("[0-9a-f]{64}")))
    require(base.scheme == "https" && base.host != null && base.userInfo == null && base.query == null
      && base.fragment == null && (base.path.isEmpty() || base.path == "/"))
    store(Grant(credential, scope, relay.trimEnd('/'), renewAt, backupVersion = 1))
  }

  fun clearCredential() = synchronized(keystoreLock) {
    grantFile.delete()
    KeyStore.getInstance("AndroidKeyStore").apply { load(null); deleteEntry(ALIAS) }
  }

  private fun spool(grant: Grant): File = File(root, grant.scope).apply { check(exists() || mkdirs()) }

  fun staged(after: String): Map<String, String>? {
    val grant = load() ?: return null
    val dir = spool(grant)
    val name = dir.list()?.asSequence()?.filter { it > after && fileName.matches(it) }?.minOrNull() ?: return null
    return mapOf("name" to name, "text" to File(dir, name).readText())
  }

  fun remove(name: String) {
    require(fileName.matches(name))
    val grant = load() ?: return
    File(spool(grant), name).delete()
  }

  private fun request(
    grant: Grant, cursor: String? = null, first: Boolean = false, ack: List<String>? = null,
  ): ByteArray {
    val path = "/v1/meter/mobile/mailbox/receipt"
    val suffix = when {
      ack != null -> "/ack"
      else -> "?format=device-v1" + (if (first) "&first=1" else "") +
        (if (cursor == null) "" else "&after=" + URLEncoder.encode(cursor, "UTF-8"))
    }
    val connection = URI(grant.relay + path + suffix).toURL().openConnection() as HttpURLConnection
    try {
      connection.instanceFollowRedirects = false
      connection.connectTimeout = 8_000
      connection.readTimeout = 12_000
      connection.setRequestProperty("Authorization", "Bearer " + grant.credential)
      connection.setRequestProperty("Accept", "application/json")
      connection.setRequestProperty("Accept-Encoding", "gzip")
      if (ack != null) {
        connection.requestMethod = "POST"
        connection.doOutput = true
        connection.setRequestProperty("Content-Type", "application/json")
        val body = JSONObject().put("ids", JSONArray(ack))
        connection.outputStream.use { it.write(body.toString().toByteArray()) }
      }
      if (connection.responseCode == 401) throw RejectedCredential()
      check(connection.responseCode == 200)
      val input = connection.inputStream
      return (if (connection.contentEncoding == "gzip") GZIPInputStream(input) else input).use {
        val out = java.io.ByteArrayOutputStream()
        val bytes = ByteArray(32 * 1024)
        while (true) {
          val size = it.read(bytes)
          if (size < 0) break
          check(out.size() + size <= MAX_BYTES)
          out.write(bytes, 0, size)
        }
        out.toByteArray()
      }
    } finally {
      connection.disconnect()
    }
  }

  private fun digest(bytes: ByteArray): String =
    MessageDigest.getInstance("SHA-256").digest(bytes).joinToString("") { "%02x".format(it) }

  fun receive(): Outcome {
    val outcome = Outcome()
    val grant = load() ?: return outcome
    try {
      val dir = spool(grant)
      val checkpoint = File(dir, "cursor")
      var after = if (checkpoint.exists()) checkpoint.readText().ifEmpty { null } else null
      for (page in 0 until 128) {
        if (Thread.currentThread().isInterrupted) return outcome
        val data = request(grant, cursor = after, first = page == 0)
        val chunk = JSONObject(data.toString(Charsets.UTF_8))
        val items = chunk.getJSONArray("items")
        val durableReceipt = chunk.optBoolean("durable_receipt")
        val next = if (chunk.isNull("next")) null else chunk.getString("next")
        check(items.length() <= 500 && (next == null || next != after))
        val ids = mutableListOf<String>()
        val durable = mutableListOf<String>()
        for (index in 0 until items.length()) {
          val item = items.getJSONObject(index)
          val id = item.getString("id")
          check(id.isNotEmpty() && item.getString("box").isNotEmpty() && item.getString("pe_id").isNotEmpty())
          ids.add(id)
          if (durableReceipt || item.opt("agent_transit") == true) durable.add(id)
        }
        if (ids.isNotEmpty()) {
          check(ids.size <= 500)
          val hash = digest(ids.joinToString("\n").toByteArray())
          persist(File(dir, "$hash.json"), data)
          outcome.downloaded += ids.size
          if (durable.isNotEmpty()) {
            val answer = JSONObject(request(grant, ack = durable).toString(Charsets.UTF_8))
            outcome.acknowledged += answer.getInt("dropped")
          }
        }
        if (Thread.currentThread().isInterrupted) return outcome
        val resume = if (chunk.isNull("resume")) "" else chunk.getString("resume")
        persist(checkpoint, (next ?: resume).toByteArray())
        after = next
        if (next == null) {
          outcome.complete = true
          if (durableReceipt) {
            // The encrypted chunks from older upload plans already live in the local spool.
            dir.listFiles { file -> file.extension == "backup" }.orEmpty().forEach { it.delete() }
          }
          break
        }
      }
    } catch (_: RejectedCredential) {
      if (load()?.credential == grant.credential) runCatching { store(grant.copy(renewAt = 0)) }
    } catch (_: Exception) {
      // Leave the cursor and protected batches available for a retry.
      outcome.complete = false
    } finally {
      Log.i("ProvianMailbox", "Window finished: downloaded ${outcome.downloaded}, acknowledged ${outcome.acknowledged}, complete ${outcome.complete}")
    }
    return outcome
  }
}
