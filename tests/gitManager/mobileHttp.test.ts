import { Errors } from "isomorphic-git";
import * as obsidian from "obsidian";
import { afterEach, describe, expect, it, vi } from "vitest";
import { PromiseQueue } from "../../src/promiseQueue";
import { GitOperation } from "../../src/types";
import { withCleanup } from "../helpers/cleanup";
import { createRepoWithOrigin } from "../helpers/gitRepo";
import { createIsomorphicGitManager } from "../helpers/isomorphicGit";

afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
});

function pendingResponse() {
    let reply!: () => void;
    const pending = new Promise<obsidian.RequestUrlResponse>((resolve) => {
        reply = () =>
            resolve({
                status: 200,
                headers: {},
                arrayBuffer: new ArrayBuffer(0),
                text: "",
                json: null,
            });
    });
    const transport = vi
        .spyOn(obsidian, "requestUrl")
        .mockReturnValue(pending as obsidian.RequestUrlResponsePromise);
    return { reply, transport };
}

describe("Mobile Git HTTP", () => {
    it("releases the queue after a silent pull and ignores a late response", async () => {
        const repo = withCleanup(await createRepoWithOrigin());
        await repo.raw([
            "remote",
            "set-url",
            "origin",
            "https://example.invalid/repo",
        ]);
        const { manager, plugin } = createIsomorphicGitManager(repo.repoPath);
        plugin.settings.mobileRequestTimeout = 2;
        const oldHead = await repo.head();
        const queue = new PromiseQueue();
        const next = vi.fn(async () => manager.resolveRef("HEAD"));
        const failure = vi.fn<(error: Error) => void>();
        const finished = vi.fn();
        const { reply, transport } = pendingResponse();

        vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
        queue.addTask(() => manager.pull().catch(failure));
        queue.addTask(next, finished);
        await vi.waitFor(() => expect(transport).toHaveBeenCalledOnce());
        expect(next).not.toHaveBeenCalled();
        await vi.advanceTimersByTimeAsync(2000);
        await vi.waitFor(() => expect(finished).toHaveBeenCalledWith(oldHead));
        expect(failure).toHaveBeenCalledOnce();
        expect(failure.mock.calls[0]?.[0].message).toMatch(/timed out/i);
        expect(plugin.setPluginState).toHaveBeenLastCalledWith({
            operation: GitOperation.idle,
        });
        reply();
        await vi.advanceTimersByTimeAsync(10000);
        expect(next).toHaveBeenCalledOnce();
        expect(plugin.app.workspace.trigger).not.toHaveBeenCalled();
        vi.useRealTimers();
        expect(await repo.head()).toBe(oldHead);
        expect(await repo.statusPorcelain()).toBe("");
    });

    it("checks elapsed wall time on return when suspend froze the timer", async () => {
        const { manager, plugin } = createIsomorphicGitManager("/");
        plugin.settings.mobileRequestTimeout = 2;
        pendingResponse();
        const doc = Object.assign(new EventTarget(), {
            visibilityState: "visible",
        });
        vi.stubGlobal("document", doc);
        const remove = vi.spyOn(doc, "removeEventListener");
        vi.useFakeTimers();
        const now = Date.now();
        const failed = vi.fn<(error: Error) => void>();
        const pending = manager
            .getRepo()
            .http.request({ url: "https://example.invalid/repo" })
            .catch(failed);
        vi.setSystemTime(now + 1000);
        doc.dispatchEvent(new Event("visibilitychange"));
        await vi.advanceTimersByTimeAsync(0);
        expect(failed).not.toHaveBeenCalled();
        vi.setSystemTime(now + 60000);
        doc.dispatchEvent(new Event("visibilitychange"));
        await vi.advanceTimersByTimeAsync(0);
        expect(failed).toHaveBeenCalledOnce();
        expect(failed.mock.calls[0]?.[0].message).toMatch(/timed out/i);
        await pending;
        expect(remove).toHaveBeenCalledWith(
            "visibilitychange",
            expect.any(Function)
        );
        expect(vi.getTimerCount()).toBe(0);
    });

    it("rejects a response delivered before the resume event after expiry", async () => {
        const { manager, plugin } = createIsomorphicGitManager("/");
        plugin.settings.mobileRequestTimeout = 2;
        const { reply } = pendingResponse();
        vi.useFakeTimers();
        const pending = manager
            .getRepo()
            .http.request({ url: "https://example.invalid/repo" });
        vi.setSystemTime(Date.now() + 60000);
        reply();
        await expect(pending).rejects.toThrow(/timed out/i);
        expect(vi.getTimerCount()).toBe(0);
    });

    it("re-arms the remaining deadline after a short suspension", async () => {
        const { manager, plugin } = createIsomorphicGitManager("/");
        plugin.settings.mobileRequestTimeout = 2;
        pendingResponse();
        const doc = Object.assign(new EventTarget(), {
            visibilityState: "visible",
        });
        vi.stubGlobal("document", doc);
        vi.useFakeTimers();
        const pending = manager
            .getRepo()
            .http.request({ url: "https://example.invalid/repo" });
        const failed = expect(pending).rejects.toThrow(/timed out/i);
        vi.setSystemTime(Date.now() + 1500);
        doc.dispatchEvent(new Event("visibilitychange"));
        await vi.advanceTimersByTimeAsync(500);
        await failed;
        expect(vi.getTimerCount()).toBe(0);
    });

    it.each(["", ".git"])(
        "protects the existing clone destination (gitDir %s)",
        async (gitDir) => {
            const repo = withCleanup(await createRepoWithOrigin());
            const { manager, plugin } = createIsomorphicGitManager(
                repo.repoPath
            );
            const oldHead = await repo.head();
            plugin.settings.gitDir = gitDir;
            const transport = vi.spyOn(obsidian, "requestUrl");
            await expect(
                manager.clone(
                    "https://example.invalid/repo",
                    gitDir ? "another" : "."
                )
            ).rejects.toThrow(/existing Git repository/);
            expect(transport).not.toHaveBeenCalled();
            expect(await repo.head()).toBe(oldHead);
        }
    );

    it("allows a slow response with deadlines disabled", async () => {
        const { manager, plugin } = createIsomorphicGitManager("/");
        plugin.settings.mobileRequestTimeout = 0;
        const { reply } = pendingResponse();
        vi.useFakeTimers();
        const response = manager
            .getRepo()
            .http.request({ url: "https://example.invalid/repo" });
        await vi.advanceTimersByTimeAsync(600000);
        reply();
        await expect(response).resolves.toMatchObject({ statusCode: 200 });
        expect(vi.getTimerCount()).toBe(0);
    });

    it("keeps the transport error and clears the deadline", async () => {
        const { manager, plugin } = createIsomorphicGitManager("/");
        plugin.settings.mobileRequestTimeout = 10;
        const error = new Error("offline");
        vi.spyOn(obsidian, "requestUrl").mockRejectedValue(error);
        vi.useFakeTimers();
        await expect(
            manager
                .getRepo()
                .http.request({ url: "https://example.invalid/repo" })
        ).rejects.toBe(error);
        expect(vi.getTimerCount()).toBe(0);
    });

    it("reports an uncertain push result without retrying", async () => {
        const { manager, plugin } = createIsomorphicGitManager("/");
        plugin.settings.mobileRequestTimeout = 2;
        const { transport } = pendingResponse();
        vi.useFakeTimers();
        const request = manager.getRepo().http.request({
            method: "POST",
            url: "https://example.invalid/repo/git-receive-pack",
        });
        const failed = expect(request).rejects.toThrow(
            "The push may have succeeded. Fetch before retrying."
        );
        await vi.advanceTimersByTimeAsync(2000);
        await failed;
        expect(transport).toHaveBeenCalledOnce();
        expect(vi.getTimerCount()).toBe(0);
    });

    it("cancels the wait on unload and prevents later requests by the old manager", async () => {
        const { manager, plugin } = createIsomorphicGitManager("/");
        plugin.settings.mobileRequestTimeout = 2;
        const { transport } = pendingResponse();
        vi.useFakeTimers();
        const { http } = manager.getRepo();
        const request = { url: "https://example.invalid/repo" };
        const pending = http.request(request);
        manager.unload();
        await expect(pending).rejects.toBeInstanceOf(Errors.UserCanceledError);
        await expect(http.request(request)).rejects.toBeInstanceOf(
            Errors.UserCanceledError
        );
        expect(transport).toHaveBeenCalledOnce();
        expect(vi.getTimerCount()).toBe(0);
    });
});
