REPO_URL       := https://github.com/cpholguera/mas-app-android
# A build runs the code of this commit. Read what changed since then before you update it.
REPO_COMMIT    := 8a7ae1c64a77921a97edb76de38d9b1db8a8280e
PREPARE_SCRIPT := $(CURDIR)/prepare_android_build.py
DIST_DIR       := $(CURDIR)/dist

GADGET         ?= 0
GADGET_ADDRESS ?= 127.0.0.1
GADGET_PORT    ?= 27042
FRIDA_VERSION  ?=

ifdef TARGET_APP
  _APP_ABS := $(realpath $(CURDIR)/$(TARGET_APP))

  ifeq ($(filter $(CURDIR)/%,$(_APP_ABS)),)
    $(error TARGET_APP "$(TARGET_APP)" must be a directory inside $(CURDIR))
  endif

  APP_ID    := $(subst -,_,$(TARGET_APP)).frooky.target.app
  BUILD_DIR := $(_APP_ABS)/build
  # An app's app.mk can set BUILD_TYPE, e.g. for a Release build.
  BUILD_TYPE := Debug
  -include $(_APP_ABS)/app.mk
  VARIANT   := $(shell echo $(BUILD_TYPE) | tr A-Z a-z)
  APK_SRC   := $(BUILD_DIR)/app/build/outputs/apk/$(VARIANT)/app-$(VARIANT).apk
  APK_DST   := $(DIST_DIR)/$(TARGET_APP).apk
endif

JAVA_HOME ?= $(shell java -XshowSettings:property -version 2>&1 | grep java.home | awk '{print $$3}')

ALL_APPS := $(shell for f in */MastgTest.kt; do [ -f "$$f" ] && dirname "$$f"; done)

GRADLE_FILE = $(BUILD_DIR)/app/build.gradle.kts

# $(call inject,<snippet file suffix>,<marker>)
# perl succeeds even if nothing matches, so grep checks each replacement in this file.
define inject
@if [ -f "$(TARGET_APP)/build.gradle.kts.$(1)" ]; then \
	grep -q "// $(2)" "$(GRADLE_FILE)" || { echo "ERROR: // $(2) not found in $(GRADLE_FILE)"; exit 1; }; \
	SNIPPET=$$(cat "$(TARGET_APP)/build.gradle.kts.$(1)") && \
	SNIPPET="$$SNIPPET" perl -i -pe 's|// $(2)|$$ENV{SNIPPET}|' "$(GRADLE_FILE)" && \
	echo "Injected build.gradle.kts.$(1) at // $(2)"; \
fi
endef

.PHONY: build build-all install install-all uninstall uninstall-all clean clean-all

build: $(BUILD_DIR) $(DIST_DIR)
	@[ -n "$(TARGET_APP)" ] || { echo "ERROR: TARGET_APP is required. Usage: make build TARGET_APP=<name>"; exit 1; }

	@# The clone is patched in place below, so another commit replaces everything in it.
	@[ -d "$(BUILD_DIR)/.git" ] || git clone $(REPO_URL) $(BUILD_DIR)
	@if [ "$$(git -C "$(BUILD_DIR)" rev-parse HEAD)" != "$(REPO_COMMIT)" ]; then \
		git -C "$(BUILD_DIR)" cat-file -e "$(REPO_COMMIT)^{commit}" 2>/dev/null || git -C "$(BUILD_DIR)" fetch --quiet origin; \
		git -C "$(BUILD_DIR)" reset --quiet --hard "$(REPO_COMMIT)" && git -C "$(BUILD_DIR)" clean --quiet -ffdx; \
	fi
	@echo "Base app: $(REPO_URL) @ $$(git -C "$(BUILD_DIR)" rev-parse --short HEAD)"

	@# Reset tracked base-app files and overlays while keeping Gradle/CMake build outputs intact.
	@git -C "$(BUILD_DIR)" checkout --quiet -- .
	@rm -rf "$(BUILD_DIR)/app/cpp" \
		"$(BUILD_DIR)/app/src/main/jniLibs" \
		"$(BUILD_DIR)/app/src/main/java/org/owasp/mastestapp/FrookyGadgetInitProvider.kt"

	@perl -i -pe 's|applicationId = "org.owasp.mastestapp"|applicationId = "$(APP_ID)"|' \
		"$(GRADLE_FILE)"
	@grep -q 'applicationId = "$(APP_ID)"' "$(GRADLE_FILE)" || { echo "ERROR: applicationId org.owasp.mastestapp not found in $(GRADLE_FILE)"; exit 1; }
	@echo "Set applicationId to $(APP_ID)"

	@cp -f "$(TARGET_APP)/MastgTest.kt" \
		"$(BUILD_DIR)/app/src/main/java/org/owasp/mastestapp/MastgTest.kt" && \
		echo "Copied MastgTest.kt"

	$(call inject,plugins,ADD_PLUGINS_HERE)
	$(call inject,build,ADD_BUILD_HERE)
	$(call inject,android,ADD_ANDROID_HERE)
	$(call inject,sections,ADD_SECTIONS_HERE)
	$(call inject,libs,ADD_LIBS_HERE)

	@if [ -f "$(TARGET_APP)/AndroidManifest.xml" ]; then \
		cp "$(TARGET_APP)/AndroidManifest.xml" "$(BUILD_DIR)/app/src/main/AndroidManifest.xml" && \
		echo "Replaced AndroidManifest.xml"; \
	fi

	@if [ -d "$(TARGET_APP)/cpp" ]; then \
		mkdir -p "$(BUILD_DIR)/app/cpp" && cp -R "$(TARGET_APP)/cpp/." "$(BUILD_DIR)/app/cpp/" && \
		echo "Copied native source code folder."; \
	fi

	@perl -i -pe "s|<string name=\"app_name\">MASTestApp</string>|<string name=\"app_name\">frooky: $(TARGET_APP)</string>|" \
		"$(BUILD_DIR)/app/src/main/res/values/strings.xml"
	@grep -q "frooky: $(TARGET_APP)" "$(BUILD_DIR)/app/src/main/res/values/strings.xml" || { echo "ERROR: app_name MASTestApp not found in $(BUILD_DIR)/app/src/main/res/values/strings.xml"; exit 1; }
	@echo "Replaced app_name in strings.xml"

	@if [ "$(GADGET)" = "1" ]; then \
		python3 "$(PREPARE_SCRIPT)" stage-gadget \
			--build-dir "$(BUILD_DIR)" \
			--address "$(GADGET_ADDRESS)" \
			--port "$(GADGET_PORT)" \
			$(if $(FRIDA_VERSION),--frida-version "$(FRIDA_VERSION)"); \
	fi

	cd $(BUILD_DIR) && JAVA_HOME="$(JAVA_HOME)" ./gradlew assemble$(BUILD_TYPE)
	mv $(APK_SRC) $(APK_DST)
	@echo "APK available at: $(APK_DST)"

build-all:
	@for app in $(ALL_APPS); do \
		echo "=== Building $$app ==="; \
		$(MAKE) build TARGET_APP=$$app || exit 1; \
	done

install:
	@[ -n "$(TARGET_APP)" ] || { echo "ERROR: TARGET_APP is required. Usage: make install TARGET_APP=<name> where <name> is the folder name the MAS DEMO compatible test app is."; exit 1; }
	adb install -r "$(APK_DST)"

install-all:
	@for app in $(ALL_APPS); do \
		echo "=== Installing $$app ==="; \
		$(MAKE) install TARGET_APP=$$app || exit 1; \
	done

uninstall:
	@[ -n "$(TARGET_APP)" ] || { echo "ERROR: TARGET_APP is required. Usage: make uninstall TARGET_APP=<name> where <name> is the folder name the MAS DEMO compatible test app is."; exit 1; }
	adb uninstall "$(APP_ID)"

uninstall-all:
	@for app in $(ALL_APPS); do \
		echo "=== Uninstalling $$app ==="; \
		$(MAKE) uninstall TARGET_APP=$$app || exit 1; \
	done

clean:
	@[ -n "$(TARGET_APP)" ] || { echo "ERROR: TARGET_APP is required. Usage: make clean TARGET_APP=<name> where <name> is the folder name the MAS DEMO compatible test app is."; exit 1; }
	rm -rf $(BUILD_DIR)

clean-all:
	@for app in $(ALL_APPS); do \
		echo "=== Cleaning $$app ==="; \
		$(MAKE) clean TARGET_APP=$$app || exit 1; \
	done
	rm -rf $(DIST_DIR)

$(BUILD_DIR):
	mkdir -p $(BUILD_DIR)

$(DIST_DIR):
	mkdir -p $(DIST_DIR)
