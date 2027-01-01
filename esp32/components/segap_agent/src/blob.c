#include "blob.h"
#include <pthread.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include "proto.h"
#include "text.h"

struct blob {
    char id[65], sha256[65];
    uint8_t *data;
    size_t size, received;
    ag_sha256_t sum;
    bool complete, dropped, used, shown;     // used: in an upload; shown: by blob_next_used()
    int users;
    int64_t last_ms;            // the last piece or use; -1 = just now
};

static pthread_mutex_t lock = PTHREAD_MUTEX_INITIALIZER;
static blob_t *held[BLOBS];

static void wipe_out(blob_t *b) {
    free(b->data);
    free(b);
}

// lock held
static bool drop(blob_t *b) {
    for (int i = 0; i < BLOBS; i++) if (b && held[i] == b) {
        held[i] = NULL;
        if (b->users) b->dropped = true;    // the upload that uses it frees it
        else wipe_out(b);
        return true;
    }
    return false;
}

static blob_t *find(const char *id) {
    for (int i = 0; i < BLOBS; i++) if (held[i] && !strcmp(held[i]->id, id)) return held[i];
    return NULL;
}

static bool id_arg(const cJSON *a, const char **id, segap_why_t *why) {
    *id = ag_json_str(a, "blobId");
    if (ag_id_ok(*id, 64, "._:-")) return true;
    segap_fail(why, ESP_ERR_INVALID_ARG, "blobId must be 1-64 letters, digits or . _ : -");
    return false;
}

typedef struct { const char *id, *sha256, *data; int size, offset, n; } piece_t;

static bool read_piece(const cJSON *a, piece_t *p, segap_why_t *why) {
    const cJSON *data = cJSON_GetObjectItemCaseSensitive(a, "data");
    if (!id_arg(a, &p->id, why) || !ag_arg_int(a, "size", 1, BLOB_SIZE_MAX, 0, &p->size, why)) return false;
    p->sha256 = ag_json_str(a, "sha256");
    if (!ag_hex_ok(p->sha256, 64)) return segap_fail(why, ESP_ERR_INVALID_ARG, "sha256 must be 64 lowercase hex digits") == ESP_OK;
    if (!ag_arg_int(a, "offset", 0, BLOB_SIZE_MAX, -1, &p->offset, why)) return false;
    long n = cJSON_IsString(data) ? ag_b64_size(data->valuestring) : -1;
    if (n < 0) return segap_fail(why, ESP_ERR_INVALID_ARG, "data must be base64") == ESP_OK;
    if (n > BLOB_PIECE_MAX) return segap_fail(why, ESP_ERR_INVALID_ARG, "data is larger than %d bytes", BLOB_PIECE_MAX) == ESP_OK;
    p->data = data->valuestring;
    p->n = n;
    return true;
}

static esp_err_t start(const piece_t *p, blob_t **out, segap_why_t *why) {
    int at = 0;
    while (at < BLOBS && held[at]) at++;
    if (at == BLOBS) return segap_fail(why, ESP_ERR_INVALID_STATE, "This board holds %d firmware images already: drop one first", BLOBS);
    blob_t *b = calloc(1, sizeof *b);
    if (b) b->data = ag_psram_alloc(p->size);
    if (!b || !b->data) {
        free(b);
        return segap_fail(why, ESP_ERR_NO_MEM, "This board has no room for an image of %d bytes right now", p->size);
    }
    strcpy(b->id, p->id);
    strcpy(b->sha256, p->sha256);
    b->size = p->size;
    ag_sha256_begin(&b->sum);
    *out = held[at] = b;
    return ESP_OK;
}

// lock held. received: what the server is told with a refusal, -1 = nothing.
static esp_err_t add(const piece_t *p, int64_t now, blob_t **out, int *received, segap_why_t *why) {
    blob_t *b = find(p->id);
    size_t have = b ? b->received : 0;
    *received = (int)have;
    if (b) b->last_ms = now;
    if (b && (b->size != (size_t)p->size || strcmp(b->sha256, p->sha256)))
        return segap_fail(why, ESP_ERR_INVALID_ARG, "This image is held with another size or SHA-256");
    if (b && b->complete) return segap_fail(why, ESP_ERR_INVALID_ARG, "This image is complete already");
    if (!p->n) return segap_fail(why, ESP_ERR_INVALID_ARG, "data is empty");
    if ((size_t)p->offset != have) return segap_fail(why, ESP_ERR_INVALID_ARG, "The next piece starts at offset %u", (unsigned)have);
    if (p->n > p->size - p->offset) return segap_fail(why, ESP_ERR_INVALID_ARG, "The piece goes past the image's size (%d bytes)", p->size);
    if (!b) {
        *received = -1;
        esp_err_t e = start(p, &b, why);
        if (e != ESP_OK) return e;
        b->last_ms = now;
    }
    ag_b64_decode(p->data, b->data + have);
    ag_sha256_add(&b->sum, b->data + have, p->n);
    b->received += p->n;
    *out = b;
    if (b->received < b->size) return ESP_OK;
    char sum[65];
    ag_sha256_end(&b->sum, sum);
    b->complete = !strcmp(sum, b->sha256);
    if (b->complete) return ESP_OK;
    drop(b);
    *received = -1;
    return segap_fail(why, ESP_ERR_INVALID_ARG, "The image's SHA-256 doesn't match: it was dropped");
}

cJSON *blob_put(const cJSON *args, int64_t now, esp_err_t *e, segap_why_t *why, cJSON **details) {
    piece_t p;
    blob_t *b;
    int received;
    if (!read_piece(args, &p, why)) {
        *e = ESP_ERR_INVALID_ARG;
        return NULL;
    }
    cJSON *o = cJSON_CreateObject();
    pthread_mutex_lock(&lock);
    *e = add(&p, now, &b, &received, why);
    if (*e == ESP_OK) {
        cJSON_AddStringToObject(o, "blobId", b->id);
        cJSON_AddNumberToObject(o, "received", b->received);
        cJSON_AddBoolToObject(o, "complete", b->complete);
    }
    pthread_mutex_unlock(&lock);
    if (*e == ESP_OK) return o;
    if (received >= 0) cJSON_AddNumberToObject(o, "received", received);
    if (received >= 0) *details = o;
    else cJSON_Delete(o);
    return NULL;
}

cJSON *blob_drop(const cJSON *args, esp_err_t *e, segap_why_t *why) {
    const char *id;
    if (!id_arg(args, &id, why)) {
        *e = ESP_ERR_INVALID_ARG;
        return NULL;
    }
    pthread_mutex_lock(&lock);
    bool dropped = drop(find(id));
    pthread_mutex_unlock(&lock);
    cJSON *o = cJSON_CreateObject();
    cJSON_AddBoolToObject(o, "dropped", dropped);
    return o;
}

void blob_sweep(int64_t now) {
    pthread_mutex_lock(&lock);
    for (int i = 0; i < BLOBS; i++) {
        blob_t *b = held[i];
        if (!b || b->users) continue;
        if (b->last_ms < 0) b->last_ms = now;
        if (now - b->last_ms >= BLOB_IDLE_MS) drop(b);
    }
    pthread_mutex_unlock(&lock);
}

void blob_forget(void) {
    pthread_mutex_lock(&lock);
    for (int i = 0; i < BLOBS; i++) drop(held[i]);
    pthread_mutex_unlock(&lock);
}

blob_t *blob_take(const char *id, segap_why_t *why) {
    pthread_mutex_lock(&lock);
    blob_t *b = find(id);
    if (!b) segap_fail(why, ESP_ERR_INVALID_ARG, "bodyBlob: this board doesn't hold that image");
    else if (!b->complete) {
        segap_fail(why, ESP_ERR_INVALID_ARG, "bodyBlob: the image isn't complete (%u of %u bytes)", (unsigned)b->received, (unsigned)b->size);
        b = NULL;
    } else {
        b->users++;
        b->used = true;
    }
    pthread_mutex_unlock(&lock);
    return b;
}

blob_t *blob_next_used(void) {
    blob_t *b = NULL;
    pthread_mutex_lock(&lock);
    for (int i = 0; i < BLOBS && !b; i++) if (held[i] && held[i]->used && !held[i]->shown) b = held[i];
    if (b) {
        b->shown = true;
        b->users++;
    }
    pthread_mutex_unlock(&lock);
    return b;
}

void blob_release(blob_t *b) {
    if (!b) return;
    pthread_mutex_lock(&lock);
    b->last_ms = -1;
    if (!--b->users && b->dropped) wipe_out(b);
    pthread_mutex_unlock(&lock);
}

const uint8_t *blob_data(const blob_t *b, size_t *size, const char **sha256) {
    *size = b->size;
    *sha256 = b->sha256;
    return b->data;
}
