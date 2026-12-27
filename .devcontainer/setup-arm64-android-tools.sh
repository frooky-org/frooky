#!/usr/bin/env bash
set -euo pipefail

# download <url> <sha256> <file>: stops if the file isn't the one that was looked at
download() {
    curl -fsSL "$1" -o "$3"
    echo "$2  $3" | sha256sum --check --quiet
}

# The checksums of the versions in the Dockerfile, as GitHub shows them next to each file. A new version needs new ones, and so
# does a file that its project has built again under the same name, as the one of the NDK can be.
declare -A BUILD_TOOLS_36_0_0=(
    [aapt2]=7512ff7e381bea6fd310b6f6e347422c8fda21e07c6e3f0162742e95eb9d7f98
    [aidl]=8c97356b8bba8f7aad44cfd408e3ee24c66a1258244b5d08af1c9249f50dd659
    [split-select]=fb7f0c3c87dbd4243d7e1277ba64ded2399389244058b6a4c969cc615360766c
    [zipalign]=e8856fb24b10095eb6e940c577ce96d89ddbfc45aa0f7eeaef1597ef68f11a12
)
NDK_R28C=971302c1f7d00bcab9479fa9e27a4d366efcbfb6514635decb054dac7fdac328

ARCH="$(uname -m)"
if [ "$ARCH" = "aarch64" ] || [ "$ARCH" = "arm64" ]; then
    if [ "$ANDROID_BUILD_TOOLS_VERSION" != "36.0.0" ] || [ "$ANDROID_NDK_RELEASE" != "r28c" ]; then
        echo "ERROR: $0 has no checksums for the build tools $ANDROID_BUILD_TOOLS_VERSION and the NDK $ANDROID_NDK_RELEASE" >&2
        exit 1
    fi

    echo "Installing ARM64 Android build tools (v${ANDROID_BUILD_TOOLS_VERSION})..."
    for tool in "${!BUILD_TOOLS_36_0_0[@]}"; do
        file="${ANDROID_SDK_ROOT}/build-tools/${ANDROID_BUILD_TOOLS_VERSION}/${tool}"
        download "https://github.com/Commit451/android-arm-build-tools/releases/download/platform-tools-${ANDROID_BUILD_TOOLS_VERSION}/${tool}" \
            "${BUILD_TOOLS_36_0_0[$tool]}" "$file"
        chmod +x "$file"
    done

    # Symlink native system CMake and Ninja into SDK directory
    mkdir -p "${ANDROID_SDK_ROOT}/cmake/${ANDROID_CMAKE_VERSION}/bin"
    ln -sf /usr/bin/cmake "${ANDROID_SDK_ROOT}/cmake/${ANDROID_CMAKE_VERSION}/bin/cmake"
    ln -sf /usr/bin/ninja "${ANDROID_SDK_ROOT}/cmake/${ANDROID_CMAKE_VERSION}/bin/ninja"

    # The NDK from sdkmanager is x86_64 only: replace it with the arm64 musl build of the same release
    # from https://github.com/HomuHomu833/android-ndk-custom, e.g. android-ndk-r28c-aarch64-linux-musl.tar.xz
    echo "Installing ARM64 Android NDK ${ANDROID_NDK_RELEASE} into ${ANDROID_NDK_HOME}..."
    NDK_ARCHIVE="android-ndk-${ANDROID_NDK_RELEASE}-aarch64-linux-musl.tar.xz"
    NDK_TAG="${ANDROID_NDK_RELEASE%%[a-z]}"   # r28c -> r28
    download "https://github.com/HomuHomu833/android-ndk-custom/releases/download/${NDK_TAG}/${NDK_ARCHIVE}" "$NDK_R28C" "/tmp/${NDK_ARCHIVE}"
    rm -rf "${ANDROID_NDK_HOME}"
    mkdir -p "${ANDROID_NDK_HOME}"
    tar -xf "/tmp/${NDK_ARCHIVE}" -C "${ANDROID_NDK_HOME}" --strip-components=1
    rm "/tmp/${NDK_ARCHIVE}"
fi
