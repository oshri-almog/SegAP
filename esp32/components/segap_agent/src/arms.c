#include "arms.h"
#include <pthread.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include "proto.h"
#include "relay.h"
#include "text.h"

#define DONE_KEEP_MS (5 * 60000)
#define DONE         16
#define BODY_MAX     65536      // the server drops an event with a longer one

typedef struct {
    char id[65];
    int64_t came_ms;
    int down_ms, valid_ms, n;
    bool due;
    relay_request_t call[];
} arm_t;

typedef struct { char id[65]; int sent; int64_t until_ms; } done_t;    // delivery has begun: for cancel

static pthread_mutex_t lock = PTHREAD_MUTEX_INITIALIZER;
static arm_t *held[ARMS];
static done_t *done;            // DONE entries, made with the first arm
static int done_next;
static struct { char id[65]; char *text; } events[ARM_EVENTS];      // the oldest first
static int events_n;
static int64_t heard_ms;

static void arm_free(arm_t *a) {
    if (!a) return;
    for (int i = 0; i < a->n; i++) relay_free(&a->call[i]);
    free(a);
}

static bool id_arg(const cJSON *args, const char **id, segap_why_t *why) {
    *id = ag_json_str(args, "armId");
    if (ag_id_ok(*id, 64, "._:-")) return true;
    segap_fail(why, ESP_ERR_INVALID_ARG, "armId must be 1-64 letters, digits or . _ : -");
    return false;
}

// lock held. Takes the arm out; *at (when given) tells its place.
static arm_t *take(const char *id, int *at) {
    for (int i = 0; i < ARMS; i++) if (held[i] && !strcmp(held[i]->id, id)) {
        arm_t *a = held[i];
        held[i] = NULL;
        if (at) *at = i;
        return a;
    }
    return NULL;
}

static bool absent(const cJSON *c, const char *key) {
    const cJSON *v = cJSON_GetObjectItemCaseSensitive(c, key);
    return !v || cJSON_IsNull(v);
}

// One confirm: a node.http call that this board would make now, and nothing but a confirm.
static bool read_confirm(const cJSON *c, relay_request_t *out, segap_why_t *why) {
    static const char *const no[] = { "auth", "dangerous", "bodyBlob" };
    const char *path = ag_json_str(c, "path"), *wrong = NULL;
    if (!cJSON_IsObject(c)) wrong = "it must be an object";
    else if (strcmp(ag_json_str(c, "method"), "POST")) wrong = "method must be POST";
    else if (strcmp(path, "/api/config/confirm") && strcmp(path, "/api/fwup/confirm")) wrong = "path must be /api/config/confirm or /api/fwup/confirm";
    else if (!absent(c, "body") && (!cJSON_IsString(cJSON_GetObjectItemCaseSensitive(c, "body")) || *ag_json_str(c, "body"))) wrong = "a confirm has no body";
    for (int i = 0; i < 3 && !wrong; i++) if (!absent(c, no[i])) wrong = "auth, dangerous and bodyBlob aren't allowed";
    if (wrong) return segap_fail(why, ESP_ERR_INVALID_ARG, "%s", wrong) == ESP_OK;
    cJSON *details = NULL;
    if (relay_build(c, out, why) != ESP_OK) return false;
    bool ok = out->is_signed ? relay_check(out, why, &details) == ESP_OK : segap_fail(why, ESP_ERR_INVALID_ARG, "it must carry X-HLR-Auth") == ESP_OK;
    cJSON_Delete(details);
    if (!ok) relay_free(out);
    return ok;
}

static arm_t *read_arm(const cJSON *args, int64_t now, segap_why_t *why) {
    const cJSON *list = cJSON_GetObjectItemCaseSensitive(args, "confirms"), *c;
    const char *id;
    int down, valid, n = cJSON_GetArraySize(list);
    if (!id_arg(args, &id, why) || !ag_arg_int(args, "downMs", 1000, 60000, 0, &down, why) || !ag_arg_int(args, "validMs", 1000, 120000, 0, &valid, why)) return NULL;
    if (!cJSON_IsArray(list) || n < 1 || n > ARM_CONFIRMS) {
        segap_fail(why, ESP_ERR_INVALID_ARG, "confirms must hold 1-%d entries", ARM_CONFIRMS);
        return NULL;
    }
    arm_t *a = ag_big_alloc(sizeof *a + n * sizeof a->call[0]);
    if (!a) {
        segap_fail(why, ESP_ERR_NO_MEM, "Not enough memory");
        return NULL;
    }
    memset(a, 0, sizeof *a);
    strcpy(a->id, id);
    a->came_ms = now;
    a->down_ms = down;
    a->valid_ms = valid;
    cJSON_ArrayForEach(c, list) {
        segap_why_t w = { "" };
        if (!read_confirm(c, &a->call[a->n], &w)) {
            segap_fail(why, ESP_ERR_INVALID_ARG, "confirms[%d]: %.170s", a->n, w.text);
            arm_free(a);
            return NULL;
        }
        a->n++;
    }
    return a;
}

cJSON *arms_arm(const cJSON *args, int64_t now, esp_err_t *e, segap_why_t *why) {
    arm_t *a = read_arm(args, now, why);
    if (!a) {
        *e = ESP_ERR_INVALID_ARG;
        return NULL;
    }
    cJSON *o = cJSON_CreateObject();
    cJSON_AddStringToObject(o, "armId", a->id);
    cJSON_AddNumberToObject(o, "armed", a->n);
    int at = 0;
    pthread_mutex_lock(&lock);
    arm_t *old = take(a->id, &at);
    if (!old) while (at < ARMS && held[at]) at++;
    if (at < ARMS) held[at] = a;
    if (heard_ms < now) heard_ms = now;     // this very request
    pthread_mutex_unlock(&lock);
    arm_free(old);
    if (at < ARMS) return o;
    arm_free(a);
    cJSON_Delete(o);
    *e = segap_fail(why, ESP_ERR_INVALID_STATE, "This board holds %d groups of confirms already", ARMS);
    return NULL;
}

cJSON *arms_cancel(const cJSON *args, int64_t now, esp_err_t *e, segap_why_t *why) {
    const char *id;
    if (!id_arg(args, &id, why)) {
        *e = ESP_ERR_INVALID_ARG;
        return NULL;
    }
    cJSON *o = cJSON_CreateObject();
    pthread_mutex_lock(&lock);
    arm_t *a = take(id, NULL);
    bool cancelled = a && now - a->came_ms < a->valid_ms;
    cJSON_AddBoolToObject(o, "cancelled", cancelled);
    if (!cancelled) {
        const done_t *d = NULL;
        for (int i = 0; done && i < DONE; i++) if (!strcmp(done[i].id, id) && now < done[i].until_ms) d = &done[i];
        ag_add_int(o, "delivered", d ? d->sent : 0, d != NULL);
    }
    pthread_mutex_unlock(&lock);
    arm_free(a);
    return o;
}

void arms_heard(int64_t now) {
    pthread_mutex_lock(&lock);
    heard_ms = now;
    pthread_mutex_unlock(&lock);
}

uint32_t arms_ping_ms(void) {
    int ms = 0;
    pthread_mutex_lock(&lock);
    for (int i = 0; i < ARMS; i++) if (held[i] && (!ms || held[i]->down_ms / 3 < ms)) ms = held[i]->down_ms / 3;
    pthread_mutex_unlock(&lock);
    return ms;
}

bool arms_silent(int64_t now) {
    bool any = false;
    arm_t *over[ARMS] = { 0 };
    pthread_mutex_lock(&lock);
    for (int i = 0; i < ARMS; i++) {
        arm_t *a = held[i];
        if (!a) continue;
        if (now - a->came_ms >= a->valid_ms) {
            over[i] = a;
            held[i] = NULL;
        } else if (now - heard_ms >= a->down_ms) any = a->due = true;
    }
    pthread_mutex_unlock(&lock);
    for (int i = 0; i < ARMS; i++) arm_free(over[i]);
    return any;
}

// lock held. The oldest arm that is due, now being delivered: cancel finds it in `done`.
static arm_t *next_due(int64_t now, done_t **d) {
    int at = -1;
    for (int i = 0; i < ARMS; i++) if (held[i] && held[i]->due && (at < 0 || held[i]->came_ms < held[at]->came_ms)) at = i;
    if (at < 0) return NULL;
    if (!done && !(done = calloc(DONE, sizeof *done))) return NULL;
    arm_t *a = held[at];
    held[at] = NULL;
    *d = &done[done_next++ % DONE];
    strcpy((*d)->id, a->id);
    (*d)->sent = 0;
    (*d)->until_ms = now + DONE_KEEP_MS;
    return a;
}

// Sends one confirm and notes the unit's answer. False: the rest must not be sent.
static bool deliver(const relay_request_t *call, int index, cJSON *results) {
    segap_why_t why = { "" };
    cJSON *details = NULL, *r = cJSON_CreateObject();
    esp_err_t e = ESP_OK;
    cJSON *answer = relay_send(call, 60000, &e, &why, &details);
    int status = answer ? cJSON_GetObjectItemCaseSensitive(answer, "status")->valueint : 0;
    cJSON_AddNumberToObject(r, "index", index);
    if (answer) {
        const char *body = ag_json_str(answer, "body");
        cJSON_AddNumberToObject(r, "status", status);
        if (!cJSON_GetObjectItemCaseSensitive(answer, "bodyB64")) {
            char *t = ag_big_alloc(BODY_MAX + 1);
            if (t) ag_clip(t, body, BODY_MAX);
            cJSON_AddStringToObject(r, "body", t ? t : "");
            free(t);
        }
        cJSON_AddItemToObject(r, "headers", cJSON_DetachItemFromObjectCaseSensitive(answer, "headers"));
    } else {
        cJSON_AddNullToObject(r, "status");
        cJSON *x = cJSON_AddObjectToObject(r, "error");
        cJSON_AddStringToObject(x, "code", segap_err_code(e));
        cJSON_AddStringToObject(x, "message", why.text);
    }
    cJSON_AddItemToArray(results, r);
    cJSON_Delete(answer);
    cJSON_Delete(details);
    return status >= 200 && status < 300;
}

static void event_add(const char *id, char *text, bool oldest) {
    if (!text) return;
    pthread_mutex_lock(&lock);
    for (int i = 0; i < events_n; i++) if (!strcmp(events[i].id, id)) {
        if (oldest) {                       // given back: a newer one has come meanwhile
            free(text);
            text = NULL;
            break;
        }
        free(events[i].text);
        memmove(&events[i], &events[i + 1], (--events_n - i) * sizeof events[0]);
        break;
    }
    if (text && events_n == ARM_EVENTS) {
        if (oldest) {
            free(text);
            text = NULL;
        } else {
            free(events[0].text);
            memmove(&events[0], &events[1], --events_n * sizeof events[0]);
        }
    }
    if (text) {
        int at = oldest ? 0 : events_n;
        memmove(&events[at + 1], &events[at], (events_n - at) * sizeof events[0]);
        snprintf(events[at].id, sizeof events[at].id, "%s", id);
        events[at].text = text;
        events_n++;
    }
    pthread_mutex_unlock(&lock);
}

void arms_deliver(int64_t (*now)(void)) {
    for (;;) {
        done_t *d;
        pthread_mutex_lock(&lock);
        arm_t *a = next_due(now(), &d);
        pthread_mutex_unlock(&lock);
        if (!a) return;
        segap_log(ESP_LOG_WARN, SEGAP_LOG_AGENT, "The server is silent: delivering the %d confirms of %s", a->n, a->id);
        cJSON *data = cJSON_CreateObject(), *results;
        cJSON_AddStringToObject(data, "armId", a->id);
        cJSON_AddStringToObject(data, "reason", "silent");
        results = cJSON_AddArrayToObject(data, "results");
        int sent = 0;
        // once its time is over the units would refuse the rest anyway
        for (bool go = true; go && sent < a->n && now() - a->came_ms < a->valid_ms; ) {
            pthread_mutex_lock(&lock);
            d->sent = ++sent;
            pthread_mutex_unlock(&lock);
            go = deliver(&a->call[sent - 1], sent - 1, results);
        }
        segap_log(ESP_LOG_INFO, SEGAP_LOG_AGENT, "%d of %d confirms of %s were sent", sent, a->n, a->id);
        event_add(a->id, proto_event("node.confirm.delivered", segap_time_ms(), data), false);
        arm_free(a);
    }
}

void arms_forget(void) {
    arm_t *old[ARMS];
    pthread_mutex_lock(&lock);
    memcpy(old, held, sizeof old);
    memset(held, 0, sizeof held);
    while (events_n) free(events[--events_n].text);
    pthread_mutex_unlock(&lock);
    for (int i = 0; i < ARMS; i++) arm_free(old[i]);
}

char *arms_event(void) {
    char *t = NULL;
    pthread_mutex_lock(&lock);
    if (events_n) {
        t = events[0].text;
        memmove(&events[0], &events[1], --events_n * sizeof events[0]);
    }
    pthread_mutex_unlock(&lock);
    return t;
}

void arms_event_back(char *text) {
    cJSON *o = ag_json_parse(text, strlen(text));
    char id[65];
    snprintf(id, sizeof id, "%s", ag_json_str(cJSON_GetObjectItemCaseSensitive(o, "data"), "armId"));
    cJSON_Delete(o);
    event_add(id, text, true);
}
