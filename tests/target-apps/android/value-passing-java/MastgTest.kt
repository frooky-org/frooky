package org.owasp.mastestapp

import android.Manifest
import android.app.KeyguardManager
import android.content.ActivityNotFoundException
import android.content.ClipData
import android.content.ContentValues
import android.content.Context
import android.content.Intent
import android.content.pm.LabeledIntent
import android.content.pm.PackageManager
import android.database.sqlite.SQLiteDatabase
import android.hardware.biometrics.BiometricPrompt
import android.location.Location
import android.net.Uri
import android.os.Bundle
import android.util.Base64
import android.util.Log
import android.os.Parcelable
import android.os.PersistableBundle
import android.provider.Settings
import android.security.keystore.KeyGenParameterSpec
import android.security.keystore.KeyProperties
import java.math.BigDecimal
import java.math.BigInteger
import android.webkit.WebResourceRequest
import android.webkit.WebResourceResponse
import android.webkit.WebView
import android.webkit.WebViewClient
import androidx.biometric.BiometricPrompt as AndroidXBiometricPrompt
import java.io.ByteArrayInputStream
import java.io.File
import java.io.FileInputStream
import java.io.FileOutputStream
import java.net.InetAddress
import java.net.InetSocketAddress
import java.nio.ByteBuffer
import java.security.Key
import java.security.KeyPairGenerator
import java.security.MessageDigest
import java.security.SecureRandom
import java.security.Signature
import java.security.cert.CertificateFactory
import java.security.cert.X509Certificate
import java.security.spec.AlgorithmParameterSpec
import java.security.spec.KeySpec
import java.util.TreeMap
import javax.crypto.Cipher
import javax.crypto.Mac
import javax.crypto.spec.GCMParameterSpec
import javax.crypto.spec.PBEKeySpec
import javax.crypto.spec.SecretKeySpec
import javax.net.ssl.SSLParameters
import javax.net.ssl.X509TrustManager
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.delay
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.withContext

// The integration tests wait for these logcat lines of mastgTest(): "mastgTest started" shows that the tap on "Start"
// arrived, "mastgTest finished" that every call of mastgTest() has happened.
const val TEST_LOG_TAG = "frooky-target"

// A top-level function is a static method of the class MastgTestKt.
fun receiveStatic(arg: String): String = arg

// Constructed in mastgTest(), so its class is only loaded after pressing Start.
class Secret(val value: String)

// Called once on the app's own copy of the class and once on the copy PluginClassLoader defines.
class PluginGreeter {
        fun greet(name: String): String = "Hello $name"
}

// A custom class loader like those of plugin frameworks: it doesn't extend BaseDexClassLoader, and defines its
// own copy of PluginGreeter from the app's dex files with DexFile.loadClass(). Other classes come from the app.
@Suppress("DEPRECATION")
class PluginClassLoader(context: Context) : ClassLoader(context.classLoader) {
        private val dexFile = dalvik.system.DexFile(context.applicationInfo.sourceDir)

        override fun loadClass(name: String, resolve: Boolean): Class<*> {
                if (name != PluginGreeter::class.java.name) return super.loadClass(name, resolve)
                return findLoadedClass(name) ?: dexFile.loadClass(name, this) ?: throw ClassNotFoundException(name)
        }
}

// Implements the unrelated interfaces Map and Iterable, both with a decoder, like OkHttp's Headers. It inherits put()
// from java.util.HashMap, for hooks on inherited methods.
class Headers : LinkedHashMap<String, String>(), Iterable<Map.Entry<String, String>> {
        override fun iterator(): Iterator<Map.Entry<String, String>> = entries.iterator()
}

// An object of the app, with the fields and getters of a Kotlin class.
class UserProfile(val name: String, val age: Int, val isAdmin: Boolean)

// Holds another object of the app, a value without a getter and a getter without a field, for `types` in a hook file.
class Session(val token: String, val user: UserProfile, private val createdAt: Long) {
        fun isExpired(): Boolean = System.currentTimeMillis() - createdAt > 3_600_000
}

// HIGH has a body, which makes it a subclass of Level, and overrides toString().
enum class Level {
        LOW,
        HIGH {
                override fun toString() = "high!"
        }
}

// Stands in for the request a WebView passes to WebViewClient.shouldInterceptRequest().
class ApiRequest(private val url: String) : WebResourceRequest {
        override fun getUrl(): Uri = Uri.parse(url)
        override fun isForMainFrame() = false
        override fun isRedirect() = false
        override fun hasGesture() = false
        override fun getMethod() = "POST"
        override fun getRequestHeaders() = mapOf("Authorization" to "Bearer abc123")
}

// The compiler replaces the class by its String, and adds a hash to the name of a method that takes one.
@JvmInline
value class UserId(val value: String)

// Two classes with the same method, for class wildcards such as `org.owasp.mastestapp.*Backup`.
class CloudBackup {
        fun upload(data: String): String = "cloud:$data"
}

class LocalBackup {
        fun upload(data: String): String = "local:$data"
}

// Stands in for a third-party library that calls into the app, for stack trace filters.
class ThirdPartySdk {
        fun flush(test: MastgTest): String = test.trackEvent("sdk_flush")
}

// Implements X509TrustManager, for hooks on interfaces.
class AppTrustManager : X509TrustManager {
        override fun checkClientTrusted(chain: Array<X509Certificate>, authType: String) {}
        override fun checkServerTrusted(chain: Array<X509Certificate>, authType: String) {}
        override fun getAcceptedIssuers(): Array<X509Certificate> = emptyArray()
}

// Overrides WebViewClient.shouldOverrideUrlLoading, for hooks on base classes.
class AppWebViewClient : WebViewClient() {
        @Suppress("OVERRIDE_DEPRECATION")
        override fun shouldOverrideUrlLoading(view: WebView?, url: String): Boolean = !url.startsWith("https://")
}

class MastgTest(private val context: Context) {
        companion object {
                // compiled to static final fields of MastgTest, for the `constant` decoder
                const val MODE_ENCRYPT = 1
                const val MODE_DECRYPT = 2
        }

        fun initRsaKeyPair(): String {
                val keyPairGenerator =
                        KeyPairGenerator.getInstance(
                                KeyProperties.KEY_ALGORITHM_RSA,
                                "AndroidKeyStore"
                        )

                // Define what the key can be used for and how
                val spec =
                        KeyGenParameterSpec.Builder(
                                        "TestKeyPair",
                                        KeyProperties.PURPOSE_SIGN or KeyProperties.PURPOSE_VERIFY
                                )
                                .setKeySize(2048)
                                .setDigests(
                                        KeyProperties.DIGEST_SHA256,
                                        KeyProperties.DIGEST_SHA512
                                )
                                .setSignaturePaddings(KeyProperties.SIGNATURE_PADDING_RSA_PKCS1)
                                .build()

                keyPairGenerator.initialize(spec)

                return "Initialized RSA Key Pair with Spec: ${spec.toString()}"
        }

        fun buildIntentWithFlags(): String {
                val securityFlags =
                        Intent.FLAG_GRANT_READ_URI_PERMISSION or
                                Intent.FLAG_GRANT_WRITE_URI_PERMISSION or
                                Intent.FLAG_GRANT_PERSISTABLE_URI_PERMISSION or
                                Intent.FLAG_GRANT_PREFIX_URI_PERMISSION or
                                Intent.FLAG_ACTIVITY_NEW_TASK or
                                Intent.FLAG_ACTIVITY_CLEAR_TASK

                Intent(Intent.ACTION_VIEW, Uri.EMPTY).apply {
                        setPackage("org.owasp.mastestapp")
                        setFlags(securityFlags)
                }
                return "Intent with various flags sent. Binary masked integer is: $securityFlags"
        }

        // Single types
        fun receiveString(arg: String): String = arg
        fun receiveBoolean(arg: Boolean): Boolean = arg
        fun receiveByte(arg: Byte): Byte = arg
        fun receiveShort(arg: Short): Short = arg
        fun receiveInt(arg: Int): Int = arg
        fun receiveLong(arg: Long): Long = arg
        fun receiveFloat(arg: Float): Float = arg
        fun receiveDouble(arg: Double): Double = arg
        fun receiveChar(arg: Char): Char = arg

        fun receiveBigInteger(arg: BigInteger): BigInteger = arg
        fun receiveBigDecimal(arg: BigDecimal): BigDecimal = arg
        fun receiveList(arg: List<String>): List<String> = arg
        fun receiveMap(arg: Map<String, String>): Map<String, String> = arg
        fun receiveSet(arg: Set<String>): Set<String> = arg

        enum class Direction {
                NORTH,
                SOUTH,
                EAST,
                WEST
        }
        fun receiveEnum(arg: Direction): Direction = arg

        // Arrays
        fun receiveStringArray(arg: Array<String>): Array<String> = arg
        fun receiveBooleanArray(arg: BooleanArray): BooleanArray = arg
        fun receiveByteArray(arg: ByteArray): ByteArray = arg
        fun receiveShortArray(arg: ShortArray): ShortArray = arg
        fun receiveIntArray(arg: IntArray): IntArray = arg
        fun receiveLongArray(arg: LongArray): LongArray = arg
        fun receiveFloatArray(arg: FloatArray): FloatArray = arg
        fun receiveDoubleArray(arg: DoubleArray): DoubleArray = arg
        fun receiveCharArray(arg: CharArray): CharArray = arg
        fun receiveNestedObjectArray(
                arg: Array<Array<Array<String>>>
        ): Array<Array<Array<String>>> = arg
        fun receiveNestedPrimitivesArray(arg: Array<Array<IntArray>>): Array<Array<IntArray>> = arg
        fun receiveNestedList(arg: List<List<String>>): List<List<String>> = arg

        // Overloads
        fun receiveOverloaded(arg: Int): Int = arg
        fun receiveOverloaded(arg: String): String = arg
        fun receiveOverloaded(first: String, second: Int): String = "$first$second"

        // Output parameter: copies a secret into `out` and returns its length.
        fun fillSecret(out: ByteArray): Int {
                val secret = "s3cr3t".toByteArray()
                secret.copyInto(out)
                return secret.size
        }

        // In/out parameter: XORs every byte with 0x20 in place, e.g. "frooky" becomes "FROOKY".
        fun toggleCase(data: ByteArray): ByteArray {
                for (i in data.indices) data[i] = (data[i].toInt() xor 0x20).toByte()
                return data
        }

        fun receiveMode(mode: Int): Int = mode
        // Sends `length` bytes of `buffer` from `offset`, like OutputStream.write(byte[], int, int).
        fun sendPacket(buffer: ByteArray, offset: Int, length: Int): Int = length
        fun receiveTextBytes(arg: ByteArray): ByteArray = arg
        // Base64 text, e.g. a token or a key, for `decoder: base64`
        fun receiveBase64(arg: String): String = arg
        fun receiveBundle(arg: Bundle): Bundle = arg
        fun receiveContentValues(arg: ContentValues): ContentValues = arg
        fun receiveClipData(arg: ClipData): ClipData = arg
        fun receiveIntent(arg: Intent): Intent = arg
        fun receiveParcelable(arg: Parcelable): Parcelable = arg
        fun receiveAny(arg: Any): Any = arg

        // Accepts and returns null, so that an example can set a value to null.
        fun receiveNullable(arg: String?): String? = arg
        fun receiveHeaders(arg: Headers): Headers = arg
        fun receiveByteBuffer(arg: ByteBuffer): ByteBuffer = arg
        // Changes its argument, which only a StringBuilder allows and not a String.
        fun appendSignature(text: StringBuilder): String = text.append(" (signed)").toString()
        fun receiveMapEntry(arg: Map.Entry<String, String>): Map.Entry<String, String> = arg
        fun receiveCharSequence(arg: CharSequence): CharSequence = arg
        fun receiveLevel(arg: Level): Level = arg
        fun receivePassword(arg: CharArray): CharArray = arg
        fun receiveProfile(arg: UserProfile): UserProfile = arg
        fun receiveSession(arg: Session): Session = arg
        fun receivePersistableBundle(arg: PersistableBundle): PersistableBundle = arg
        fun receiveLocation(arg: Location): Location = arg
        fun receiveWebResourceRequest(arg: WebResourceRequest): WebResourceRequest = arg
        fun receiveKey(arg: Key): Key = arg
        fun receiveParameterSpec(arg: AlgorithmParameterSpec): AlgorithmParameterSpec = arg
        fun receiveKeySpec(arg: KeySpec): KeySpec = arg
        fun receiveCipher(arg: Cipher): Cipher = arg
        fun receiveMac(arg: Mac): Mac = arg
        fun receiveSignature(arg: Signature): Signature = arg
        fun receiveMessageDigest(arg: MessageDigest): MessageDigest = arg
        fun receiveCertificate(arg: X509Certificate): X509Certificate = arg
        fun receiveAppSignature(arg: android.content.pm.Signature): android.content.pm.Signature = arg
        fun receiveCryptoObject(arg: BiometricPrompt.CryptoObject): BiometricPrompt.CryptoObject = arg
        fun receiveAndroidXCryptoObject(arg: AndroidXBiometricPrompt.CryptoObject): AndroidXBiometricPrompt.CryptoObject = arg
        fun receiveUserId(arg: UserId): UserId = arg

        // The three ways in which a suspend function gives its result.
        // Returns it at once, as it never suspends.
        suspend fun loadCachedToken(user: String): String = "cached-$user"
        // Suspends, and is called a second time to go on after delay().
        suspend fun refreshToken(user: String): String {
                delay(10)
                return "refreshed-$user"
        }
        // Suspends too, but as withContext() is its last call, the result goes straight to the caller.
        suspend fun fetchToken(user: String): String = withContext(Dispatchers.IO) { "fetched-$user" }
        // Goes on in a thread of its dispatcher after delay(), whose stack doesn't have the callers of this function.
        suspend fun renewToken(user: String): String =
                withContext(Dispatchers.IO) {
                        delay(10)
                        signToken("renewed-$user")
                }
        // `internal`, so the compiler adds the name of the module to its name.
        internal fun signToken(token: String): String = "$token-signed"
        // A value class of Kotlin that holds an Int.
        fun receiveUnsigned(arg: UInt): UInt = arg

        fun trackEvent(name: String): String = name
        // Throws a NumberFormatException for text that is no number, for hooks on methods that throw.
        fun parsePort(text: String): Int = text.toInt()
        // A check that always finds root, and the code that depends on it, for `set` on a return value.
        fun isRooted(): Boolean = true
        fun openVault(): String = if (isRooted()) "refused" else "opened"
        // A root check as many apps have it, and the code that depends on it, for `set` on the return value of File.exists().
        fun hasSu(paths: List<String>): Boolean = paths.any { File(it).exists() }
        fun openWallet(): String {
                // Stands in for the `su` of a rooted device: an app can't see the one of an emulator.
                val su = File(context.filesDir, "su").apply { createNewFile() }
                return if (hasSu(listOf("/system/bin/su", "/system/xbin/su", su.path))) "refused" else "opened"
        }

        // Passes the objects of a typical encryption, signing and signature check to the receive* methods.
        fun useCryptoTypes(): String {
                val key = SecretKeySpec(ByteArray(16) { it.toByte() }, "AES")
                receiveKey(key)
                val gcmSpec = GCMParameterSpec(128, ByteArray(12) { it.toByte() })
                receiveParameterSpec(gcmSpec)
                receiveKeySpec(PBEKeySpec("s3cr3t".toCharArray(), byteArrayOf(0x0a, 0x0b), 1000, 256))

                val cipher = Cipher.getInstance("AES/GCM/NoPadding")
                cipher.init(Cipher.ENCRYPT_MODE, key, gcmSpec)
                receiveCipher(cipher)
                // not initialized: the provider is chosen on init()
                receiveMac(Mac.getInstance("HmacSHA256"))
                val signature = Signature.getInstance("SHA256withECDSA")
                signature.initSign(KeyPairGenerator.getInstance("EC").apply { initialize(256) }.generateKeyPair().private)
                receiveSignature(signature)
                receiveMessageDigest(MessageDigest.getInstance("SHA-256"))

                val appSignature =
                        context.packageManager
                                .getPackageInfo(context.packageName, PackageManager.GET_SIGNING_CERTIFICATES)
                                .signingInfo!!
                                .apkContentsSigners[0]
                receiveAppSignature(appSignature)
                val certificate =
                        CertificateFactory.getInstance("X.509")
                                .generateCertificate(ByteArrayInputStream(appSignature.toByteArray())) as X509Certificate
                receiveCertificate(certificate)
                AppTrustManager().checkServerTrusted(arrayOf(certificate), "ECDHE_ECDSA")
                receiveCryptoObject(BiometricPrompt.CryptoObject(cipher))
                // most apps use the AndroidX Biometric library, whose CryptoObject is an app class
                receiveAndroidXCryptoObject(AndroidXBiometricPrompt.CryptoObject(cipher))
                return "crypto types"
        }

        // Calls of Android's and Java's own APIs, which the examples hook as their documentation describes them.
        private fun callPlatformApis(): String {
                android.app.AlertDialog.Builder(context).setTitle("Delete notes?").setMessage("This can't be undone.")
                Log.println(Log.WARN, TEST_LOG_TAG, "platform APIs")

                val preferences = context.getSharedPreferences("session", Context.MODE_PRIVATE)
                preferences.edit().putString("token", "abc123").putInt("logins", 3).apply()
                preferences.getString("token", null)
                preferences.getString("theme", "dark")

                SQLiteDatabase.create(null).use { database ->
                        database.execSQL("CREATE TABLE users (id INTEGER, name TEXT)")
                        database.execSQL("INSERT INTO users VALUES (1, 'alice')")
                        database.query("users", arrayOf("id", "name"), "id = ?", arrayOf("1"), null, null, "name").use { it.moveToFirst() }
                        database.compileStatement("SELECT COUNT(*) FROM users").use { it.simpleQueryForLong() }
                }

                val intent = Intent("org.owasp.mastestapp.SYNC").setPackage(context.packageName).addFlags(Intent.FLAG_RECEIVER_FOREGROUND)
                intent.putExtra("user", "alice").putExtra("admin", true).putExtra("key", byteArrayOf(1, 2, 3))
                intent.putExtra("config", Bundle().apply { putBundle("server", Bundle().apply { putString("host", "mas.owasp.org") }) })
                intent.flags
                context.sendBroadcast(intent)
                try {
                        context.startActivity(Intent("org.owasp.mastestapp.MISSING"))
                } catch (_: ActivityNotFoundException) {
                }
                try {
                        Class.forName("org.example.Missing", false, context.classLoader)
                } catch (_: ClassNotFoundException) {
                }

                val file = File(context.filesDir, "notes.txt")
                FileOutputStream(file).use { it.write("Hello frooky!".toByteArray(), 6, 6) }
                FileInputStream(file).use { it.read(ByteArray(32), 2, 30) }

                val digest = MessageDigest.getInstance("SHA-256")
                digest.update("frooky".toByteArray())
                digest.digest(ByteArray(32), 0, 32)
                val key = ByteArray(16)
                SecureRandom().nextBytes(key)
                val cipher = Cipher.getInstance("AES/CBC/PKCS5Padding")
                cipher.init(Cipher.ENCRYPT_MODE, SecretKeySpec(key, "AES"))
                cipher.doFinal("Hello frooky".toByteArray())
                Base64.decode("SGVsbG8gZnJvb2t5", Base64.NO_WRAP)

                InetSocketAddress(InetAddress.getLoopbackAddress(), 443)
                InetSocketAddress(InetAddress.getLoopbackAddress(), 8080)
                @Suppress("DEPRECATION")
                AppWebViewClient().shouldOverrideUrlLoading(null, "https://mas.owasp.org/")
                Settings.Secure.getString(context.contentResolver, Settings.Secure.ANDROID_ID)
                return "platform APIs"
        }

        // APIs that matter in a security test: signed requests, TLS, a key for the user only, permissions and checks of the device.
        private fun callSecurityApis(): String {
                val mac = Mac.getInstance("HmacSHA256")
                mac.init(SecretKeySpec("s3cr3t".toByteArray(), "HmacSHA256"))
                mac.doFinal("POST /v1/transfer?from=alice&to=bob&amount=100".toByteArray())
                // the checksum of a message without its header
                val message = ByteBuffer.wrap("HEADER|Hello app".toByteArray()).position(7) as ByteBuffer
                MessageDigest.getInstance("SHA-256").apply { update(message) }.digest()

                SSLParameters().apply {
                        protocols = arrayOf("TLSv1.3")
                        cipherSuites = arrayOf("TLS_AES_128_GCM_SHA256", "TLS_AES_256_GCM_SHA384", "TLS_CHACHA20_POLY1305_SHA256")
                }
                WebResourceResponse("text/html", "utf-8", ByteArrayInputStream("<h1>Notes</h1>".toByteArray())).responseHeaders =
                        mapOf("Content-Security-Policy" to "default-src 'self'")

                context.getSharedPreferences("session", Context.MODE_PRIVATE).edit().putStringSet("roles", setOf("admin", "dev", "user")).apply()
                // only the spec: a device without a lock screen can't generate this key
                KeyGenParameterSpec.Builder("payment", KeyProperties.PURPOSE_SIGN).setUserAuthenticationRequired(true).build()
                Intent(Intent.ACTION_CHOOSER)
                        .putExtra(Intent.EXTRA_INTENT, LabeledIntent(Intent(Intent.ACTION_SEND), context.packageName, "Share", 0))
                        .putExtra("filter", TreeMap(mapOf("b" to "2", "a" to "1")))

                context.checkSelfPermission(Manifest.permission.INTERNET)
                context.checkSelfPermission(Manifest.permission.CAMERA)
                context.getSystemService(KeyguardManager::class.java).isDeviceSecure
                try {
                        Settings.Global.getInt(context.contentResolver, Settings.Global.ADB_ENABLED)
                        Settings.Global.getInt(context.contentResolver, "org.example.missing")
                } catch (_: Settings.SettingNotFoundException) {
                }
                return "security APIs"
        }

        fun mastgTest(): String {
                Log.i(TEST_LOG_TAG, "mastgTest started")
                val r = DemoResults("basic-parameter")

                receiveString("Welcome to the first OWASP MASCon 📱❤️")
                r.add(Status.PASS, "Welcome to the first OWASP MASCon 📱❤️")

                receiveBoolean(true)
                r.add(Status.PASS, true.toString())

                receiveByte(127)
                r.add(Status.PASS, 127.toString())

                receiveShort(32767)
                r.add(Status.PASS, 32767.toString())

                receiveInt(2147483647)
                r.add(Status.PASS, 2147483647.toString())

                receiveLong(9223372036854775807L)
                r.add(Status.PASS, 9223372036854775807L.toString())

                receiveFloat(3.14f)
                r.add(Status.PASS, 3.14f.toString())

                receiveDouble(3.141592653589793)
                r.add(Status.PASS, 3.141592653589793.toString())

                receiveChar('A')
                r.add(Status.PASS, 'A'.toString())

                val stringArray = arrayOf("a", "b", "c")
                receiveStringArray(stringArray)
                r.add(Status.PASS, stringArray.joinToString())

                val boolArray = booleanArrayOf(true, false)
                receiveBooleanArray(boolArray)
                r.add(Status.PASS, boolArray.joinToString())

                val byteArray = byteArrayOf(1, 2, 3)
                receiveByteArray(byteArray)
                r.add(Status.PASS, byteArray.joinToString())

                val shortArray = shortArrayOf(1, 2, 3)
                receiveShortArray(shortArray)
                r.add(Status.PASS, shortArray.joinToString())

                val intArray = intArrayOf(1, 2, 3)
                receiveIntArray(intArray)
                r.add(Status.PASS, intArray.joinToString())

                val longArray =
                        longArrayOf(
                                9223372036854775805L,
                                9223372036854775806L,
                                9223372036854775807L
                        )
                receiveLongArray(longArray)
                r.add(Status.PASS, longArray.joinToString())

                val floatArray = floatArrayOf(1.1f, 2.2f)
                receiveFloatArray(floatArray)
                r.add(Status.PASS, floatArray.joinToString())

                val doubleArray = doubleArrayOf(1.1, 2.2)
                receiveDoubleArray(doubleArray)
                r.add(Status.PASS, doubleArray.joinToString())

                val charArray = charArrayOf('x', 'y', 'z')
                receiveCharArray(charArray)
                r.add(Status.PASS, charArray.joinToString())

                val bigInt = BigInteger("123456789012345678901234567890")
                receiveBigInteger(bigInt)
                r.add(Status.PASS, bigInt.toString())

                val bigDec = BigDecimal("3.141592653589793238462643383")
                receiveBigDecimal(bigDec)
                r.add(Status.PASS, bigDec.toString())

                val list = listOf("a", "b", "c")
                receiveList(list)
                r.add(Status.PASS, list.toString())

                val map = mapOf("key" to "value")
                receiveMap(map)
                r.add(Status.PASS, map.toString())

                val set = setOf("a", "b", "c")
                receiveSet(set)
                r.add(Status.PASS, set.toString())

                val nestedObjects =
                        arrayOf(
                                arrayOf(arrayOf("a", "b", "c"), arrayOf("d", "e", "f")),
                                arrayOf(arrayOf("g", "h", "i"), arrayOf("j", "k", "l"))
                        )

                receiveNestedObjectArray(nestedObjects)
                r.add(Status.PASS, nestedObjects.toString())

                val nestedPrimitives =
                        arrayOf(
                                arrayOf(intArrayOf(1, 2, 3), intArrayOf(4, 5, 6)),
                                arrayOf(intArrayOf(7, 8, 9), intArrayOf(10, 11, 12))
                        )

                receiveNestedPrimitivesArray(nestedPrimitives)
                r.add(Status.PASS, nestedPrimitives.toString())

                val longIntegerArray = Array(100) { it + 1 }.toIntArray()
                receiveIntArray(longIntegerArray)
                r.add(Status.PASS, longIntegerArray.toString())

                receiveEnum(Direction.NORTH)
                r.add(Status.PASS, Direction.NORTH.toString())

                r.add(Status.PASS, this.buildIntentWithFlags())

                r.add(Status.PASS, initRsaKeyPair())

                receiveNestedList(listOf(listOf("a", "b"), listOf("c", "d")))
                r.add(Status.PASS, "nested list")

                receiveOverloaded(42)
                receiveOverloaded("frooky")
                receiveOverloaded("frooky", 42)
                r.add(Status.PASS, "overloads")

                receiveStatic("static")
                r.add(Status.PASS, Secret("s3cr3t").value)

                PluginGreeter().greet("app")
                val pluginGreeter = PluginClassLoader(context).loadClass(PluginGreeter::class.java.name)
                r.add(Status.PASS, pluginGreeter.getMethod("greet", String::class.java).invoke(pluginGreeter.getDeclaredConstructor().newInstance(), "plugin") as String)

                val secretBuffer = ByteArray(6)
                fillSecret(secretBuffer)
                r.add(Status.PASS, String(secretBuffer))

                val caseBuffer = "frooky".toByteArray()
                toggleCase(caseBuffer)
                r.add(Status.PASS, String(caseBuffer))

                receiveMode(MODE_DECRYPT)
                receiveTextBytes("Hello frooky".toByteArray())
                receiveBase64(Base64.encodeToString("Hello frooky".toByteArray(), Base64.NO_WRAP))
                receiveBase64(Base64.encodeToString(ByteArray(16) { it.toByte() }, Base64.NO_WRAP))
                r.add(Status.PASS, "mode, text bytes and base64")

                // only the middle of each buffer is used: 12 bytes of the packet, and the 16 key bytes 0x10 to 0x1f
                sendPacket("HEADER|hello frooky|TRAILER".toByteArray(), 7, 12)
                SecretKeySpec(ByteArray(48) { it.toByte() }, 16, 16, "AES")
                r.add(Status.PASS, "slices")

                receiveBundle(Bundle().apply {
                        putString("user", "alice")
                        putInt("age", 42)
                        putStringArray("roles", arrayOf("admin", "dev"))
                })
                receiveContentValues(ContentValues().apply {
                        put("name", "alice")
                        put("score", 42)
                })
                receiveClipData(ClipData.newPlainText("label", "copied secret"))
                receiveIntent(Intent(Intent.ACTION_VIEW, Uri.parse("https://mas.owasp.org/MASTG/tools/generic/MASTG-TOOL-0145/")).putExtra("token", "abc123"))
                Intent.parseUri("intent:#Intent;action=android.intent.action.VIEW;end", Intent.URI_INTENT_SCHEME)
                r.add(Status.PASS, "android types")

                receiveParcelable(LabeledIntent(Intent(Intent.ACTION_SEND), "org.owasp.mastestapp", "Share", 0))
                receiveAny(sortedMapOf("b" to "2", "a" to "1"))
                receiveNullable("frooky")
                receiveHeaders(Headers().apply { put("Accept", "application/json") })
                // the same HashMap.put() as above, on a map that is no Headers
                LinkedHashMap<String, String>().put("Accept", "text/html")
                r.add(Status.PASS, "decoder resolution")

                receiveByteBuffer(ByteBuffer.wrap("frooky".toByteArray()).position(2) as ByteBuffer)
                receiveMapEntry(mapOf("token" to "abc123").entries.first())
                receiveCharSequence(StringBuilder("built ").append("text"))
                appendSignature(StringBuilder("Hello app"))
                receiveLevel(Level.HIGH)
                receivePassword("s3cr3t".toCharArray())
                receiveProfile(UserProfile("alice", 42, true))
                receiveSession(Session("eyJhbGciOiJIUzI1NiJ9", UserProfile("alice", 42, true), 0))
                r.add(Status.PASS, "more java types")

                receivePersistableBundle(PersistableBundle().apply { putString("user", "alice") })
                receiveLocation(Location("gps").apply {
                        latitude = 47.3769
                        longitude = 8.5417
                        accuracy = 5f
                        time = 0
                })
                receiveWebResourceRequest(ApiRequest("https://mas.owasp.org/MASTG/tools/generic/MASTG-TOOL-0145/"))
                r.add(Status.PASS, "more android types")

                // a file that doesn't exist yet, and then one with 12 bytes
                val sessionFile = File(context.filesDir, "session.txt").apply { delete() }
                repeat(2) { FileOutputStream(sessionFile, false).use { it.write("Hello frooky".toByteArray()) } }
                Uri.parse("https://mas.owasp.org/MASTG/tools/generic/MASTG-TOOL-0145/?token=abc123").host
                r.add(Status.PASS, "files and links")

                r.add(Status.PASS, useCryptoTypes())

                parsePort("8080")
                try {
                        parsePort("not-a-port")
                } catch (e: NumberFormatException) {
                        r.add(Status.PASS, "invalid port rejected")
                }

                r.add(Status.PASS, "vault ${openVault()}")
                r.add(Status.PASS, "wallet ${openWallet()}")

                trackEvent("button_click")
                ThirdPartySdk().flush(this)
                r.add(Status.PASS, "events tracked")

                receiveUserId(UserId("user-42"))
                receiveUnsigned(4_000_000_000u)
                val tokens = runBlocking { listOf(loadCachedToken("alice"), refreshToken("alice"), fetchToken("alice"), renewToken("alice")) }
                r.add(Status.PASS, tokens.joinToString())

                CloudBackup().upload("notes")
                LocalBackup().upload("notes")
                r.add(Status.PASS, "backups uploaded")

                r.add(Status.PASS, callPlatformApis())
                r.add(Status.PASS, callSecurityApis())

                Log.i(TEST_LOG_TAG, "mastgTest finished")
                return r.toJson()
        }
}
