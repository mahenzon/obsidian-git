// Test-only, single clean synthetic repository, SHA-1, main, one HTTP remote.
#include <git2.h>
#include <git2/sys/transport.h>
#include <emscripten.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#define OK(call) do { int e_=(call); if(e_<0){ const git_error *e=git_error_last(); \
    fprintf(stderr,"%s: %d %s\n",#call,e_,e?e->message:"libgit2 error");return -1;} } while(0)
#define CHECK(x) do { if(!(x)){fprintf(stderr,"failed: %s\n",#x);return -1;} } while(0)

typedef struct {
    git_smart_subtransport_stream stream;
    int action;
    unsigned char *request,*response;
    size_t sent,total,offset;
} channel;

// The lab host provides the simulated peer. No credentials or external requests.
EM_ASYNC_JS(int, exchange, (int action, const unsigned char *src, size_t size, unsigned char **dst), {
    try {
        const bytes = await globalThis.rpc(action,HEAPU8.slice(src,src+size).buffer);
        const p = _malloc(bytes.byteLength+1);
        if(!p) return -1;
        HEAPU8.set(new Uint8Array(bytes),p);
        HEAPU32[dst>>2]=p;
        return bytes.byteLength;
    } catch (e) { console.error(String(e));return -1; }
});
static int rd(git_smart_subtransport_stream *st,char *out,size_t cap,size_t *n){
    channel *s=(channel*)st;
    if(!s->response){
        int len=exchange(s->action,s->request,s->sent,&s->response);
        CHECK(len>=0);
        s->total=len;
    }
    *n=s->total-s->offset;
    if(*n>cap) *n=cap;
    memcpy(out,s->response+s->offset,*n);s->offset+=*n;
    return 0;
}
static int wr(git_smart_subtransport_stream *st,const char *in,size_t n){
    channel *s=(channel*)st;
    if(!n)return 0;
    CHECK(!s->response && n<=16777216-s->sent);
    unsigned char *p=realloc(s->request,s->sent+n);
    CHECK(p);
    s->request=p;memcpy(p+s->sent,in,n);s->sent+=n;
    return 0;
}
static void release(git_smart_subtransport_stream *st){
    channel *s=(channel*)st;
    free(s->request);free(s->response);free(s);
}
static int action(git_smart_subtransport_stream **out,git_smart_subtransport *sub,
                  const char *url,git_smart_service_t which){
    (void)url;
    channel *s=calloc(1,sizeof(*s)); CHECK(s);
    s->action=which;
    s->stream=(git_smart_subtransport_stream){sub,rd,wr,release};
    *out=&s->stream;
    return 0;
}
static int close_sub(git_smart_subtransport *sub){(void)sub;return 0;}
static void drop_sub(git_smart_subtransport *sub){free(sub);}
static int make(git_smart_subtransport **out,git_transport *owner,void *payload){
    (void)owner;(void)payload;
    git_smart_subtransport *s=calloc(1,sizeof(*s));CHECK(s);
    *s=(git_smart_subtransport){action,close_sub,drop_sub};
    *out=s;return 0;
}
static int transport(git_transport **out,git_remote *owner,void *payload){
    (void)payload;
    git_smart_subtransport_definition d={make,1,NULL};
    return git_transport_smart(out,owner,&d);
}
static int accepted;
static int check_push(const char *ref,const char *msg,void *payload){
    (void)payload;
    if(msg){fprintf(stderr,"rejected: %s\n",msg);return -1;}
    accepted=!strcmp(ref,"refs/heads/main");return 0;
}
static git_repository *repo;
static git_remote *remote;
static int get_commit(git_commit **out,const char *ref){
    git_oid id;
    OK(git_reference_name_to_id(&id,repo,ref));
    OK(git_commit_lookup(out,repo,&id));
    return 0;
}
static int record(git_oid *id,git_index *idx,git_commit *local,git_commit *other,
                  const char *message,const char *ref){
    git_signature *sig;git_oid tree_id;git_tree *tree;
    const git_commit *parents[]={local,other};
    OK(git_signature_now(&sig,"Bench","bench@example.invalid"));
    OK(git_index_write_tree_to(&tree_id,idx,repo));
    OK(git_tree_lookup(&tree,repo,&tree_id));
    OK(git_commit_create(id,repo,ref,sig,sig,NULL,message,tree,other?2:1,parents));
    git_tree_free(tree);git_signature_free(sig);return 0;
}
static int replay(git_oid *target,git_commit *local,git_commit *up){
    git_annotated_commit *branch,*onto;
    git_rebase *rb;git_signature *sig;git_rebase_operation *step;
    git_rebase_options options;
    OK(git_rebase_options_init(&options,GIT_REBASE_OPTIONS_VERSION));
    options.inmemory=1;
    OK(git_annotated_commit_lookup(&branch,repo,git_commit_id(local)));
    OK(git_annotated_commit_lookup(&onto,repo,git_commit_id(up)));
    OK(git_signature_now(&sig,"Bench","bench@example.invalid"));
    OK(git_rebase_init(&rb,repo,branch,onto,NULL,&options));
    int ret=3,rc,count=0;
    *target=*git_commit_id(up);
    while((rc=git_rebase_next(&step,rb))!=GIT_ITEROVER){
        OK(rc);CHECK(step->type==GIT_REBASE_OPERATION_PICK);
        git_index *idx;
        OK(git_rebase_inmemory_index(&idx,rb));
        int conflict=git_index_has_conflicts(idx);
        git_index_free(idx);
        if(conflict){ret=4;break;}
        OK(git_rebase_commit(target,rb,NULL,sig,NULL,NULL));count++;
    }
    if(ret==3){CHECK(count>0);OK(git_rebase_finish(rb,sig));}
    else {OK(git_rebase_abort(rb));}
    git_rebase_free(rb);git_signature_free(sig);
    git_annotated_commit_free(branch);git_annotated_commit_free(onto);return ret;
}
EM_JS(void, note_checkout, (const char *name), { globalThis.changed.push(UTF8ToString(name)); });
static int integrate(int rebase){
    git_commit *local,*up;git_oid target;int ret=0;
    OK(get_commit(&local,"HEAD"));
    OK(get_commit(&up,"refs/remotes/origin/main"));
    const git_oid *a=git_commit_id(local), *b=git_commit_id(up);
    int ahead=git_graph_descendant_of(repo,a,b),behind=git_graph_descendant_of(repo,b,a);
    OK(ahead);OK(behind);
    if(git_oid_equal(a,b)||ahead) ret=0;
    else if(behind){target=*b;ret=1;}
    else if(rebase){ret=replay(&target,local,up);OK(ret);}
    else {
        git_index *idx;
        OK(git_merge_commits(&idx,repo,local,up,NULL));
        if(git_index_has_conflicts(idx)) ret=4;
        else {OK(record(&target,idx,local,up,"Merge origin/main",NULL));ret=2;}
        git_index_free(idx);
    }
    if(ret>0 && ret<4){
        git_commit *next;
        OK(git_commit_lookup(&next,repo,&target));
        git_tree *from,*to;git_diff *diff;
        OK(git_commit_tree(&from,local));OK(git_commit_tree(&to,next));
        OK(git_diff_tree_to_tree(&diff,repo,from,to,NULL));
        for(size_t i=0;i<git_diff_num_deltas(diff);i++){
            const git_diff_delta *d=git_diff_get_delta(diff,i);
            CHECK(d->status==GIT_DELTA_MODIFIED);
            note_checkout(d->new_file.path);
        }
        git_diff_free(diff);git_tree_free(from);git_tree_free(to);
        // Only on a disposable, verified-clean MEMFS fixture. Never the live vault.
        OK(git_reset(repo,(git_object*)next,GIT_RESET_HARD,NULL));
        git_commit_free(next);
    }
    git_commit_free(local);git_commit_free(up);return ret;
}
int run_op(int op,const char *arg){
    if(op==0){
        OK(git_libgit2_init()); OK(git_repository_open(&repo,"/fixture"));
        OK(git_remote_lookup(&remote,repo,"origin"));
        git_index *idx;git_oid id;git_commit *head;
        OK(git_repository_index(&idx,repo));OK(git_index_clear(idx));
        OK(git_index_add_all(idx,NULL,GIT_INDEX_ADD_DEFAULT,NULL,NULL));
        OK(git_index_write_tree(&id,idx));OK(get_commit(&head,"HEAD"));
        CHECK(git_oid_equal(&id,git_commit_tree_id(head)));
        OK(git_index_write(idx));git_index_free(idx);git_commit_free(head);
        return 0;
    }
    if(op==1){
        git_status_options o;
        OK(git_status_options_init(&o,GIT_STATUS_OPTIONS_VERSION));
        o.flags=GIT_STATUS_OPT_INCLUDE_UNTRACKED|GIT_STATUS_OPT_RECURSE_UNTRACKED_DIRS;
        git_status_list *list;OK(git_status_list_new(&list,repo,&o));
        int n=(int)git_status_list_entrycount(list);
        if(n){
            const git_status_entry *e=git_status_byindex(list,0);
            CHECK(n==1 && e->status==GIT_STATUS_WT_MODIFIED && e->index_to_workdir);
            CHECK(!strcmp(e->index_to_workdir->new_file.path,arg));
        }
        git_status_list_free(list);return n;
    }
    if(op==2){
        git_index *idx;OK(git_repository_index(&idx,repo));
        OK(git_index_add_bypath(idx,arg));OK(git_index_write(idx));
        git_index_free(idx);return 0;
    }
    if(op==3){
        git_index *idx;git_commit *head;git_oid id;
        OK(git_repository_index(&idx,repo));OK(get_commit(&head,"HEAD"));
        OK(record(&id,idx,head,NULL,arg,"HEAD"));
        git_commit_free(head);git_index_free(idx);return 0;
    }
    if(op==4){
        git_fetch_options o;OK(git_fetch_options_init(&o,GIT_FETCH_OPTIONS_VERSION));
        o.callbacks.transport=transport;
        OK(git_remote_fetch(remote,NULL,&o,NULL));return 0;
    }
    if(op==5 || op==6)return integrate(op==6);
    if(op==7){
        git_push_options o;OK(git_push_options_init(&o,GIT_PUSH_OPTIONS_VERSION));
        o.callbacks.transport=transport;o.callbacks.push_update_reference=check_push;
        accepted=0;
        char *ref="refs/heads/main:refs/heads/main";git_strarray refs={&ref,1};
        OK(git_remote_push(remote,&refs,&o));CHECK(accepted);return 0;
    }
    return -1;
}
