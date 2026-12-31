// This fixture has no pass-through to the network. Even unexpected URLs fail locally.
let labServer572;
const offlineObsidian572 = Object.create(require("obsidian"), {
    requestUrl: {
        value: async (o) => {
            const m =
                /^https:\/\/fixture\.invalid\/lab\.git\/(info\/refs\?service=)?git-(upload|receive)-pack$/.exec(
                    o.url.replace(
                        "https://github.com/offline-fixture/lab.git/",
                        "https://fixture.invalid/lab.git/"
                    )
                );
            if (
                !m ||
                !labServer572 ||
                (o.method || "GET") !== (m[1] ? "GET" : "POST")
            )
                throw Error("Offline lab only");
            const action = (m[2] === "upload" ? 1 : 3) + (m[1] ? 0 : 1);
            const bytes = await labServer572.request(action, o.body);
            return {
                status: 200,
                headers: {
                    "content-type":
                        "application/x-git-" +
                        m[2] +
                        "-pack-" +
                        (m[1] ? "advertisement" : "result"),
                },
                arrayBuffer: bytes,
            };
        },
    },
});
