#include <emscripten.h>
#include <git2.h>
#include <git2/sys/transport.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#define OK(call)                                                                             \
    do {                                                                                     \
        int e_ = (call);                                                                     \
        if (e_ < 0) {                                                                        \
            const git_error *e = git_error_last();                                           \
            fprintf(stderr, "%s: %d %s\n", #call, e_, e ? e->message : "libgit2 error");     \
            return -1;                                                                       \
        }                                                                                    \
    } while (0)
#define CHECK(x)                                                                             \
    do {                                                                                     \
        if (!(x)) {                                                                          \
            fprintf(stderr, "failed: %s\n", #x);                                             \
            return -1;                                                                       \
        }                                                                                    \
    } while (0)

typedef struct {
    git_smart_subtransport_stream stream;
    int action;
    unsigned char *request, *response;
    size_t sent, total, offset, capacity;
} channel;

// Only the host knows the remote URL and credentials.
EM_ASYNC_JS(int, exchange,
            (int action, const unsigned char *src, size_t size, unsigned char **dst), {
                try {
                    const bytes =
                        await globalThis.rpc(action, HEAPU8.slice(src, src + size).buffer);
                    const p = _malloc(bytes.byteLength + 1);
                    if (!p)
                        return -1;
                    HEAPU8.set(new Uint8Array(bytes), p);
                    HEAPU32[dst >> 2] = p;
                    return bytes.byteLength;
                } catch (e) {
                    return -1;
                }
            });
static int rd(git_smart_subtransport_stream *st, char *out, size_t cap, size_t *n) {
    channel *s = (channel *)st;
    if (!s->response) {
        int len = exchange(s->action, s->request, s->sent, &s->response);
        CHECK(len >= 0);
        s->total = len;
    }
    *n = s->total - s->offset;
    if (*n > cap)
        *n = cap;
    memcpy(out, s->response + s->offset, *n);
    s->offset += *n;
    return 0;
}
static int wr(git_smart_subtransport_stream *st, const char *in, size_t n) {
    channel *s = (channel *)st;
    if (!n)
        return 0;
    CHECK(!s->response && n <= 16777216 - s->sent);
    if (s->sent + n > s->capacity) {
        size_t cap = s->capacity ? 2 * s->capacity : 8192;
        if (cap < s->sent + n)
            cap = s->sent + n;
        unsigned char *p = realloc(s->request, cap);
        CHECK(p);
        s->request = p;
        s->capacity = cap;
    }
    memcpy(s->request + s->sent, in, n);
    s->sent += n;
    return 0;
}
static void release(git_smart_subtransport_stream *st) {
    channel *s = (channel *)st;
    free(s->request);
    free(s->response);
    free(s);
}
static int action(git_smart_subtransport_stream **out, git_smart_subtransport *sub,
                  const char *url, git_smart_service_t which) {
    (void)url;
    channel *s = calloc(1, sizeof(*s));
    CHECK(s);
    s->action = which;
    s->stream = (git_smart_subtransport_stream){sub, rd, wr, release};
    *out = &s->stream;
    return 0;
}
static int close_sub(git_smart_subtransport *sub) {
    (void)sub;
    return 0;
}
static void drop_sub(git_smart_subtransport *sub) { free(sub); }
static int make(git_smart_subtransport **out, git_transport *owner, void *payload) {
    (void)owner;
    (void)payload;
    git_smart_subtransport *s = calloc(1, sizeof(*s));
    CHECK(s);
    *s = (git_smart_subtransport){action, close_sub, drop_sub};
    *out = s;
    return 0;
}
static int transport(git_transport **out, git_remote *owner, void *payload) {
    (void)payload;
    git_smart_subtransport_definition d = {make, 1, NULL};
    return git_transport_smart(out, owner, &d);
}
