import { afterEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readCredentials, fetchChatGpt } from "./providers.ts";
const roots: string[] = [];
afterEach(() => roots.splice(0).forEach(root => rmSync(root, { recursive: true, force: true })));
const token = (id: string) => `h.${Buffer.from(JSON.stringify({ "https://api.openai.com/auth": { chatgpt_account_id: id } })).toString("base64url")}.s`;
test("new OpenAI plan OAuth is never sent to legacy backend quota endpoints", async () => {
    const root = mkdtempSync(join(tmpdir(), "quota-siwc-")); roots.push(root);
    const direct = `h.${Buffer.from(JSON.stringify({ aud: "https://api.openai.com/v1", scope: "openid resource.invoke chatgpt.tokens.use.direct", "https://api.openai.com/auth": { encrypted_auth_metadata: "opaque" } })).toString("base64url")}.s`;
    writeFileSync(join(root, "auth.json"), JSON.stringify({ openai: { type: "oauth", access: direct, scopes: ["chatgpt.tokens.use.direct"], clientId: "registered-client" } }));
    writeFileSync(join(root, "quota-identities.json"), JSON.stringify({ chatgpt: { accountId: "old-codex-account" } }));
    mkdirSync(join(root, ".codex"));
    writeFileSync(join(root, ".codex/auth.json"), JSON.stringify({ tokens: { access_token: token("other-cli"), account_id: "other-cli" } }));
    const credential = readCredentials(root, root);
    expect(credential.chatgpt.source).toBe("openai");
    expect(credential.chatgpt.accountId).toBeUndefined();
    let requests = 0;
    const fetcher = (async () => { requests++; return new Response("{}"); }) as unknown as typeof fetch;
    const q = await fetchChatGpt(credential.chatgpt, fetcher);
    expect(requests).toBe(0);
    expect(q.windows).toEqual([]);
    expect(q.unavailable).toContain("not exposed by the documented OpenAI plan API");
    expect(q.unavailable).toContain("https://chatgpt.com/settings/usage");
    const bare = await fetchChatGpt({ source: "openai", accessToken: direct, accountId: "stale-manual-id" }, fetcher);
    expect(requests).toBe(0); expect(bare.unavailable).toBeDefined();
});

test("ChatGPT prefers openai-codex and skips unusable API-key-mode entries", () => {
    const root = mkdtempSync(join(tmpdir(), "quota-auth-B-")); roots.push(root);
    writeFileSync(join(root, "auth.json"), JSON.stringify({ openai: { access: "opaque-api-mode" }, "openai-codex": { access: token("codex") } }));
    expect(readCredentials(root, root).chatgpt.source).toBe("openai-codex");
    expect(readCredentials(root, root).chatgpt.accountId).toBe("codex");
    writeFileSync(join(root, "auth.json"), JSON.stringify({ openai: { access: token("openai") }, "openai-codex": { access: token("codex") } }));
    expect(readCredentials(root, root).chatgpt.accountId).toBe("codex");
});
test("unidentified credentials never borrow a cached manual account id", () => {
    const root = mkdtempSync(join(tmpdir(), "quota-identity-scope-")); roots.push(root);
    writeFileSync(join(root, "auth.json"), JSON.stringify({ openai: { access: "opaque-unidentified" } }));
    writeFileSync(join(root, "quota-identities.json"), JSON.stringify({ chatgpt: { accountId: "unrelated" } }));
    expect(readCredentials(root, root).chatgpt.accountId).toBeUndefined();
});

test("auth discovery reads native Codex CLI store and native Command Code API-key store", () => {
    const root = mkdtempSync(join(tmpdir(), "quota-auth-B-")); roots.push(root);
    mkdirSync(join(root, ".codex")); mkdirSync(join(root, ".commandcode"));
    writeFileSync(join(root, ".codex/auth.json"), JSON.stringify({ tokens: { access_token: token("cli"), account_id: "cli" } }));
    writeFileSync(join(root, ".commandcode/auth.json"), JSON.stringify({ apiKey: "commandcode-native" }));
    expect(readCredentials(root, root).chatgpt.source).toBe("codex-cli");
    expect(readCredentials(root, root).commandcode.accessToken).toBe("commandcode-native");
});
