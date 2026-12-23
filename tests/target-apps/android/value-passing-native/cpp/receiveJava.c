#include <jni.h>
#include <string.h>

// Gets objects of Java, like the native method of an app that checks a password.
JNIEXPORT jboolean JNICALL
Java_org_owasp_mastestapp_MastgTest_loginJNI(JNIEnv *env, jobject thiz, jstring user, jbyteArray password)
{
    (void)thiz;
    const char *name = (*env)->GetStringUTFChars(env, user, NULL);
    if (name == NULL)
        return JNI_FALSE;
    jboolean valid = strcmp(name, "admin") == 0 && (*env)->GetArrayLength(env, password) == 6;
    (*env)->ReleaseStringUTFChars(env, user, name);
    return valid;
}

JNIEXPORT jstring JNICALL
Java_org_owasp_mastestapp_MastgTest_sessionTokenJNI(JNIEnv *env, jobject thiz)
{
    (void)thiz;
    return (*env)->NewStringUTF(env, "frooky-session-token");
}
