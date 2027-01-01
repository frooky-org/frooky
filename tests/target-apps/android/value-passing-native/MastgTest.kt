package org.owasp.mastestapp

import android.app.AppComponentFactory
import android.app.Application
import android.content.ContentProvider
import android.content.ContentValues
import android.content.Context
import android.content.Intent
import android.content.res.AssetManager
import android.database.Cursor
import android.database.sqlite.SQLiteDatabase
import android.net.Uri
import android.opengl.EGL14
import android.opengl.EGLConfig
import android.opengl.EGLContext
import android.opengl.EGLDisplay
import android.opengl.EGLSurface
import android.opengl.GLES20
import android.security.keystore.KeyGenParameterSpec
import android.security.keystore.KeyProperties
import android.util.Log
import java.nio.ByteBuffer
import java.security.KeyPairGenerator
import java.security.KeyStore
import java.security.SecureRandom
import javax.crypto.Cipher
import javax.crypto.Mac
import javax.crypto.spec.IvParameterSpec
import javax.crypto.spec.SecretKeySpec
import javax.net.ssl.KeyManagerFactory
import javax.net.ssl.SSLContext
import javax.net.ssl.SSLEngine
import javax.net.ssl.SSLEngineResult.HandshakeStatus
import javax.net.ssl.TrustManagerFactory
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.yield

// The integration tests wait for these logcat lines of mastgTest(): "mastgTest started" shows that the tap on "Start"
// arrived, "mastgTest finished" that every call of mastgTest() has happened.
const val TEST_LOG_TAG = "frooky-target"

// The stages of the app's startup, in the order Android runs them. Each loads its own library, whose constructor
// and JNI_OnLoad call startup_step() and getenv() (cpp/startupStage.c).

// The app's earliest code: Android creates the factory together with the app's class loader, before it loads the
// Application class.
class StartupComponentFactory : AppComponentFactory() {
    companion object {
        init {
            System.loadLibrary("startupFactory")
        }
    }
}

// Loaded once the class loader and the factory exist. Its static initializer runs before attachBaseContext(),
// the content providers and onCreate().
class StartupApplication : Application() {
    companion object {
        init {
            System.loadLibrary("startupApplication")
        }
    }
}

// Android creates the content providers after the Application and before Application.onCreate().
class StartupProvider : ContentProvider() {
    override fun onCreate(): Boolean {
        System.loadLibrary("startupProvider")
        return true
    }

    override fun query(uri: Uri, projection: Array<String>?, selection: String?, selectionArgs: Array<String>?, sortOrder: String?): Cursor? = null

    override fun getType(uri: Uri): String? = null

    override fun insert(uri: Uri, values: ContentValues?): Uri? = null

    override fun delete(uri: Uri, selection: String?, selectionArgs: Array<String>?): Int = 0

    override fun update(uri: Uri, values: ContentValues?, selection: String?, selectionArgs: Array<String>?): Int = 0
}

// The benchmarks (frooky/agent/scripts/benchmarks/) hook receive() with more and more features. cpp/benchmark.c has the same for
// native hooks. Nothing in the app uses this class.
object Benchmark {
    init {
        System.loadLibrary("benchmark")
    }

    // Works for 1 us, as receive_request() in benchmark.c.
    @JvmStatic
    fun receive(number: Int, intent: Intent, buffer: ByteArray): Int {
        val end = System.nanoTime() + 1000
        while (System.nanoTime() < end) {
        }
        return number
    }

    @JvmStatic
    fun callReceive(number: Int, intent: Intent, buffer: ByteArray, count: Int): Int {
        var sum = 0
        repeat(count) { sum += receive(number, intent, buffer) }
        return sum
    }

    // For the stability tests: suspends, and gets its result in any thread of the dispatcher.
    @JvmStatic
    suspend fun receiveLater(number: Int): Int {
        yield()
        return number
    }

    @JvmStatic
    fun callReceiveLater(number: Int, count: Int): Int =
        runBlocking(Dispatchers.Default) {
            var sum = 0
            repeat(count) { sum += receiveLater(number) }
            sum
        }
}

class MastgTest(private val context: Context) {

    companion object {
        private val openGl by lazy { OpenGl() }

        init {
            // before loadTime, which calls it while it loads
            System.loadLibrary("loadStage")
            System.loadLibrary("receiveFundamentalValue")
            System.loadLibrary("receiveFundamentalReference")
            System.loadLibrary("receiveString")
            System.loadLibrary("receiveStruct")
            System.loadLibrary("receiveJava")
            System.loadLibrary("throwError")
            System.loadLibrary("platformApis")
            System.loadLibrary("loadTime")
        }
    }

    external fun receiveFundamentalValueJNI(): String
    external fun receiveFundamentalReferenceJNI(): String
    external fun receiveStringsJNI(): String
    external fun receiveStructsJNI(): String
    external fun loginJNI(user: String, password: ByteArray): Boolean
    external fun sessionTokenJNI(): String
    external fun catchErrorsJNI(): Int
    external fun callPlatformApisJNI(directory: String)
    external fun openAssetJNI(assets: AssetManager): Boolean

    // Android passes the argument to sqlite3_bind_text16() as UTF-16.
    private fun queryDatabase(): String =
        SQLiteDatabase.create(null).use { database ->
            database.rawQuery("SELECT ?", arrayOf("Hello SQLite")).use { cursor ->
                cursor.moveToFirst()
                cursor.getString(0)
            }
        }

    // Android's Java crypto calls libcrypto.so.
    private fun encrypt(): Int {
        val key = ByteArray(16)
        SecureRandom().nextBytes(key)
        val cipher = Cipher.getInstance("AES/CBC/PKCS5Padding")
        cipher.init(Cipher.ENCRYPT_MODE, SecretKeySpec(key, "AES"), IvParameterSpec(ByteArray(16)))
        return cipher.doFinal("Hello frooky".toByteArray()).size
    }

    // The MAC of a message, which starts with its version and its type.
    private fun signMessage(): Int {
        val mac = Mac.getInstance("HmacSHA256")
        mac.init(SecretKeySpec("s3cr3t".toByteArray(), "HmacSHA256"))
        return mac.doFinal(byteArrayOf(1, 2) + "user=admin".toByteArray()).size
    }

    // Java and native code open the assets with the same object.
    private fun openAssets(): Boolean {
        context.assets.list("")
        return openAssetJNI(context.assets)
    }

    // A TLS connection in memory between two engines of libssl.so, with a self-signed certificate that the client trusts.
    private fun sendOverTls(): String {
        val spec = KeyGenParameterSpec.Builder("tls", KeyProperties.PURPOSE_SIGN).setDigests(KeyProperties.DIGEST_NONE, KeyProperties.DIGEST_SHA256).build()
        KeyPairGenerator.getInstance(KeyProperties.KEY_ALGORITHM_EC, "AndroidKeyStore").apply { initialize(spec) }.generateKeyPair()
        val keyStore = KeyStore.getInstance("AndroidKeyStore").apply { load(null) }
        val trusted = KeyStore.getInstance(KeyStore.getDefaultType()).apply {
            load(null)
            setCertificateEntry("tls", keyStore.getCertificate("tls"))
        }
        val keyManagers = KeyManagerFactory.getInstance(KeyManagerFactory.getDefaultAlgorithm()).apply { init(keyStore, null) }.keyManagers
        val trustManagers = TrustManagerFactory.getInstance(TrustManagerFactory.getDefaultAlgorithm()).apply { init(trusted) }.trustManagers
        val sslContext = SSLContext.getInstance("TLS").apply { init(keyManagers, trustManagers, null) }
        val client = sslContext.createSSLEngine("mas.owasp.org", 443).apply { useClientMode = true }
        val server = sslContext.createSSLEngine().apply { useClientMode = false }
        val engines = listOf(client, server)
        fun runTasks() = engines.forEach { engine -> generateSequence { engine.delegatedTask }.forEach { it.run() } }
        val size = client.session.packetBufferSize
        val packets = engines.associateWith { ByteBuffer.allocate(size) }
        val received = ByteBuffer.allocate(size)
        fun send(from: SSLEngine, to: SSLEngine, data: ByteBuffer) {
            val packet = packets.getValue(from)
            packet.clear()
            from.wrap(data, packet)
            packet.flip()
            while (packet.hasRemaining() && to.unwrap(packet, received).bytesConsumed() > 0) runTasks()
        }
        for (round in 0 until 20) {
            send(client, server, ByteBuffer.allocate(0))
            send(server, client, ByteBuffer.allocate(0))
            if (engines.all { it.handshakeStatus == HandshakeStatus.NOT_HANDSHAKING || it.handshakeStatus == HandshakeStatus.FINISHED }) break
        }
        received.clear()
        send(client, server, ByteBuffer.wrap("GET /?token=abc123 HTTP/1.1".toByteArray()))
        return "${client.session.cipherSuite} ${String(received.array(), 0, received.position())}"
    }

    // OpenGL needs a context. It's kept, as an emulator can crash if each call of a long test creates another one. The display isn't
    // terminated, as Android draws the app with it too.
    private class OpenGl {
        val display: EGLDisplay = EGL14.eglGetDisplay(EGL14.EGL_DEFAULT_DISPLAY)
        val context: EGLContext
        val surface: EGLSurface

        init {
            EGL14.eglInitialize(display, IntArray(1), 0, IntArray(1), 0)
            val configs = arrayOfNulls<EGLConfig>(1)
            val wanted = intArrayOf(EGL14.EGL_RENDERABLE_TYPE, EGL14.EGL_OPENGL_ES2_BIT, EGL14.EGL_SURFACE_TYPE, EGL14.EGL_PBUFFER_BIT, EGL14.EGL_NONE)
            EGL14.eglChooseConfig(display, wanted, 0, configs, 0, 1, IntArray(1), 0)
            context = EGL14.eglCreateContext(display, configs[0], EGL14.EGL_NO_CONTEXT, intArrayOf(EGL14.EGL_CONTEXT_CLIENT_VERSION, 2, EGL14.EGL_NONE), 0)
            surface = EGL14.eglCreatePbufferSurface(display, configs[0], intArrayOf(EGL14.EGL_WIDTH, 1, EGL14.EGL_HEIGHT, 1, EGL14.EGL_NONE), 0)
        }
    }

    // Only one thread at a time can use the context.
    private fun useOpenGl(): String? = synchronized(openGl) {
        EGL14.eglMakeCurrent(openGl.display, openGl.surface, openGl.surface, openGl.context)
        val renderer = GLES20.glGetString(GLES20.GL_RENDERER)
        GLES20.glClearColor(0.5f, 0.25f, 0f, 1f)
        EGL14.eglMakeCurrent(openGl.display, EGL14.EGL_NO_SURFACE, EGL14.EGL_NO_SURFACE, EGL14.EGL_NO_CONTEXT)
        renderer
    }

    fun mastgTest(): String {
        Log.i(TEST_LOG_TAG, "mastgTest started")
        val r = DemoResults("basic-native")
        r.add(Status.PASS, "${receiveFundamentalValueJNI()}")
        r.add(Status.PASS, "${receiveFundamentalReferenceJNI()}")
        r.add(Status.PASS, "${receiveStringsJNI()}")
        r.add(Status.PASS, "${receiveStructsJNI()}")
        r.add(Status.PASS, "${loginJNI("admin", "s3cr3t".toByteArray())} ${sessionTokenJNI()}")
        r.add(Status.PASS, "${catchErrorsJNI()}")
        r.add(Status.PASS, queryDatabase())
        callPlatformApisJNI(context.filesDir.path)
        r.add(Status.PASS, "${encrypt()} ${sendOverTls()} ${useOpenGl()}")
        r.add(Status.PASS, "${signMessage()} ${openAssets()}")

        Log.i(TEST_LOG_TAG, "mastgTest finished")
        return r.toJson()
    }
}
