# Hook files can name the methods of this class. R8 still renames the types of their parameters, also those of Kotlin.
-keep class org.owasp.mastestapp.MastgTest { *; }
# The app loads it by its name, in a class loader of its own.
-keep class org.owasp.mastestapp.PluginGreeter { *; }
