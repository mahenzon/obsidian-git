import { requestUrl } from "obsidian";
import type ObsidianGit from "../../main";
import { inflateIfGzipped } from "../isomorphicGit";
import type { Files } from "./storage";

declare const GIT_WORKER_SOURCE: string;
declare const GIT_WORKER_BINARY: string;
// Only a pull stopped in the worker, before any journal or vault write.
export class IntegrationConflict extends Error {
    constructor() {
        super(
            "Integration conflict. Local files and branch preserved. Resolve with another Git client."
        );
    }
}
export type Reply = {
    code: number;
    pushed?: boolean;
    updates: Files;
    preimages: Files;
    indexEntries: Map<string, string>;
    stagedFiles: Map<string, string>;
    untracked: string[];
    hashes: string[];
    capacity: number;
};
export function githubUrl(raw: string | undefined) {
    const m = /^https:\/\/github\.com\/([a-z0-9-]+)\/([a-z0-9_.-]+)\/?$/i.exec(
        raw ?? ""
    );
    if (!m || /^\.+$/.test(m[2]!))
        throw Error(
            "Experimental sync requires an HTTPS GitHub repository URL without embedded credentials."
        );
    return (
        "https://github.com/" +
        m[1] +
        "/" +
        m[2]!.replace(/\.git$/i, "") +
        ".git"
    );
}
export async function exchange(
    plugin: ObsidianGit,
    remote: string,
    action: number,
    body: ArrayBuffer
) {
    const base = githubUrl(remote);
    if (![1, 2, 3, 4].includes(action)) throw Error("Invalid Git service");
    const service = action <= 2 ? "git-upload-pack" : "git-receive-pack";
    const get = action % 2 === 1;
    const type = "application/x-" + service + "-";
    const headers: Record<string, string> = {
        "Accept-Encoding": "identity",
        Accept: type + (get ? "advertisement" : "result"),
    };
    const token = plugin.gitServerPassword.get();
    if (token)
        headers.Authorization =
            "Basic " +
            btoa(
                (plugin.localStorage.getUsername() || "x-access-token") +
                    ":" +
                    token
            );
    if (!get) headers["Content-Type"] = type + "request";
    const response = await requestUrl({
        url: base + (get ? "/info/refs?service=" : "/") + service,
        method: get ? "GET" : "POST",
        headers,
        body: get ? undefined : body,
        throw: false,
    });
    if (response.status === 401 || response.status === 403)
        throw Error(
            "GitHub authentication failed. Check the secret and repository access in Git settings."
        );
    if (response.status !== 200)
        throw Error("GitHub returned HTTP " + response.status);
    const bytes = await inflateIfGzipped(response.arrayBuffer);
    if (bytes.byteLength > 32 * 1024 * 1024)
        throw Error("Git response exceeds 32 MiB");
    return bytes;
}

// One command at a time. Never retry a timed-out push or fall through to a
// different backend after any mutation. A subsequent command starts fresh.
export class Bridge {
    private worker: Worker;
    private abort?: (reason: Error) => void;
    capacity = 0;
    constructor(private plugin: ObsidianGit) {
        const url = URL.createObjectURL(
            new Blob([GIT_WORKER_SOURCE], { type: "text/javascript" })
        );
        try {
            this.worker = new Worker(url);
        } finally {
            URL.revokeObjectURL(url);
        }
    }
    static available() {
        return (
            typeof GIT_WORKER_SOURCE !== "undefined" &&
            !!GIT_WORKER_SOURCE &&
            typeof Worker !== "undefined" &&
            typeof WebAssembly !== "undefined" &&
            typeof DecompressionStream !== "undefined" &&
            typeof indexedDB !== "undefined"
        );
    }
    async start() {
        // Post synchronously so startup failures cannot race handler installation.
        await this.call({ op: "init", encoded: GIT_WORKER_BINARY });
    }
    call(
        data: Record<string, unknown>,
        transfer: ArrayBuffer[] = [],
        remote?: string
    ) {
        if (this.abort) throw Error("Overlapping Git worker requests");
        let timer: number;
        return new Promise<Reply>((resolve, reject) => {
            timer = window.setTimeout(
                () =>
                    reject(
                        Error(
                            "Git worker timed out. Check the remote before retrying."
                        )
                    ),
                Math.max(30, this.plugin.settings.gitTimeout || 120) * 1000
            );
            this.abort = reject;
            this.worker.onerror = () => reject(Error("Git worker stopped"));
            this.worker.onmessageerror = () =>
                reject(Error("Git worker communication failed"));
            this.worker.onmessage = ({
                data: r,
            }: {
                data: Reply & {
                    error?: string;
                    conflict?: boolean;
                    action?: number;
                    body: ArrayBuffer;
                };
            }) => {
                if (r.action) {
                    if (!remote) {
                        reject(Error("Unexpected network request"));
                        return;
                    }
                    void exchange(this.plugin, remote, r.action, r.body).then(
                        (bytes) => {
                            if (this.abort === reject)
                                this.worker.postMessage(
                                    { reply: true, bytes },
                                    [bytes]
                                );
                        },
                        reject
                    );
                } else if (r.error) reject(Error(r.error));
                else if (r.conflict)
                    reject(
                        data.op === "pull"
                            ? new IntegrationConflict()
                            : Error("Unexpected conflict response")
                    );
                else {
                    this.capacity = r.capacity;
                    resolve(r);
                }
            };
            this.worker.postMessage(data, transfer);
        }).finally(() => {
            window.clearTimeout(timer);
            this.abort = undefined;
            this.worker.onmessage =
                this.worker.onerror =
                this.worker.onmessageerror =
                    null;
        });
    }
    close() {
        this.abort?.(Error("Git worker closed"));
        this.worker.terminate();
    }
}
