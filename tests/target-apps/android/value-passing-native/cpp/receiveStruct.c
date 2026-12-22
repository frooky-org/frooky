#include <jni.h>
#include <stdint.h>
#include <sys/stat.h>
#include <sys/time.h>

#define NOINLINE __attribute__((noinline))
#define EXPORT __attribute__((visibility("default")))

struct point
{
    int x;
    int y;
};

// Fields of every kind: a buffer with its length in another field, text in an array, a struct by value, an array of
// structs with its count, flags, and a pointer to a struct of the same type. The compiler pads after `version`,
// `payload_len`, `label` and `point_count`.
struct report
{
    uint8_t version;
    const uint8_t *payload;
    uint32_t payload_len;
    char label[12];
    struct point origin;
    const struct point *points;
    uint16_t point_count;
    unsigned int permissions;
    const struct report *previous;
};

NOINLINE EXPORT int send_report(const struct report *report) { return (int)report->payload_len + report->point_count; }

// Output parameter: fills the struct of the caller.
NOINLINE EXPORT int read_point(struct point *out)
{
    out->x = 3;
    out->y = -4;
    return 0;
}

// Returns a pointer to a struct.
NOINLINE EXPORT const struct point *first_point(const struct report *report) { return report->points; }

// A struct of which a hook file only says where two fields are, and how large it is.
struct session
{
    char reserved[24];
    const char *user;
    uint32_t id;
    char padding[28];
};

NOINLINE EXPORT uint32_t count_sessions(const struct session *sessions, int count) { return count > 0 ? sessions[count - 1].id : 0; }

// Structs of the C library, which need no definition in a hook file.
NOINLINE EXPORT long set_timeout(const struct timeval *timeout) { return (long)timeout->tv_sec; }

NOINLINE EXPORT int file_status(const char *path, struct stat *out) { return stat(path, out); }

JNIEXPORT jstring JNICALL
Java_org_owasp_mastestapp_MastgTest_receiveStructsJNI(JNIEnv *env, jobject thiz)
{
    (void)thiz;

    static const uint8_t payload[] = {0xde, 0xad, 0xbe, 0xef};
    static const struct point points[] = {{1, -2}, {3, 4}};
    const struct report first = {.version = 1, .label = "boot", .permissions = 0x2};
    const struct report report = {
        .version = 2,
        .payload = payload,
        .payload_len = sizeof(payload),
        .label = "temperature",
        .origin = {7, -8},
        .points = points,
        .point_count = 2,
        .permissions = 0x1 | 0x4,
        .previous = &first,
    };
    send_report(&report);
    first_point(&report);

    struct point point = {0, 0};
    read_point(&point);

    const struct session sessions[] = {{.user = "alice", .id = 41}, {.user = "bob", .id = 42}};
    count_sessions(sessions, 2);

    const struct timeval timeout = {.tv_sec = 30, .tv_usec = 500000};
    set_timeout(&timeout);
    struct stat status;
    file_status("/dev/null", &status);

    return (*env)->NewStringUTF(env, "Structs received");
}
