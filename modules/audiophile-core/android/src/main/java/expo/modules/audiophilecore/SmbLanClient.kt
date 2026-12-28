package expo.modules.audiophilecore

import com.hierynomus.msdtyp.AccessMask
import com.hierynomus.msfscc.FileAttributes
import com.hierynomus.mssmb2.SMB2CreateDisposition
import com.hierynomus.mssmb2.SMB2ShareAccess
import com.hierynomus.smbj.SMBClient
import com.hierynomus.smbj.auth.AuthenticationContext
import com.hierynomus.smbj.share.DiskShare
import com.hierynomus.smbj.share.File
import java.io.BufferedReader
import java.io.InputStreamReader
import java.net.InetAddress
import java.net.ServerSocket
import java.net.Socket
import java.util.Locale
import java.util.UUID
import java.util.concurrent.Executors

/**
 * SMB2/3 LAN browser and authenticated `127.0.0.1` HTTP Range loopback proxy powered by SMBJ.
 * Streams raw bytes directly from SMB shares into Rust's `HttpMediaSource` with full seek support
 * and zero native C/libsmbclient cross-compilation issues.
 */
object SmbLanClient {
  private val AUDIO_EXTS = listOf(
    ".flac", ".wav", ".wave", ".dsf", ".dff", ".alac", ".mp3", ".aac", ".m4a",
    ".ogg", ".opus", ".ape", ".wv", ".cue", ".iso",
  )

  private var serverSocket: ServerSocket? = null
  private val executor = Executors.newCachedThreadPool()

  @Volatile
  private var activeToken: String = ""

  @Volatile
  private var activeConfig: SmbStreamTarget? = null

  private data class SmbStreamTarget(
    val host: String,
    val port: Int,
    val share: String,
    val filePath: String,
    val username: String,
    val password: String,
    val domain: String,
  )

  private fun authFor(username: String, password: String, domain: String): AuthenticationContext {
    return if (username.isBlank()) {
      AuthenticationContext.anonymous()
    } else {
      AuthenticationContext(username, password.toCharArray(), domain)
    }
  }

  private fun isMediaFile(name: String): Boolean {
    val lower = name.lowercase(Locale.ROOT)
    return AUDIO_EXTS.any { lower.endsWith(it) }
  }

  fun list(
    host: String,
    port: Int,
    shareName: String,
    path: String,
    username: String,
    password: String,
    domain: String,
  ): List<Map<String, Any?>> {
    val safePort = if (port > 0) port else 445
    val normPath = path.trim().trim('/', '\\').replace('/', '\\')
    val client = SMBClient()
    return client.use { c ->
      c.connect(host, safePort).use { conn ->
        val session = conn.authenticate(authFor(username, password, domain))
        session.use { s ->
          val share = s.connectShare(shareName) as DiskShare
          share.use { disk ->
            val items = disk.list(normPath)
            val result = mutableListOf<Map<String, Any?>>()
            for (info in items) {
              val name = info.fileName ?: continue
              if (name == "." || name == "..") continue
              val isDir = (info.fileAttributes and FileAttributes.FILE_ATTRIBUTE_DIRECTORY.value) != 0L
              if (!isDir && !isMediaFile(name)) continue
              val rel = if (normPath.isEmpty()) name else "$normPath\\$name"
              result.add(
                mapOf(
                  "name" to name,
                  "path" to rel.replace('\\', '/'),
                  "isDir" to isDir,
                  "sizeBytes" to info.endOfFile,
                ),
              )
            }
            result.sortWith(
              compareByDescending<Map<String, Any?>> { it["isDir"] == true }
                .thenBy { (it["name"] as? String ?: "").lowercase(Locale.ROOT) },
            )
            result
          }
        }
      }
    }
  }

  /**
   * Starts (or reuses) a loopback HTTP Range server on `127.0.0.1` and returns
   * `url` + `headers` (`X-Smb-Token`) for Rust's `HttpMediaSource`.
   */
  @Synchronized
  fun prepareStream(
    host: String,
    port: Int,
    shareName: String,
    filePath: String,
    username: String,
    password: String,
    domain: String,
  ): Map<String, Any> {
    val safePort = if (port > 0) port else 445
    val token = UUID.randomUUID().toString()
    activeToken = token
    activeConfig = SmbStreamTarget(
      host = host,
      port = safePort,
      share = shareName,
      filePath = filePath.trim().trimStart('/', '\\').replace('/', '\\'),
      username = username,
      password = password,
      domain = domain,
    )

    if (serverSocket == null || serverSocket?.isClosed == true) {
      val ss = ServerSocket(0, 8, InetAddress.getByName("127.0.0.1"))
      serverSocket = ss
      executor.execute { acceptLoop(ss) }
    }
    val localPort = serverSocket!!.localPort
    val ext = filePath.substringAfterLast('.', "bin").lowercase(Locale.ROOT)
    return mapOf(
      "url" to "http://127.0.0.1:$localPort/stream.$ext",
      "headers" to mapOf("X-Smb-Token" to token),
    )
  }

  @Synchronized
  fun shutdown() {
    activeConfig = null
    activeToken = ""
    try {
      serverSocket?.close()
    } catch (_: Throwable) {
      // ignore
    }
    serverSocket = null
  }

  private fun acceptLoop(ss: ServerSocket) {
    while (!ss.isClosed) {
      val sock = try {
        ss.accept()
      } catch (_: Throwable) {
        break
      }
      executor.execute { handleClient(sock) }
    }
  }

  private fun handleClient(sock: Socket) {
    sock.use { client ->
      try {
        val reader = BufferedReader(InputStreamReader(client.getInputStream()))
        val requestLine = reader.readLine() ?: return
        val headers = mutableMapOf<String, String>()
        while (true) {
          val line = reader.readLine() ?: break
          if (line.isEmpty()) break
          val idx = line.indexOf(':')
          if (idx > 0) {
            headers[line.substring(0, idx).trim().lowercase(Locale.ROOT)] =
              line.substring(idx + 1).trim()
          }
        }

        val out = client.getOutputStream()
        val cfg = activeConfig
        val reqToken = headers["x-smb-token"] ?: ""
        if (cfg == null || reqToken != activeToken) {
          out.write("HTTP/1.1 403 Forbidden\r\nContent-Length: 0\r\nConnection: close\r\n\r\n".toByteArray())
          out.flush()
          return
        }

        var startByte = 0L
        var hasRange = false
        val rangeHdr = headers["range"]
        if (rangeHdr != null && rangeHdr.startsWith("bytes=")) {
          val spec = rangeHdr.removePrefix("bytes=").substringBefore(',').trim()
          val startStr = spec.substringBefore('-')
          startByte = startStr.toLongOrNull() ?: 0L
          hasRange = true
        }

        val isHead = requestLine.startsWith("HEAD ")
        val smb = SMBClient()
        smb.use { c ->
          c.connect(cfg.host, cfg.port).use { conn ->
            conn.authenticate(authFor(cfg.username, cfg.password, cfg.domain)).use { session ->
              val share = session.connectShare(cfg.share) as DiskShare
              share.use { disk ->
                val smbFile: File = disk.openFile(
                  cfg.filePath,
                  setOf(AccessMask.GENERIC_READ),
                  null,
                  SMB2ShareAccess.ALL,
                  SMB2CreateDisposition.FILE_OPEN,
                  null,
                )
                smbFile.use { file ->
                  val totalLen = file.fileInformation.standardInformation.endOfFile
                  val safeStart = startByte.coerceIn(0L, totalLen)
                  val contentLen = (totalLen - safeStart).coerceAtLeast(0L)
                  val respHeader = if (hasRange) {
                    val lastByte = (totalLen - 1L).coerceAtLeast(safeStart)
                    "HTTP/1.1 206 Partial Content\r\n" +
                      "Accept-Ranges: bytes\r\n" +
                      "Content-Range: bytes $safeStart-$lastByte/$totalLen\r\n" +
                      "Content-Length: $contentLen\r\n" +
                      "Connection: close\r\n\r\n"
                  } else {
                    "HTTP/1.1 200 OK\r\n" +
                      "Accept-Ranges: bytes\r\n" +
                      "Content-Length: $contentLen\r\n" +
                      "Connection: close\r\n\r\n"
                  }
                  out.write(respHeader.toByteArray())
                  out.flush()
                  if (isHead) return

                  val buf = ByteArray(64 * 1024)
                  var offset = safeStart
                  while (offset < totalLen) {
                    val toRead = minOf(buf.size.toLong(), totalLen - offset).toInt()
                    val got = file.read(buf, offset, 0, toRead)
                    if (got <= 0) break
                    out.write(buf, 0, got)
                    offset += got
                  }
                  out.flush()
                }
              }
            }
          }
        }
      } catch (_: Throwable) {
        // Client closed or SMB read interrupted during seek/stop.
      }
    }
  }
}
