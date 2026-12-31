// Appended directly to the emcc factory. The worker has no JS Git dependency.
let instance,
    F,
    replies,
    errors = [];
const seen = new Map();
globalThis.changed = [];
globalThis.rpc = (action, body) =>
    new Promise((resolve, reject) => {
        replies = { resolve, reject };
        postMessage({ action, body }, [body]);
    });
function install(files) {
    for (const [path, bytes] of files) {
        const n = path.lastIndexOf("/");
        if (n >= 0) F.mkdirTree(path.slice(0, n));
        F.writeFile(path, new Uint8Array(bytes));
        F.chmod(path, 0o644);
    }
}
function delta() {
    const result = [];
    // Only for the disposable fixture, no deleted files or ref changes other than main.
    function scan(dir) {
        for (const name of F.readdir(dir)) {
            if (name === "." || name === "..") continue;
            const path = dir + "/" + name;
            if (F.isDir(F.stat(path).mode)) {
                scan(path);
                continue;
            }
            if (path.endsWith(".lock"))
                throw Error("lock still present " + path);
            if (path.startsWith(".git/objects/") && seen.has(path)) continue;
            const bytes = F.readFile(path),
                old = seen.get(path);
            if (
                old &&
                old.length === bytes.length &&
                bytes.every((b, i) => old[i] === b)
            )
                continue;
            seen.set(
                path,
                path.startsWith(".git/objects/") ? true : bytes.slice()
            );
            result.push([path, bytes.buffer]);
        }
    }
    scan(".git");
    for (const path of globalThis.changed)
        result.push([path, F.readFile(path).buffer]);
    globalThis.changed = [];
    return result;
}
self.onmessage = async ({ data }) => {
    if (data.reply) {
        const cb = replies;
        replies = null;
        return data.error
            ? cb.reject(Error(data.error))
            : cb.resolve(data.bytes);
    }
    const { op, arg = "", files = [] } = data;
    try {
        if (op === "init") {
            instance = await createEngine({ printErr: (s) => errors.push(s) });
            F = instance.FS;
            F.mkdir("/fixture");
            F.chdir("/fixture");
            F.mkdirTree(".git/objects/pack");
            F.mkdirTree(".git/refs/heads");
        }
        install(files);
        let code = 0,
            updates = [];
        if (typeof op === "number") {
            if (op === 0) delta();
            code = await instance.ccall(
                "run_op",
                "number",
                ["number", "string"],
                [op, arg],
                { async: true }
            );
            if (code < 0 && op === 4)
                errors.push(JSON.stringify(F.readdir(".git/objects/pack")));
            if (code < 0)
                throw Error("op " + op + " failed " + errors.join(" "));
            if (op !== 1) updates = delta();
        }
        postMessage(
            { code, updates, capacity: instance.capacity() },
            updates.map((x) => x[1])
        );
    } catch (e) {
        postMessage({
            error: String(e) + " " + e.stack + " " + errors.join(" "),
        });
    }
};
