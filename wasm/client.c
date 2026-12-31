// Private repository in MEMFS. Never check out a file here. The host owns
// path validation, preimages, write ordering and the durable journal.
#include "transport.h"

static git_repository *repo;
static git_index *idx;
static git_commit *head;
static git_signature *sig;
static int accepted;
static const char *destination;

static int check_push(const char *ref, const char *error, void *payload) {
    (void)payload;
    if (error || strcmp(ref, destination))
        return -1;
    accepted = 1;
    return 0;
}

static int get_commit(git_commit **out, const char *ref) {
    git_oid id;
    OK(git_reference_name_to_id(&id, repo, ref));
    OK(git_commit_lookup(out, repo, &id));
    return 0;
}

#include "replay.h"

EM_JS(void, entry, (const char *name, const char *oid),
      { globalThis.indexEntries.set(UTF8ToString(name), UTF8ToString(oid)); });
EM_JS(void, staged, (const char *name, int code),
      { globalThis.stagedFiles.set(UTF8ToString(name), String.fromCharCode(code)); });
EM_JS(void, checkout, (const char *name, int old, const void *ptr, size_t size), {
    const path = UTF8ToString(name);
    const bytes = ptr ? HEAPU8.slice(ptr, ptr + size).buffer : null;
    if (old)
        globalThis.preimages.set(path, bytes);
    else
        globalThis.updates.set(path, bytes);
});
EM_JS(void, hashed, (const char *oid), { globalThis.blobId = UTF8ToString(oid); });

static int inspect_index(int paths) {
    git_tree *tree;
    git_diff *diff;
    OK(git_commit_tree(&tree, head));
    OK(git_diff_tree_to_index(&diff, repo, tree, idx, NULL));
    for (size_t i = 0; i < git_diff_num_deltas(diff); i++) {
        const git_diff_delta *d = git_diff_get_delta(diff, i);
        staged(d->new_file.path, git_diff_status_char(d->status));
    }
    git_diff_free(diff);
    git_tree_free(tree);
    if (!paths)
        return 0;
    for (size_t i = 0; i < git_index_entrycount(idx); i++) {
        const git_index_entry *item = git_index_get_byindex(idx, i);
        CHECK(item->mode == GIT_FILEMODE_BLOB || item->mode == GIT_FILEMODE_BLOB_EXECUTABLE);
        CHECK(!(item->flags & (GIT_INDEX_ENTRY_VALID | GIT_INDEX_ENTRY_EXTENDED)));
        entry(item->path, git_oid_tostr_s(&item->id));
    }
    return 0;
}

static int record(git_oid *id, git_index *index, git_commit *other, const char *message) {
    git_oid tree_id;
    git_tree *tree;
    const git_commit *parents[] = {head, other};
    OK(git_index_write_tree_to(&tree_id, index, repo));
    OK(git_tree_lookup(&tree, repo, &tree_id));
    OK(git_commit_create(id, repo, other ? NULL : "HEAD", sig, sig, NULL, message, tree,
                         other ? 2 : 1, parents));
    git_tree_free(tree);
    return 0;
}

static int emit_blob(const git_diff_file *file, int old) {
    if (!file->mode) {
        checkout(file->path, old, NULL, 0);
        return 0;
    }
    CHECK(file->mode == GIT_FILEMODE_BLOB || file->mode == GIT_FILEMODE_BLOB_EXECUTABLE);
    git_blob *blob;
    OK(git_blob_lookup(&blob, repo, &file->id));
    git_object_size_t n = git_blob_rawsize(blob);
    CHECK(n <= 16777216);
    checkout(file->path, old, n ? git_blob_rawcontent(blob) : "", n);
    git_blob_free(blob);
    return 0;
}

static int diff_to(git_commit *next, int emit) {
    git_tree *from, *to;
    git_diff *diff;
    OK(git_commit_tree(&from, head));
    OK(git_commit_tree(&to, next));
    OK(git_diff_tree_to_tree(&diff, repo, from, to, NULL));
    int n = (int)git_diff_num_deltas(diff);
    if (emit) {
        for (int i = 0; i < n; i++) {
            const git_diff_delta *d = git_diff_get_delta(diff, i);
            OK(emit_blob(&d->old_file, 1));
            OK(emit_blob(&d->new_file, 0));
        }
    }
    git_diff_free(diff);
    git_tree_free(from);
    git_tree_free(to);
    return n;
}

static int integrate(int rebase) {
    git_commit *up;
    git_oid target;
    OK(get_commit(&up, "refs/remotes/origin/main"));
    const git_oid *a = git_commit_id(head), *b = git_commit_id(up);
    int ahead = git_graph_descendant_of(repo, a, b),
        behind = git_graph_descendant_of(repo, b, a);
    OK(ahead);
    OK(behind);
    int ret = 0;
    if (!git_oid_equal(a, b) && !ahead) {
        git_oid base, stage;
        OK(git_merge_base(&base, repo, a, b));
        OK(git_index_write_tree(&stage, idx));
        CHECK(git_oid_equal(&stage, git_commit_tree_id(head)));
        if (behind) {
            target = *b;
            ret = 1;
        } else if (rebase) {
            ret = replay(&target, head, up);
            OK(ret);
        } else {
            git_index *merged;
            OK(git_merge_commits(&merged, repo, head, up, NULL));
            if (git_index_has_conflicts(merged))
                ret = 4;
            else {
                OK(record(&target, merged, up, "Merge upstream"));
                ret = 2;
            }
            git_index_free(merged);
        }
        if (ret > 0 && ret < 4) {
            git_commit *next;
            OK(git_commit_lookup(&next, repo, &target));
            OK(diff_to(next, 1));
            OK(git_reset(repo, (git_object *)next, GIT_RESET_MIXED, NULL));
            git_commit_free(next);
        }
    }
    git_commit_free(up);
    return ret;
}

// Explicit refspecs map a single real upstream to the worker's private names.
static int transfer(int push, const char *branch) {
    git_remote *remote;
    git_commit *up;
    char spec[1024];
    CHECK(strlen(branch) < 900);
    OK(git_remote_lookup(&remote, repo, "origin"));
    char *item = spec;
    git_strarray refs = {&item, 1};
    int count = 0;
    if (!push) {
        git_fetch_options o;
        OK(git_fetch_options_init(&o, GIT_FETCH_OPTIONS_VERSION));
        o.callbacks.transport = transport;
        o.download_tags = GIT_REMOTE_DOWNLOAD_TAGS_NONE;
        snprintf(spec, sizeof(spec), "+%s:refs/remotes/origin/main", branch);
        OK(git_remote_fetch(remote, &refs, &o, NULL));
    } else {
        OK(get_commit(&up, "refs/remotes/origin/main"));
        if (!git_oid_equal(git_commit_id(up), git_commit_id(head))) {
            CHECK(git_graph_descendant_of(repo, git_commit_id(head), git_commit_id(up)) == 1);
            count = diff_to(up, 0);
            OK(count);
            git_push_options o;
            OK(git_push_options_init(&o, GIT_PUSH_OPTIONS_VERSION));
            o.callbacks.transport = transport;
            o.callbacks.push_update_reference = check_push;
            accepted = 0;
            destination = branch;
            snprintf(spec, sizeof(spec), "refs/heads/main:%s", branch);
            OK(git_remote_push(remote, &refs, &o));
            CHECK(accepted);
            git_reference *ref;
            OK(git_reference_create(&ref, repo, "refs/remotes/origin/main",
                                    git_commit_id(head), 1, "push"));
            git_reference_free(ref);
        }
        git_commit_free(up);
    }
    git_remote_free(remote);
    return count;
}

int run_op(int op, const char *arg, const char *extra, const void *bytes, size_t n) {
    switch (op) {
    case 13:
        return git_libgit2_init();
    case 0:
        OK(git_repository_open(&repo, "/repo"));
        OK(git_repository_index(&idx, repo));
        CHECK(!git_index_has_conflicts(idx));
        OK(get_commit(&head, "HEAD"));
        if (*arg && *extra) {
            OK(git_signature_now(&sig, arg, extra));
        }
        return 0;
    case 1:
        return inspect_index(1);
    case 14:
        return inspect_index(0);
    case 2: {
        const git_index_entry *old = git_index_get_bypath(idx, arg, 0);
        if (!old) {
            int ignored;
            OK(git_ignore_path_is_ignored(&ignored, repo, arg));
            CHECK(!ignored);
        }
        git_index_entry file = {0};
        file.path = arg;
        file.mode = old ? old->mode : GIT_FILEMODE_BLOB;
        OK(git_index_add_from_buffer(idx, &file, bytes, n));
        return 0;
    }
    case 3:
        return git_index_remove_bypath(idx, arg);
    case 4:
        return git_index_write(idx);
    case 5: {
        git_oid id;
        CHECK(sig && *arg);
        return record(&id, idx, NULL, arg);
    }
    case 6:
        return transfer(0, arg);
    case 7:
    case 8:
        CHECK(sig);
        return integrate(op == 8);
    case 9:
        return transfer(1, arg);
    case 10:
        git_signature_free(sig);
        sig = NULL;
        git_commit_free(head);
        git_index_free(idx);
        git_repository_free(repo);
        return 0;
    case 11: {
        int ignored = 0;
        OK(git_ignore_path_is_ignored(&ignored, repo, arg));
        return ignored;
    }
    case 12: {
        git_oid id;
        OK(git_odb_hash(&id, bytes, n, GIT_OBJECT_BLOB));
        hashed(git_oid_tostr_s(&id));
        return 0;
    }
    }
    return -1;
}
