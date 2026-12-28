// What install-*.ts hooks by its exact name: 10 public functions or methods of each of 10 libraries, classes or types. All methods have
// one overload, and everything exists on Android 15 and 16, or on iOS 27 devices and in the Simulator. docs/performance.md names some.
const words = (text: string): string[] => text.trim().split(/\s+/);

export const JAVA_METHODS: Record<string, string[]> = {
  "android.content.Intent": words(
    "getAction getStringExtra getIntExtra getBooleanExtra getByteArrayExtra getDataString hasExtra setAction setPackage setComponent",
  ),
  "android.os.Bundle": words(
    "getBundle getByteArray getStringArrayList putBundle putByteArray putByte putFloat putStringArrayList putParcelable putAll",
  ),
  "java.io.File": words("exists delete length canRead mkdirs getName getPath renameTo isDirectory lastModified"),
  "java.net.URL": words("getHost getPath getQuery getProtocol getPort getFile getRef getAuthority getUserInfo toExternalForm"),
  "java.util.UUID": words(
    "randomUUID nameUUIDFromBytes fromString getLeastSignificantBits getMostSignificantBits version variant timestamp node compareTo",
  ),
  "java.security.KeyStore": words(
    "getKey getCertificate getCertificateChain setCertificateEntry deleteEntry aliases containsAlias size isKeyEntry getCreationDate",
  ),
  "android.content.ContentValues": words(
    "getAsString getAsInteger getAsLong getAsBoolean getAsByteArray getAsDouble containsKey keySet valueSet remove",
  ),
  "java.net.Socket": words(
    "getInetAddress getPort getLocalPort getRemoteSocketAddress getInputStream getOutputStream setSoTimeout getSoTimeout isConnected setKeepAlive",
  ),
  "android.location.Location": words(
    "getLatitude getLongitude getAccuracy getAltitude getSpeed getTime getProvider setLatitude setLongitude distanceTo",
  ),
  "android.database.sqlite.SQLiteDatabase": words(
    "insert insertOrThrow replace delete endTransaction inTransaction getPath getVersion setVersion isOpen",
  ),
};

export const OBJC_METHODS: Record<string, string[]> = {
  NSURL: words("-host -path -query -scheme -port -absoluteString -lastPathComponent -pathExtension -isFileURL -URLByAppendingPathComponent:"),
  NSURLRequest: words(
    "-URL -HTTPMethod -HTTPBody -HTTPBodyStream -allHTTPHeaderFields -cachePolicy -timeoutInterval -valueForHTTPHeaderField: -HTTPShouldHandleCookies -allowsCellularAccess",
  ),
  NSUserDefaults: words(
    "-objectForKey: -setObject:forKey: -removeObjectForKey: -stringForKey: -arrayForKey: -dictionaryForKey: -dataForKey: -integerForKey: -floatForKey: -doubleForKey:",
  ),
  NSFileManager: words(
    "-fileExistsAtPath: -contentsAtPath: -createFileAtPath:contents:attributes: -removeItemAtPath:error: -moveItemAtPath:toPath:error: -copyItemAtPath:toPath:error: -isReadableFileAtPath: -isWritableFileAtPath: -attributesOfItemAtPath:error: -contentsOfDirectoryAtPath:error:",
  ),
  NSHTTPCookie: words("-name -value -domain -path -isSecure -isHTTPOnly -expiresDate -properties -version -isSessionOnly"),
  NSBundle: words(
    "-bundlePath -bundleIdentifier -infoDictionary -executablePath -resourcePath -pathForResource:ofType: -objectForInfoDictionaryKey: -isLoaded -principalClass -bundleURL",
  ),
  NSData: words(
    "-isEqualToData: -getBytes:length: -writeToFile:atomically: -writeToURL:atomically: -writeToFile:options:error: -base64EncodedStringWithOptions: -base64EncodedDataWithOptions: -initWithContentsOfFile: -initWithBase64EncodedString:options: -initWithContentsOfURL:",
  ),
  NSDate: words(
    "-timeIntervalSinceNow -timeIntervalSince1970 -timeIntervalSinceDate: -dateByAddingTimeInterval: -earlierDate: -laterDate: -compare: -isEqualToDate: -descriptionWithLocale: -initWithTimeIntervalSinceNow:",
  ),
  NSFileHandle: words(
    "-availableData -readDataToEndOfFile -readDataOfLength: -writeData: -seekToEndOfFile -seekToFileOffset: -offsetInFile -closeFile -synchronizeFile -truncateFileAtOffset:",
  ),
  UIPasteboard: words("-string -setString: -items -setItems: -numberOfItems -changeCount -name -isPersistent -hasStrings -hasURLs"),
};

// Of Foundation.
export const SWIFT_METHODS: Record<string, string[]> = {
  URL: words(
    "standardize() bookmarkData(withContentsOf:) homeDirectory(forUser:) init(fileURLWithPath:) init(fileURLWithPath:isDirectory:) init(fileURLWithPath:relativeTo:) appendPathComponent(_:) appendPathExtension(_:) deletePathExtension() deleteLastPathComponent()",
  ),
  Data: words(
    "hash(into:) reserveCapacity(_:) init(count:) index(after:) index(before:) subdata(in:) advanced(by:) init(capacity:) init(repeating:count:) init()",
  ),
  Date: words(
    "init(timeIntervalSinceReferenceDate:) description(with:) init(timeInterval:since:) addTimeInterval(_:) timeIntervalSince(_:) addingTimeInterval(_:) init(timeIntervalSinceNow:) init(timeIntervalSince1970:) advanced(by:) distance(to:)",
  ),
  Locale: words(
    "windowsLocaleCode(fromIdentifier:) init(components:) identifier(fromWindowsLocaleCode:) init(identifier:) identifier(_:) localizedString(forIdentifier:) localizedString(forRegionCode:) localizedString(forScriptCode:) localizedString(forCurrencyCode:) localizedString(forLanguageCode:)",
  ),
  Calendar: words(
    "init(identifier:) ordinality(of:in:for:) startOfDay(for:) dateInterval(of:for:) isDateInToday(_:) isDateInWeekend(_:) isDateInTomorrow(_:) isDateInYesterday(_:) dateComponents(in:from:) dateIntervalOfWeekend(containing:)",
  ),
  TimeZone: words(
    "daylightSavingTimeOffset(for:) isDaylightSavingTime(for:) nextDaylightSavingTimeTransition(after:) init(identifier:) abbreviation(for:) init(abbreviation:) secondsFromGMT(for:) init(secondsFromGMT:) hash(into:) _bridgeToObjectiveC()",
  ),
  IndexSet: words(
    "formIndex(after:) formIndex(before:) intersection(_:) integerLessThan(_:) formIntersection(_:) integerGreaterThan(_:) symmetricDifference(_:) shift(startingAt:by:) union(_:) contains(_:)",
  ),
  CharacterSet: words(
    "isSuperset(of:) subtracting(_:) intersection(_:) init(contentsOfFile:) formIntersection(_:) symmetricDifference(_:) init(bitmapRepresentation:) union(_:) invert() hasMember(inPlane:)",
  ),
  DateInterval: words(
    "intersects(_:) intersection(with:) init(start:end:) init(start:duration:) contains(_:) init() hash(into:) _bridgeToObjectiveC() encode(to:) init(from:)",
  ),
  AttributedString: words(
    "init(contentsOf:options:baseURL:) setAttributes(_:) init(stringLiteral:) mergeAttributes(_:mergePolicy:) replaceAttributes(_:with:) inflected(locale:userTermOfAddress:inflectionConcepts:) inflected() init(localized:options:) init(localized:) init()",
  ),
};

export const ANDROID_FUNCTIONS: Record<string, string[]> = {
  "libssl.so": words(
    "SSL_CTX_new SSL_CREDENTIAL_set1_cert_chain SSL_CTX_set_cipher_list SSL_CTX_set_max_cert_list SSL_CTX_use_certificate_chain_file SSL_can_release_private_key SSL_get_early_data_reason SSL_get_wfd SSL_set_alpn_protos SSL_set_tmp_dh",
  ),
  "libsqlite.so": words(
    "sqlite3_open sqlite3_bind_null sqlite3_column_bytes16 sqlite3_database_file_object sqlite3_free sqlite3_mutex_free sqlite3_result_error_nomem sqlite3_status64 sqlite3_trace sqlite3_vfs_find",
  ),
  "libz.so": words("crc32 deflateGetDictionary deflateResetKeep gzclose_r gzfread gzopen gzseek gzwrite inflateGetDictionary inflateReset2"),
  "libandroid.so": words(
    "ASensorManager_getSensorList AAsset_read AConfiguration_getSmallestScreenWidthDp AFont_getFontFilePath AInputTransferToken_fromJava AMotionEvent_getHistoricalToolMinor ANativeWindow_unlockAndPost ASensor_getFifoReservedEventCount ASurfaceTexture_updateTexImage ASystemFontIterator_open",
  ),
  "libmediandk.so": words(
    "AMediaDrm_isCryptoSchemeSupported AMediaCodecCryptoInfo_getMode AMediaCodec_dequeueOutputBuffer AMediaCodec_setInputSurface AMediaDataSource_setClose AMediaDrm_openSession AMediaExtractor_advance AMediaExtractor_seekTo AMediaFormat_getSize AMediaMuxer_getTrackCount",
  ),
  "libxml2.so": words(
    "xmlParseFile xmlCanonicPath xmlFreeDocElementContent xmlMemBlocks xmlParsePITarget xmlSAXDefaultVersion xmlTextConcat xmlThrDefLineNumbersDefaultValue xmlUCSIsSupplementalMathematicalOperators xmlXPathNextAncestorOrSelf",
  ),
  "libbinder_ndk.so": words(
    "AParcel_create AIBinder_Class_setOnDump AIBinder_getExtension AIBinder_unlinkToDeath AParcel_readInt32Array AParcel_writeChar APersistableBundle_delete APersistableBundle_getPersistableBundleKeys APersistableBundle_writeToParcel AStatus_fromExceptionCode",
  ),
  "libcamera2ndk.so": words(
    "ACameraManager_create ACameraCaptureSession_captureV2 ACameraCaptureSession_logicalCamera_captureV2 ACameraCaptureSession_setRepeatingRequest ACameraCaptureSession_updateSharedOutput ACameraDevice_createCaptureSession ACameraManager_delete ACameraManager_openCamera ACameraManager_unregisterExtendedAvailabilityCallback ACameraMetadata_getAllTags",
  ),
  "libaaudio.so": words(
    "AAudio_createStreamBuilder AAudioStreamBuilder_setAttributionTag AAudioStreamBuilder_setDirection AAudioStreamBuilder_setPerformanceMode AAudioStreamBuilder_setUsage AAudioStream_getContentType AAudioStream_getFramesWritten AAudioStream_getSamplesPerFrame AAudioStream_getXRunCount AAudioStream_requestPause",
  ),
  "libjpeg.so": words(
    "jpeg_start_decompress jpeg_destroy_decompress jpeg_read_scanlines jpeg_set_quality jpeg_destroy_compress jpeg_read_coefficients jpeg_save_markers jpeg_set_linear_quality jpeg_mem_available jpeg_copy_critical_parameters",
  ),
};

export const IOS_FUNCTIONS: Record<string, string[]> = {
  "libcommonCrypto.dylib": words(
    "CC_SHA256 CC_SHA1 CC_MD5 CCHmac CCCrypt CCCryptorCreate CCCryptorUpdate CCCryptorFinal CCKeyDerivationPBKDF CCRandomGenerateBytes",
  ),
  Security: words(
    "SecItemAdd SecItemCopyMatching SecItemUpdate SecItemDelete SecKeyCreateRandomKey SecKeyCreateSignature SecKeyVerifySignature SecTrustEvaluateWithError SecCertificateCreateWithData SecRandomCopyBytes",
  ),
  "libsqlite3.dylib": words(
    "sqlite3_open sqlite3_open_v2 sqlite3_prepare_v2 sqlite3_step sqlite3_exec sqlite3_bind_text sqlite3_column_text sqlite3_finalize sqlite3_errmsg sqlite3_close",
  ),
  "libz.1.dylib": words("crc32 adler32 deflate inflate compress uncompress gzopen gzread gzwrite gzclose"),
  "libxml2.2.dylib": words(
    "xmlParseFile xmlReadFile xmlReadMemory xmlNewDoc xmlFreeDoc xmlDocGetRootElement xmlNewNode xmlGetProp xmlSetProp xmlXPathEvalExpression",
  ),
  CFNetwork: words(
    "CFHTTPMessageCreateRequest CFHTTPMessageCreateResponse CFHTTPMessageSetBody CFHTTPMessageCopyBody CFHTTPMessageSetHeaderFieldValue CFHTTPMessageCopyAllHeaderFields CFReadStreamCreateForHTTPRequest CFHostCreateWithName CFHostStartInfoResolution CFNetworkCopySystemProxySettings",
  ),
  SystemConfiguration: words(
    "SCNetworkReachabilityCreateWithName SCNetworkReachabilityCreateWithAddress SCNetworkReachabilityGetFlags SCNetworkReachabilitySetCallback SCNetworkReachabilityScheduleWithRunLoop SCNetworkReachabilityUnscheduleFromRunLoop SCNetworkReachabilitySetDispatchQueue SCNetworkReachabilityGetTypeID SCError SCErrorString",
  ),
  CoreText: words(
    "CTFontCreateWithName CTFontCreateWithFontDescriptor CTFontGetSize CTFontGetAscent CTFontGetDescent CTLineCreateWithAttributedString CTLineDraw CTFrameDraw CTFramesetterCreateWithAttributedString CTRunGetGlyphCount",
  ),
  CoreGraphics: words(
    "CGImageCreate CGColorCreate CGContextDrawImage CGContextFillRect CGContextSaveGState CGBitmapContextCreate CGColorSpaceCreateDeviceRGB CGDataProviderCreateWithData CGFontCreateWithFontName CGPathCreateMutable",
  ),
  "libsystem_dnssd.dylib": words(
    "DNSServiceResolve DNSServiceBrowse DNSServiceRegister DNSServiceQueryRecord DNSServiceGetAddrInfo DNSServiceEnumerateDomains DNSServiceGetProperty DNSServiceProcessResult DNSServiceRefSockFD DNSServiceRefDeallocate",
  ),
};
