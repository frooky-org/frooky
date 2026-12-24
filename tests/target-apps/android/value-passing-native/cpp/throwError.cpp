#include <cstdlib>
#include <jni.h>
#include <stdexcept>
#include <string>

#define EXPORT extern "C" __attribute__((visibility("default"), noinline))

// Throws std::invalid_argument for text that is no number.
EXPORT int parse_port(const char *text)
{
    int port = atoi(text);
    if (port == 0)
        throw std::invalid_argument(std::string("no port: ") + text);
    return port;
}

// Only calls parse_port(), so an exception passes through it.
EXPORT int read_config(const char *text) { return parse_port(text) + 0; }

// Catches the exception, 3 calls up.
EXPORT int port_or_default(const char *text)
{
    try
    {
        return read_config(text);
    }
    catch (const std::exception &)
    {
        return 443;
    }
}

// Throws from its innermost call, so that the exception leaves the same function several times.
EXPORT __attribute__((optnone)) int count_down(int n)
{
    if (n == 0)
        throw n;
    return count_down(n - 1) + 1;
}

extern "C" JNIEXPORT jint JNICALL
Java_org_owasp_mastestapp_MastgTest_catchErrorsJNI(JNIEnv *, jobject)
{
    int sum = port_or_default("8080") + port_or_default("not-a-port");
    try
    {
        count_down(3);
    }
    catch (int)
    {
        sum++;
    }
    return sum;
}
