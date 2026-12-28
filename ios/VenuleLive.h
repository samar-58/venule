// What `VenuleLive` on a phone and `brain` on the Mac say to each other: a type, a length, and that many bytes.
// Both are little-endian 64-bit ARM and are built from the same ui package, so drawings go over as they are.
#pragma once
#include <compression.h>
#include <errno.h>
#include <netinet/in.h>
#include <netinet/tcp.h>
#include <poll.h>
#include <stdbool.h>
#include <stdint.h>
#include <stdlib.h>
#include <string.h>
#include <sys/socket.h>
#include <sys/uio.h>
#include <unistd.h>

enum { LIVE_PORT = 8741, LIVE_TOKEN = 32, LIVE_MOST = 256 << 20 };
enum {
    LiveHello = 1, LiveOpen, LiveClose, LiveEvent, LiveSnapshot, LiveSwap, // From the phone. All but the first get a LiveReturn.
    LivePresent = 32, LiveRequest, LiveElements, LiveReturn, LiveReload,   // From the Mac.
};

enum { LiveSmall = 1u << 31 }; // In a type: LZ4, after the length it had. Drawings get to a third, which Wi-Fi needs at 60 in a second.

typedef struct { uint32_t type, length; } LiveHead;
typedef struct { uint64_t handle, now; uint32_t kind, mods; int32_t a, b; uint32_t calm, length; } LiveStep;
typedef struct { uint64_t value; int32_t trap; uint32_t length; } LiveAnswer; // Then what went wrong, or the snapshot.
typedef struct { uint64_t handle, flags, sidebar; uint32_t counts[9], pad; } LiveFrame;
typedef struct { uint64_t handle; uint32_t request, service, args, body; } LiveAsk;

static inline bool liveReadAll(int fd, void *into, size_t length) {
    for (uint8_t *at = into; length;) {
        ssize_t got = recv(fd, at, length, 0);
        if (got < 0 && errno == EINTR) continue;
        if (got <= 0) return false; // Closed, broken, or longer than SO_RCVTIMEO.
        at += got; length -= (size_t)got;
    }
    return true;
}

/// Sends the parts as one message, in as few packets as they fit in.
static inline bool liveSend(int fd, uint32_t type, const struct iovec *parts, int count) {
    LiveHead head = { type, 0 };
    struct iovec all[16] = { { &head, sizeof head } };
    if (fd < 0 || count > 15) return false;
    size_t left = sizeof head;
    for (int i = 0; i < count; i++) { all[i + 1] = parts[i]; left += parts[i].iov_len; }
    if (left - sizeof head > LIVE_MOST) return false;
    head.length = (uint32_t)(left - sizeof head);
    struct iovec *at = all, *end = all + count + 1;
    while (left) {
        ssize_t sent = writev(fd, at, (int)(end - at));
        if (sent < 0 && errno == EINTR) continue;
        if (sent <= 0) return false;
        left -= (size_t)sent;
        while (at < end && (size_t)sent >= at->iov_len) { sent -= (ssize_t)at->iov_len; at++; }
        if (at < end) { at->iov_base = (uint8_t *)at->iov_base + sent; at->iov_len -= (size_t)sent; }
    }
    return true;
}

/// One message in memory that is used again for the next. It starts at a multiple of 16, as drawings need.
typedef struct { uint8_t *bytes; size_t room; LiveHead head; } LiveMessage;
static inline bool liveRoom(LiveMessage *in, size_t length) {
    if (length + 16 <= in->room) return true;
    free(in->bytes);
    in->room = ((length + 16) * 2 + 15) & ~(size_t)15;
    in->bytes = aligned_alloc(16, in->room);
    if (!in->bytes) in->room = 0;
    return in->bytes != NULL;
}
static inline bool liveReceive(int fd, LiveMessage *in) {
    static LiveMessage small;
    if (fd < 0 || !liveReadAll(fd, &in->head, sizeof in->head) || in->head.length > LIVE_MOST) return false;
    if (!(in->head.type & LiveSmall)) return liveRoom(in, in->head.length) && liveReadAll(fd, in->bytes, in->head.length);
    uint32_t length;
    if (in->head.length < sizeof length || !liveReadAll(fd, &length, sizeof length) || length > LIVE_MOST) return false;
    size_t left = in->head.length - sizeof length;
    if (!liveRoom(&small, left) || !liveReadAll(fd, small.bytes, left) || !liveRoom(in, length)) return false;
    in->head = (LiveHead){ in->head.type & ~LiveSmall, length };
    return compression_decode_buffer(in->bytes, length, small.bytes, left, NULL, COMPRESSION_LZ4) == length;
}

/// `liveSend` for much at once.
static inline bool liveSendSmall(int fd, uint32_t type, const struct iovec *parts, int count) {
    static LiveMessage all, small;
    size_t length = 0, at = 0;
    for (int i = 0; i < count; i++) length += parts[i].iov_len;
    if (length < 4096 || length > LIVE_MOST) return liveSend(fd, type, parts, count);
    if (!liveRoom(&all, length) || !liveRoom(&small, length)) return false;
    for (int i = 0; i < count; i++) if (parts[i].iov_len) { memcpy(all.bytes + at, parts[i].iov_base, parts[i].iov_len); at += parts[i].iov_len; }
    size_t less = compression_encode_buffer(small.bytes, length, all.bytes, length, NULL, COMPRESSION_LZ4);
    if (!less) return liveSend(fd, type, parts, count); // It wouldn't be smaller.
    uint32_t was = (uint32_t)length;
    return liveSend(fd, type | LiveSmall, (struct iovec[]){ { &was, sizeof was }, { small.bytes, less } }, 2);
}

static inline void liveTune(int fd, int seconds) {
    int on = 1;
    struct timeval wait = { .tv_sec = seconds };
    setsockopt(fd, IPPROTO_TCP, TCP_NODELAY, &on, sizeof on); // Events are small, and somebody waits for each.
    setsockopt(fd, SOL_SOCKET, SO_NOSIGPIPE, &on, sizeof on);
    if (seconds) setsockopt(fd, SOL_SOCKET, SO_RCVTIMEO, &wait, sizeof wait);
}
