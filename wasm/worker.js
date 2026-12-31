// The only mutable state across commands is immutable Git objects in MEMFS.
// All index/branch inputs come from fresh vault reads. A failing command
// invalidates this entire worker, including any partially executed C state.
let engine, fs, reply;
const names = [
    "opening the repository",
    "reading the index",
    "staging a file",
    "staging deletion",
    "writing the index",
    "committing",
    "fetching",
    "merging",
    "rebasing",
    "pushing",
    "closing",
    "checking ignore rules",
    "hashing",
    "starting the engine",
    "checking staged changes",
];
let ignores = [];
const objects = new Set();
const local = ".git/refs/heads/main";
const remote = ".git/refs/remotes/origin/main";
globalThis.rpc = (action, body) =>
    new Promise((resolve) => {
        reply = resolve;
        postMessage({ action, body }, [body]);
    });
function install(path, bytes, canOwn = false) {
    fs.mkdirTree(path.slice(0, path.lastIndexOf("/")) || ".");
    fs.writeFile(path, new Uint8Array(bytes), { canOwn });
}
function collect(dir) {
    for (const name of fs.readdir(dir)) {
        if (name === "." || name === "..") continue;
        const path = dir + "/" + name;
        if (objects.has(path)) continue;
        if (fs.isDir(fs.stat(path).mode)) collect(path);
        else {
            objects.add(path);
            updates.set(path, fs.readFile(path).buffer);
        }
    }
}
function run(op, arg = "", extra = "", bytes) {
    const n = bytes?.byteLength ?? 0;
    const ptr = bytes ? engine._malloc(n + 1) : 0;
    if (bytes && !ptr) throw Error("Insufficient worker memory");
    if (bytes) engine.HEAPU8.set(new Uint8Array(bytes), ptr);
    const code = engine.ccall(
        "run_op",
        "number",
        ["number", "string", "string", "number", "number"],
        [op, arg, extra, ptr, n],
        { async: op === 6 || op === 9 }
    );
    if (ptr) engine._free(ptr);
    if (code < 0)
        throw Error(
            "libgit2 failed while " +
                names[op] +
                ". Check the repository before retrying."
        );
    return code;
}
async function execute(d) {
    globalThis.indexEntries = new Map();
    globalThis.stagedFiles = new Map();
    globalThis.updates = new Map();
    globalThis.preimages = new Map();
    if (d.op === "init") {
        const encoded = atob(d.encoded);
        const view = new Uint8Array(encoded.length);
        for (let i = 0; i < encoded.length; i++)
            view[i] = encoded.charCodeAt(i);
        const stream = new Blob([view])
            .stream()
            .pipeThrough(new DecompressionStream("gzip"));
        engine = await createEngine({
            wasmBinary: await new Response(stream).arrayBuffer(),
            printErr: () => {},
        });
        run(13);
        fs = engine.FS;
        fs.mkdir("/repo");
        fs.chdir("/repo");
        fs.mkdirTree(".git/objects/pack");
        fs.mkdirTree(".git/refs/heads");
        fs.mkdirTree(".git/refs/remotes/origin");
        fs.writeFile(".git/HEAD", "ref: refs/heads/main\n");
        fs.writeFile(
            ".git/config",
            '[core]\nfilemode = false\nlogallrefupdates = false\n[remote "origin"]\nurl = https://worker.invalid/project.git\nfetch = +refs/heads/*:refs/remotes/origin/*\n'
        );
        return {};
    }
    if (d.op === "objects") {
        for (const [name, bytes] of d.files) {
            install(name, bytes, true);
            objects.add(name);
        }
        return {};
    }
    if (d.op === "hash") {
        // Hash calls are synchronous. Reuse an allocation for the batch.
        const size = Math.max(1, ...d.files.map((b) => b.byteLength));
        const ptr = engine._malloc(size);
        if (!ptr) throw Error("Insufficient worker memory");
        try {
            return {
                hashes: d.files.map((bytes) => {
                    engine.HEAPU8.set(new Uint8Array(bytes), ptr);
                    if (engine._run_op(12, 0, 0, ptr, bytes.byteLength) < 0)
                        throw Error("libgit2 failed while hashing");
                    return globalThis.blobId;
                }),
            };
        } finally {
            engine._free(ptr);
        }
    }
    install(".git/index", d.index);
    fs.writeFile(local, d.head + "\n");
    if (d.upstream) fs.writeFile(remote, d.upstream + "\n");
    else if (fs.analyzePath(remote).exists) fs.unlink(remote);
    if (d.ignores) {
        for (const path of ignores) fs.unlink(path);
        ignores = [];
        for (const [path, bytes] of d.ignores) {
            if (path.includes("/")) install(path, bytes);
            else fs.writeFile(path, new Uint8Array(bytes));
            ignores.push(path);
        }
    }
    run(0, d.name, d.email);
    let code = 0;
    const untracked = [];
    switch (d.op) {
        case "status":
            run(1);
            for (const path of d.paths)
                if (!indexEntries.has(path) && !run(11, path))
                    untracked.push(path);
            break;
        case "stage":
        case "commit":
            if (d.files) {
                for (const [path, data] of d.files)
                    run(data === null ? 3 : 2, path, "", data);
                run(4);
                updates.set(".git/index", fs.readFile(".git/index").buffer);
            }
            if (d.op === "stage") break;
            run(14);
            code = stagedFiles.size;
            if (code) run(5, d.message);
            break;
        case "fetch":
        case "pull":
            if ((await run(6, d.branch)) < 0) throw Error("Fetch failed");
            if (d.op === "pull") {
                run(14);
                if (stagedFiles.size)
                    throw Error("Commit or unstage changes before pulling");
                code = run(d.rebase ? 8 : 7);
                // No checkout was installed. Discard the worker, including
                // any in-memory replay objects, without publishing updates.
                if (code === 4) return { conflict: true };
                if (code)
                    updates.set(".git/index", fs.readFile(".git/index").buffer);
            }
            break;
        case "push":
            code = await run(9, d.branch);
            if (code < 0)
                throw Error(
                    "Push rejected or not confirmed. Fetch before retrying."
                );
            break;
        default:
            throw Error("Unknown Git operation");
    }
    run(10);
    if (d.op !== "status") {
        collect(".git/objects");
        const tip = fs.readFile(local, { encoding: "utf8" }).trim();
        if (tip !== d.head)
            updates.set(d.ref, new TextEncoder().encode(tip + "\n").buffer);
        if (d.tracking && fs.analyzePath(remote).exists) {
            const oid = fs.readFile(remote, { encoding: "utf8" }).trim();
            if (oid !== d.upstream)
                updates.set(
                    d.tracking,
                    new TextEncoder().encode(oid + "\n").buffer
                );
        }
    }
    return {
        code,
        pushed: d.op === "push" && d.upstream !== d.head,
        updates,
        preimages,
        ...(d.op === "status" ? { indexEntries, stagedFiles, untracked } : {}),
    };
}
self.onmessage = async ({ data }) => {
    if (data.reply) {
        reply(data.bytes);
        reply = undefined;
        return;
    }
    try {
        const result = await execute(data);
        result.capacity = engine.HEAPU8.byteLength;
        const binary = [
            ...(result.updates?.values() || []),
            ...(result.preimages?.values() || []),
        ].filter(Boolean);
        postMessage(result, binary);
    } catch (e) {
        postMessage({ error: e.message || "Worker stopped" });
    }
};
