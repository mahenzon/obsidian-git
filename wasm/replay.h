static int replay(git_oid *target, git_commit *local, git_commit *up) {
    git_annotated_commit *branch, *onto;
    git_rebase *rb;
    git_rebase_operation *step;
    git_rebase_options options;
    OK(git_rebase_options_init(&options, GIT_REBASE_OPTIONS_VERSION));
    options.inmemory = 1;
    OK(git_annotated_commit_lookup(&branch, repo, git_commit_id(local)));
    OK(git_annotated_commit_lookup(&onto, repo, git_commit_id(up)));

    OK(git_rebase_init(&rb, repo, branch, onto, NULL, &options));
    // Refuse to flatten local merges or silently drop commits.
    const git_oid *cursor = git_commit_id(local);
    git_commit *parent = NULL;
    for (size_t i = git_rebase_operation_entrycount(rb); i > 0; i--) {
        git_rebase_operation *op = git_rebase_operation_byindex(rb, i - 1);
        CHECK(op && git_oid_equal(&op->id, cursor));
        git_commit_free(parent);
        OK(git_commit_lookup(&parent, repo, &op->id));
        CHECK(git_commit_parentcount(parent) == 1);
        cursor = git_commit_parent_id(parent, 0);
    }
    CHECK(git_oid_equal(cursor, git_commit_id(up)) ||
          git_graph_descendant_of(repo, git_commit_id(up), cursor) == 1);
    git_commit_free(parent);
    int ret = 3, rc, count = 0;
    *target = *git_commit_id(up);
    while ((rc = git_rebase_next(&step, rb)) != GIT_ITEROVER) {
        OK(rc);
        CHECK(step->type == GIT_REBASE_OPERATION_PICK);
        git_index *idx;
        OK(git_rebase_inmemory_index(&idx, rb));
        int conflict = git_index_has_conflicts(idx);
        git_index_free(idx);
        if (conflict) {
            ret = 4;
            break;
        }
        OK(git_rebase_commit(target, rb, NULL, sig, NULL, NULL));
        count++;
    }
    if (ret == 3) {
        CHECK(count > 0);
        OK(git_rebase_finish(rb, sig));
    } else {
        OK(git_rebase_abort(rb));
    }
    git_rebase_free(rb);
    git_annotated_commit_free(branch);
    git_annotated_commit_free(onto);
    return ret;
}
