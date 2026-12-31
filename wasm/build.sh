#!/bin/bash
set -eo pipefail
cd "$(dirname "$0")"
: "${SDK_DIR:?Set SDK_DIR to the Emscripten 4.0.23 SDK directory}"
export EMSDK_QUIET=1
cache_dir="${EM_CACHE:-}"
source "$SDK_DIR/emsdk_env.sh" >/dev/null
if [[ -n "$cache_dir" ]]; then export EM_CACHE="$cache_dir"; fi
build="${LIB_BUILD:-$PWD/build}"
if [[ ! -f "$build/libgit2.a" ]]; then
    : "${LIBGIT2_DIR:?Set LIBGIT2_DIR to the libgit2 1.9.4 source tree}"
    emcmake cmake -G Ninja -B "$build" -S "$LIBGIT2_DIR" -DCMAKE_BUILD_TYPE=MinSizeRel \
    "-DCMAKE_C_FLAGS=-ffile-prefix-map=\"$LIBGIT2_DIR\"=libgit2 -D__builtin_umul_overflow=__builtin_mul_overflow -D__builtin_uadd_overflow=__builtin_add_overflow" \
    -DBUILD_SHARED_LIBS=OFF -DBUILD_TESTS=OFF -DBUILD_CLI=OFF -DUSE_THREADS=OFF \
    -DUSE_SSH=OFF -DUSE_HTTPS=OFF -DUSE_NSEC=OFF -DUSE_BUNDLED_ZLIB=ON \
    -DUSE_SHA256=Builtin -DREGEX_BACKEND=regcomp -DUSE_NTLMCLIENT=OFF -DUSE_GSSAPI=OFF
    cmake --build "$build" -j 6
fi
emcc -Oz -Wall -Wextra -I"$build/include" client.c "$build/libgit2.a" -o engine.js \
    --no-entry -sMODULARIZE=1 -sEXPORT_NAME=createEngine -sSINGLE_FILE=0 \
    -sENVIRONMENT=worker -sALLOW_MEMORY_GROWTH=1 -sMAXIMUM_MEMORY=268435456 \
    -sASYNCIFY=1 -sASYNCIFY_STACK_SIZE=131072 -sSTACK_SIZE=2097152 \
    -sEXPORTED_FUNCTIONS='["_run_op","_malloc","_free"]' -sEXPORTED_RUNTIME_METHODS='["FS","ccall","HEAPU8"]'
