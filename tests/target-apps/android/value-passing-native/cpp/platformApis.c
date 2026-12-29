#include <android/asset_manager_jni.h>
#include <android/log.h>
#include <arpa/inet.h>
#include <dirent.h>
#include <errno.h>
#include <fcntl.h>
#include <jni.h>
#include <limits.h>
#include <netdb.h>
#include <stdbool.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/socket.h>
#include <sys/system_properties.h>
#include <sys/utsname.h>
#include <unistd.h>
#include <utime.h>

// Functions of the C library, which the examples hook as their man page describes them. The files are in the app's data
// directory, and nothing leaves the device.
static void use_files(const char *directory)
{
    char notes[PATH_MAX], renamed[PATH_MAX], content[32];
    snprintf(notes, sizeof(notes), "%s/platform-notes.txt", directory);
    snprintf(renamed, sizeof(renamed), "%s/platform-notes.old", directory);
    int fd = openat(AT_FDCWD, notes, O_RDWR | O_CREAT | O_TRUNC | O_CLOEXEC, 0600);
    write(fd, "Hello frooky", 12);
    lseek(fd, 0, SEEK_SET);
    read(fd, content, sizeof(content));
    close(fd);
    const struct utimbuf times = {.actime = 1000000000, .modtime = 1000000000};
    utime(notes, &times);
    rename(notes, renamed);
    access(renamed, R_OK | W_OK);
    unlink(renamed);
}

static void use_sockets(void)
{
    struct sockaddr_in address = {.sin_family = AF_INET, .sin_port = htons(9)};
    socklen_t length = sizeof(address);
    char datagram[2000];
    memset(datagram, 'A', sizeof(datagram));
    inet_pton(AF_INET, "127.0.0.1", &address.sin_addr);
    int fd = socket(AF_INET, SOCK_DGRAM | SOCK_CLOEXEC, 0);
    sendto(fd, "ping", 4, 0, (struct sockaddr *)&address, sizeof(address));
    sendto(fd, datagram, sizeof(datagram), 0, (struct sockaddr *)&address, sizeof(address));
    getsockname(fd, (struct sockaddr *)&address, &length);
    close(fd);

    struct addrinfo hints = {.ai_family = AF_INET, .ai_socktype = SOCK_STREAM}, *result = NULL;
    if (getaddrinfo("localhost", "443", &hints, &result) == 0)
        freeaddrinfo(result);
}

// Fails with ENOENT, so the app goes on.
static void start_missing_program(void)
{
    char *const arguments[] = {"missing", "--token", "abc123", NULL};
    char *const environment[] = {"LANG=C", NULL};
    execve("/frooky/missing", arguments, environment);
}

// Checks that a file name which comes from outside doesn't leave the folder.
static bool is_in_folder(const char *folder, const char *name)
{
    char path[PATH_MAX];
    snprintf(path, sizeof(path), "%s/%s", folder, name);
    char *resolved = realpath(path, NULL);
    bool inside = resolved != NULL && strncmp(resolved, folder, strlen(folder)) == 0;
    free(resolved);
    return inside;
}

// Looks for files of old root apps, which no test device has, and for a build of Android that gives away root.
static bool is_rooted(void)
{
    static const char *const files[] = {"/system/app/Superuser.apk", "/su/bin/su"};
    for (size_t i = 0; i < sizeof(files) / sizeof(files[0]); i++)
        if (access(files[i], F_OK) == 0)
            return true;
    char debuggable[PROP_VALUE_MAX] = "", secure[PROP_VALUE_MAX] = "";
    __system_property_get("ro.debuggable", debuggable);
    __system_property_get("ro.secure", secure);
    return strcmp(debuggable, "1") == 0 || strcmp(secure, "0") == 0;
}

// Looks for the process that traces it, 0 without a debugger. Its path has the process id, as an example filters for the
// one call that opens /proc/self/status.
static bool is_debugged(void)
{
    char path[32], *line = NULL;
    size_t size = 0;
    int tracer = 0;
    snprintf(path, sizeof(path), "/proc/%d/status", getpid());
    FILE *status = fopen(path, "re");
    if (status == NULL)
        return false;
    while (getline(&line, &size, status) != -1 && sscanf(line, "TracerPid: %d", &tracer) != 1)
        ;
    free(line);
    fclose(status);
    return tracer != 0;
}

// Finds out where it runs: the kernel, its SELinux context, the installed apps, which it isn't allowed to list, and its
// threads.
static void look_around(void)
{
    struct utsname system;
    uname(&system);

    char context[128];
    FILE *file = fopen("/proc/self/attr/current", "re");
    if (file != NULL)
    {
        fgets(context, sizeof(context), file);
        fclose(file);
    }

    static const char *const folders[] = {"/data/app", "/proc/self/task"};
    for (size_t i = 0; i < sizeof(folders) / sizeof(folders[0]); i++)
    {
        struct dirent **entries = NULL;
        int count = scandir(folders[i], &entries, NULL, NULL);
        for (int entry = 0; entry < count; entry++)
            free(entries[entry]);
        free(entries);
    }
}

// Logs a secret, which an app shouldn't do.
static void log_token(void) { __android_log_print(ANDROID_LOG_DEBUG, "platformApis", "session token: %s", "abc123"); }

JNIEXPORT jboolean JNICALL
Java_org_owasp_mastestapp_MastgTest_openAssetJNI(JNIEnv *env, jobject thiz, jobject assets)
{
    (void)thiz;
    AAsset *asset = AAssetManager_open(AAssetManager_fromJava(env, assets), "config.json", AASSET_MODE_BUFFER);
    if (asset == NULL)
        return JNI_FALSE;
    AAsset_close(asset);
    return JNI_TRUE;
}

JNIEXPORT void JNICALL
Java_org_owasp_mastestapp_MastgTest_callPlatformApisJNI(JNIEnv *env, jobject thiz, jstring directory)
{
    (void)thiz;
    const char *path = (*env)->GetStringUTFChars(env, directory, NULL);
    if (path == NULL)
        return;
    use_files(path);
    use_sockets();
    start_missing_program();
    is_in_folder("/system/etc/security/cacerts", "../otacerts.zip");
    is_rooted();
    is_debugged();
    look_around();
    log_token();
    (*env)->ReleaseStringUTFChars(env, directory, path);
}
