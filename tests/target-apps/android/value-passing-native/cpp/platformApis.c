#include <arpa/inet.h>
#include <errno.h>
#include <fcntl.h>
#include <jni.h>
#include <limits.h>
#include <netdb.h>
#include <stdio.h>
#include <string.h>
#include <sys/socket.h>
#include <unistd.h>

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
    (*env)->ReleaseStringUTFChars(env, directory, path);
}
